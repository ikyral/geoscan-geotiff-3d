"""Hardening tests for tiler OOM/rescale/expression, inspector sparse/rotation, and scanner."""

from __future__ import annotations

import io
import time
from pathlib import Path

import morecantile
import numpy as np
import pytest
import rasterio
from affine import Affine
from httpx import AsyncClient
from PIL import Image
from rasterio.enums import ColorInterp
from rasterio.transform import from_origin

from app.config import Settings
from app.db import LayerRepository, StoredLayerRecord
from app.services.cog_pipeline import CogPipeline
from app.services.inspector import inspect_geotiff_header
from app.services.scanner import scan_input_directory
from app.services.tiler import TileService


def _decode_png(png_bytes: bytes) -> np.ndarray:
    img = Image.open(io.BytesIO(png_bytes))
    assert img.mode == "RGBA"
    return np.asarray(img)


def _inbounds_tile_xyz(bounds: list[float], zoom: int) -> tuple[int, int, int]:
    tms = morecantile.tms.get("WebMercatorQuad")
    lon = 0.5 * (bounds[0] + bounds[2])
    lat = 0.5 * (bounds[1] + bounds[3])
    tile = tms.tile(lon, lat, zoom)
    return tile.z, tile.x, tile.y


async def test_low_zoom_utm_no_oom_and_fast_subpixel_cull(
    api_client: AsyncClient,
    tmp_path: Path,
    synthetic_float32_dem: Path,
) -> None:
    """High-res UTM GeoTIFF on z=0..12 must not OOM; low-zoom hillshade keeps buffer."""
    utm_path = tmp_path / "sequoia_like.tif"
    arr = np.full((4, 256, 256), 9000, dtype=np.uint16)
    with rasterio.open(
        utm_path,
        "w",
        driver="GTiff",
        width=256,
        height=256,
        count=4,
        dtype="uint16",
        crs="EPSG:32612",
        transform=from_origin(407647.0, 3660043.0, 0.05, 0.05),
        nodata=0,
    ) as dst:
        dst.write(arr)
        dst.colorinterp = [
            ColorInterp.gray,
            ColorInterp.undefined,
            ColorInterp.undefined,
            ColorInterp.undefined,
        ]

    with utm_path.open("rb") as fh:
        up = await api_client.post(
            "/api/layers/upload",
            files=[("files", ("Sequoia_test.tif", fh, "image/tiff"))],
        )
    assert up.status_code == 202
    layer = up.json()["layers"][0]
    lid = layer["id"]

    # Sub-pixel zooms z=0, 1, 2, 5 must return fast transparent PNG without OOM
    for z in (0, 1, 2, 5):
        tz, tx, ty = _inbounds_tile_xyz(layer["bounds_wgs84"], z)
        started = time.perf_counter()
        resp = await api_client.get(f"/tiles/{lid}/{tz}/{tx}/{ty}.png")
        elapsed_ms = (time.perf_counter() - started) * 1000.0
        assert resp.status_code == 200
        assert elapsed_ms < 1000.0
        rgba = _decode_png(resp.content)
        assert int(rgba[..., 3].max()) == 0

    # Zoom below min_zoom but visible (>0.5 px) also succeeds quickly via target WarpedVRT
    z12, x12, y12 = _inbounds_tile_xyz(layer["bounds_wgs84"], 12)
    resp12 = await api_client.get(f"/tiles/{lid}/{z12}/{x12}/{y12}.png")
    assert resp12.status_code == 200

    # Buffered hillshade DEM at z < min_zoom - 1 (simultaneous vrt_options + tile_buffer=2)
    with synthetic_float32_dem.open("rb") as fh:
        dem_up = await api_client.post(
            "/api/layers/upload",
            files=[("files", ("lowzoom_dem.tif", fh, "image/tiff"))],
        )
    assert dem_up.status_code == 202
    dem_lid = dem_up.json()["layers"][0]["id"]
    dem_detail = (await api_client.get(f"/api/layers/{dem_lid}")).json()
    z_low = max(1, dem_detail["min_zoom"] - 3)
    _, dx, dy = _inbounds_tile_xyz(dem_detail["bounds_wgs84"], z_low)
    hs_resp = await api_client.get(f"/tiles/{dem_lid}/{z_low}/{dx}/{dy}.png?hillshade=true")
    assert hs_resp.status_code == 200
    assert _decode_png(hs_resp.content).shape == (256, 256, 4)


async def test_multispectral_bidx_switch_without_rescale_and_zero_division(
    api_client: AsyncClient,
    tmp_path: Path,
) -> None:
    """Switching bidx on multispectral layers and dividing by 0.0 must not return 400/500."""
    ms_path = tmp_path / "ms5.tif"
    rng = np.random.default_rng(11)
    ms = rng.integers(2000, 20000, size=(5, 64, 64), dtype=np.uint16)
    with rasterio.open(
        ms_path,
        "w",
        driver="GTiff",
        width=64,
        height=64,
        count=5,
        dtype="uint16",
        crs="EPSG:4326",
        transform=from_origin(30.25, 60.05, 0.0001, 0.0001),
    ) as dst:
        dst.write(ms)

    with ms_path.open("rb") as fh:
        up = await api_client.post(
            "/api/layers/upload",
            files=[("files", ("ms5.tif", fh, "image/tiff"))],
        )
    assert up.status_code == 202
    layer = up.json()["layers"][0]
    lid = layer["id"]
    z, x, y = _inbounds_tile_xyz(layer["bounds_wgs84"], 15)

    single_bidx = await api_client.get(f"/tiles/{lid}/{z}/{x}/{y}.png?bidx=5&colormap=viridis")
    assert single_bidx.status_code == 200
    assert np.any(_decode_png(single_bidx.content)[..., 3] > 0)

    rgb_switch = await api_client.get(f"/tiles/{lid}/{z}/{x}/{y}.png?bidx=5,3,2")
    assert rgb_switch.status_code == 200
    assert np.any(_decode_png(rgb_switch.content)[..., 3] > 0)

    div_zero_tile = await api_client.get(f"/tiles/{lid}/{z}/{x}/{y}.png?expression=b1/0.0")
    assert div_zero_tile.status_code == 200
    assert int(_decode_png(div_zero_tile.content)[..., 3].max()) == 0

    lon = 0.5 * (layer["bounds_wgs84"][0] + layer["bounds_wgs84"][2])
    lat = 0.5 * (layer["bounds_wgs84"][1] + layer["bounds_wgs84"][3])
    div_zero_pt = await api_client.get(
        f"/api/layers/{lid}/point",
        params={"lon": lon, "lat": lat, "expression": "b1/0.0"},
    )
    assert div_zero_pt.status_code == 200
    assert div_zero_pt.json()["expression_value"] is None


def test_sparse_raster_tight_stats_and_rotated_affine_bounds(tmp_path: Path) -> None:
    """Sparse 1024x1024 raster refines tight stats; rotated affine preserves bounds."""
    sparse_path = tmp_path / "sparse_wide.tif"
    data = np.zeros((4, 1024, 1024), dtype=np.uint16)
    # 64x64 valid corner (~0.39% area) with full [1000..60000] contrast
    patch = np.linspace(1000, 60000, 64 * 64, dtype=np.uint16).reshape(64, 64)
    data[0, :64, :64] = patch
    data[1, :64, :64] = patch
    data[2, :64, :64] = patch
    data[3, :64, :64] = 65535
    with rasterio.open(
        sparse_path,
        "w",
        driver="GTiff",
        width=1024,
        height=1024,
        count=4,
        dtype="uint16",
        crs="EPSG:4326",
        transform=from_origin(107.0, 52.1, 0.0001, 0.0001),
    ) as dst:
        dst.write(data)
        dst.colorinterp = [
            ColorInterp.red,
            ColorInterp.green,
            ColorInterp.blue,
            ColorInterp.alpha,
        ]

    detail = inspect_geotiff_header(
        path=sparse_path,
        layer_id="sp-1",
        display_name="sparse_wide.tif",
        relative_path="sparse_wide.tif",
        source="uploaded",
        max_pixels=10_000_000,
    )
    b1 = detail.bands_stats[0]
    assert 0.1 < b1.valid_percent < 1.0
    assert b1.min <= 1200.0
    assert b1.max >= 59000.0
    assert b1.p98 >= 55000.0

    # Rotated 30-deg raster in UTM 36N
    rot_path = tmp_path / "rotated.tif"
    tr = Affine.translation(500000.0, 6600000.0) @ Affine.rotation(30.0) @ Affine.scale(0.5, -0.5)
    rot_arr = np.full((3, 128, 128), 150, dtype=np.uint8)
    with rasterio.open(
        rot_path,
        "w",
        driver="GTiff",
        width=128,
        height=128,
        count=3,
        dtype="uint8",
        crs="EPSG:32636",
        transform=tr,
    ) as dst:
        dst.write(rot_arr)

    rot_detail = inspect_geotiff_header(
        path=rot_path,
        layer_id="rot-1",
        display_name="rotated.tif",
        relative_path="rotated.tif",
        source="uploaded",
        max_pixels=10_000_000,
    )
    assert rot_detail.gsd_meters == pytest.approx(0.5, abs=1e-3)
    assert rot_detail.bounds_wgs84 is not None
    # With rotation 30 deg, easting spans ~64*cos(30) + 64*sin(30) ~ 87m -> > 0.0014 deg lon
    assert (rot_detail.bounds_wgs84[2] - rot_detail.bounds_wgs84[0]) > 0.0013


async def test_reject_corrupt_wgs84_bounds_and_sanitize_windows_filename(
    api_client: AsyncClient,
    synthetic_rgba_ortho: Path,
    tmp_path: Path,
) -> None:
    """Reject out-of-range WGS84 bounds with 400 and strip Windows backslashes from filename."""
    bad_geo = tmp_path / "meters_as_4326.tif"
    with rasterio.open(
        bad_geo,
        "w",
        driver="GTiff",
        width=32,
        height=32,
        count=1,
        dtype="uint8",
        crs="EPSG:4326",
        transform=from_origin(500000.0, 6600000.0, 1.0, 1.0),
    ) as dst:
        dst.write(np.ones((32, 32), dtype=np.uint8), 1)

    with bad_geo.open("rb") as fh:
        bad_resp = await api_client.post(
            "/api/layers/upload",
            files=[("files", ("meters_as_4326.tif", fh, "image/tiff"))],
        )
    assert bad_resp.status_code == 400

    with synthetic_rgba_ortho.open("rb") as fh:
        win_resp = await api_client.post(
            "/api/layers/upload",
            files=[("files", (r"C:\Users\ivan\снимок_БВС.tif", fh, "image/tiff"))],
        )
    assert win_resp.status_code == 202
    assert win_resp.json()["layers"][0]["name"] == "снимок_БВС.tif"


def test_classifier_int16_dem_4band_descriptions_and_transparent_palette_point(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Flat int16 DEM stays DEM; 4-band desc sets RGB/NDVI; transparent palette -> None."""
    # 1. Flat int16 DEM with only 10 unique heights and nodata=-32768
    flat_dem = tmp_path / "N56E085.tif"
    heights = np.tile(np.arange(100, 110, dtype=np.int16), (64, 7))[:, :64]
    with rasterio.open(
        flat_dem,
        "w",
        driver="GTiff",
        width=64,
        height=64,
        count=1,
        dtype="int16",
        crs="EPSG:4326",
        transform=from_origin(85.0, 56.0, 0.001, 0.001),
        nodata=-32768,
    ) as dst:
        dst.write(heights, 1)

    dem_detail = inspect_geotiff_header(
        path=flat_dem,
        layer_id="dem-int16",
        display_name="N56E085.tif",
        relative_path="N56E085.tif",
        source="uploaded",
        max_pixels=10_000_000,
    )
    assert dem_detail.raster_kind == "dem_elevation"
    assert dem_detail.default_render_params.hillshade is True

    # 2. 4-band uint16 with Sentinel-2 descriptions [Blue, Green, Red, NIR]
    s2_path = tmp_path / "s2_4band.tif"
    s2_arr = np.random.default_rng(5).integers(500, 15000, size=(4, 64, 64), dtype=np.uint16)
    with rasterio.open(
        s2_path,
        "w",
        driver="GTiff",
        width=64,
        height=64,
        count=4,
        dtype="uint16",
        crs="EPSG:4326",
        transform=from_origin(30.25, 60.05, 0.0001, 0.0001),
    ) as dst:
        dst.write(s2_arr)
        dst.descriptions = ("Blue (490 nm)", "Green (560 nm)", "Red (665 nm)", "NIR (842 nm)")

    s2_detail = inspect_geotiff_header(
        path=s2_path,
        layer_id="s2-4b",
        display_name="s2_4band.tif",
        relative_path="s2_4band.tif",
        source="uploaded",
        max_pixels=10_000_000,
    )
    assert s2_detail.default_render_params.bidx == [3, 2, 1]
    ndvi_preset = next(p for p in s2_detail.spectral_presets if p.id == "ndvi")
    assert ndvi_preset.expression == "(b4-b3)/(b4+b3)"

    # 3. Transparent palette entry returns None in query_point
    pal_path = tmp_path / "pal_point.tif"
    pal_arr = np.full((32, 32), 1, dtype=np.uint8)
    pal_arr[12:20, 12:20] = 0
    cmap = {0: (0, 0, 0, 0), 1: (45, 122, 71, 255)}
    with rasterio.open(
        pal_path,
        "w",
        driver="GTiff",
        width=32,
        height=32,
        count=1,
        dtype="uint8",
        crs="EPSG:4326",
        transform=from_origin(30.25, 60.05, 0.0001, 0.0001),
    ) as dst:
        dst.write(pal_arr, 1)
        dst.write_colormap(1, cmap)

    # GTiff strips per-entry palette alpha on disk; simulate RGBA palette driver
    monkeypatch.setattr(
        rasterio.io.DatasetReader,
        "colormap",
        lambda self, bidx: dict(cmap),
    )

    pal_detail = inspect_geotiff_header(
        path=pal_path,
        layer_id="pal-pt",
        display_name="pal_point.tif",
        relative_path="pal_point.tif",
        source="uploaded",
        max_pixels=10_000_000,
    )
    rec = StoredLayerRecord(
        detail=pal_detail,
        source_path=pal_path,
        cog_path=None,
        file_size_bytes=pal_path.stat().st_size,
        mtime_ns=0,
    )
    tiler = TileService()
    pt_trans = tiler.query_point(rec, 30.2516, 60.0484)
    assert pt_trans.band_values["b1"] is None
    assert pt_trans.category_label is None


def test_scanner_ignores_symlinks(tmp_path: Path, synthetic_rgba_ortho: Path) -> None:
    """Scanner ignores symlinks pointing outside INPUT_DIR."""
    input_dir = tmp_path / "input"
    storage_dir = tmp_path / "storage"
    outside_dir = tmp_path / "outside"
    input_dir.mkdir()
    storage_dir.mkdir()
    outside_dir.mkdir()

    outside_tif = outside_dir / "secret.tif"
    outside_tif.write_bytes(synthetic_rgba_ortho.read_bytes())
    symlink_path = input_dir / "link_secret.tif"
    symlink_path.symlink_to(outside_tif)

    settings = Settings(input_dir=input_dir, storage_dir=storage_dir)
    repo = LayerRepository(settings.db_path)
    pipeline = CogPipeline(settings=settings, repo=repo)
    try:
        res = scan_input_directory(settings, repo, pipeline)
        assert res.discovered == 0
        assert repo.list_summaries() == []
    finally:
        pipeline.shutdown(wait=True)
