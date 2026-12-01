"""Tests for dynamic 3D heightmap terrain tile service and endpoint."""

from __future__ import annotations

import io
import json
import math
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import morecantile
import numpy as np
import pytest
import rasterio
from httpx import AsyncClient
from PIL import Image
from pyproj import Transformer
from rasterio.enums import ColorInterp, Resampling
from rasterio.transform import from_origin

from app.db import StoredLayerRecord
from app.main import create_app
from app.services.inspector import inspect_geotiff_header
from app.services.tiler import TileService, _geographic_tile_bounds


def _geo_tile_for_point(lon: float, lat: float, z: int) -> tuple[int, int, int]:
    """Return (z, x, y) in GeographicTilingScheme (WorldCRS84Quad) containing (lon, lat)."""
    x_tiles = 2 << z
    y_tiles = 1 << z
    x = max(0, min(x_tiles - 1, int(math.floor((lon + 180.0) / 360.0 * x_tiles))))
    y = max(0, min(y_tiles - 1, int(math.floor((90.0 - lat) / 180.0 * y_tiles))))
    return z, x, y


async def test_terrain_tile_float32_values_and_nodata_handling(
    api_client: AsyncClient,
    synthetic_float32_dem: Path,
    tmp_path: Path,
) -> None:
    """Verify float32 heightmap payload, headers, nodata masking, and shifted-alpha masking."""
    with synthetic_float32_dem.open("rb") as fh:
        up = await api_client.post(
            "/api/layers/upload",
            files=[("files", ("dem_float32.tif", fh, "image/tiff"))],
        )
    assert up.status_code == 202
    layer = up.json()["layers"][0]
    layer_id = layer["id"]
    bounds = layer["bounds_wgs84"]
    lon_mid = 0.5 * (bounds[0] + bounds[2])
    lat_mid = 0.5 * (bounds[1] + bounds[3])
    z, x, y = _geo_tile_for_point(lon_mid, lat_mid, 14)

    resp = await api_client.get(
        f"/tiles/{layer_id}/terrain/{z}/{x}/{y}.f32?size=65&fill=-999.0&resampling=nearest"
    )
    assert resp.status_code == 200
    assert resp.headers["content-type"] == "application/octet-stream"
    assert resp.headers["x-terrain-size"] == "65"
    assert resp.headers["x-terrain-has-data"] == "1"
    assert len(resp.content) == 65 * 65 * 4

    heights = np.frombuffer(resp.content, dtype="<f4").reshape(65, 65)
    assert np.all(np.isfinite(heights))
    assert np.any(heights == -999.0)
    valid_vals = heights[heights != -999.0]
    assert valid_vals.size > 0
    assert float(valid_vals.min()) >= 100.0
    assert float(valid_vals.max()) <= 250.0
    assert not np.any(np.isclose(heights, -32767.0, atol=1e-3))

    # Real shifted-alpha DEM: untagged ColorInterp.undefined on band 2 with
    # alpha=0 background holding 65535 and alpha=65535 valid pixels holding 500.
    # Under bilinear resampling, strict opaque thresholding prevents 65535 spikes.
    shifted_path = tmp_path / "shifted_alpha_dem.tif"
    elev = np.full((64, 64), 65535, dtype=np.uint16)
    elev[16:48, 16:48] = 500
    alpha = np.zeros((64, 64), dtype=np.uint16)
    alpha[16:48, 16:48] = 65535
    with rasterio.open(
        shifted_path,
        "w",
        driver="GTiff",
        width=64,
        height=64,
        count=2,
        dtype="uint16",
        crs="EPSG:4326",
        transform=from_origin(30.26, 60.32, 0.0001, 0.0001),
    ) as dst:
        dst.write(elev, 1)
        dst.write(alpha, 2)
        dst.colorinterp = [ColorInterp.gray, ColorInterp.undefined]

    base_detail = inspect_geotiff_header(
        path=shifted_path,
        layer_id="shifted-alpha-dem",
        display_name="shifted_alpha_dem.tif",
        relative_path="shifted_alpha_dem.tif",
        source="uploaded",
        max_pixels=10_000_000,
    )
    shifted_detail = base_detail.model_copy(
        update={
            "raster_kind": "dem_elevation",
            "data_bands": [1],
            "alpha_band": 2,
        }
    )
    shifted_rec = StoredLayerRecord(
        detail=shifted_detail,
        source_path=shifted_path,
        cog_path=None,
        file_size_bytes=shifted_path.stat().st_size,
        mtime_ns=shifted_path.stat().st_mtime_ns,
    )
    assert shifted_detail.bounds_wgs84 is not None
    tz, tx, ty = _geo_tile_for_point(
        0.5 * (shifted_detail.bounds_wgs84[0] + shifted_detail.bounds_wgs84[2]),
        0.5 * (shifted_detail.bounds_wgs84[1] + shifted_detail.bounds_wgs84[3]),
        14,
    )
    tiler = TileService(cache_size=16)
    try:
        payload, has_data = tiler.render_terrain_tile(
            record=shifted_rec,
            z=tz,
            x=tx,
            y=ty,
            size=65,
            resampling="bilinear",
            fill=-50.0,
        )
        assert has_data is True
        shifted_grid = np.frombuffer(payload, dtype="<f4").reshape(65, 65)
        assert np.any(shifted_grid == -50.0)
        valid_shifted = shifted_grid[shifted_grid != -50.0]
        assert valid_shifted.size > 0
        assert np.allclose(valid_shifted, 500.0, atol=1e-2)
    finally:
        tiler.close()


async def test_terrain_tile_seamless_shared_edges(
    api_client: AsyncClient,
    tmp_path: Path,
) -> None:
    """Verify adjacent terrain tiles share identical horizontal and vertical boundary heights."""
    z = 12
    x0, y0 = 4800, 680
    w0, s0, e0, n0 = _geographic_tile_bounds(z, x0, y0)
    _, s1, e1, _ = _geographic_tile_bounds(z, x0 + 1, y0 + 1)

    pad = 0.01
    raster_w = w0 - pad
    raster_n = n0 + pad
    raster_e = e1 + pad
    raster_s = s1 - pad
    cols, rows = 256, 256
    px_w = (raster_e - raster_w) / cols
    px_h = (raster_n - raster_s) / rows

    xs = np.linspace(0.0, 1.0, cols, dtype=np.float32)
    ys = np.linspace(0.0, 1.0, rows, dtype=np.float32)
    dem_grid = 100.0 + 400.0 * xs[None, :] + 300.0 * ys[:, None]

    dem_path = tmp_path / "seamless_dem.tif"
    with rasterio.open(
        dem_path,
        "w",
        driver="GTiff",
        width=cols,
        height=rows,
        count=1,
        dtype="float32",
        crs="EPSG:4326",
        transform=from_origin(raster_w, raster_n, px_w, px_h),
        nodata=-9999.0,
    ) as dst:
        dst.write(dem_grid, 1)

    with dem_path.open("rb") as fh:
        up = await api_client.post(
            "/api/layers/upload",
            files=[("files", ("seamless_dem.tif", fh, "image/tiff"))],
        )
    assert up.status_code == 202
    layer_id = up.json()["layers"][0]["id"]

    r_00 = await api_client.get(f"/tiles/{layer_id}/terrain/{z}/{x0}/{y0}.f32?size=65")
    r_10 = await api_client.get(f"/tiles/{layer_id}/terrain/{z}/{x0 + 1}/{y0}.f32?size=65")
    r_01 = await api_client.get(f"/tiles/{layer_id}/terrain/{z}/{x0}/{y0 + 1}.f32?size=65")
    assert r_00.status_code == 200
    assert r_10.status_code == 200
    assert r_01.status_code == 200
    assert r_00.headers["x-terrain-has-data"] == "1"
    assert r_10.headers["x-terrain-has-data"] == "1"
    assert r_01.headers["x-terrain-has-data"] == "1"

    g_00 = np.frombuffer(r_00.content, dtype="<f4").reshape(65, 65)
    g_10 = np.frombuffer(r_10.content, dtype="<f4").reshape(65, 65)
    g_01 = np.frombuffer(r_01.content, dtype="<f4").reshape(65, 65)

    # Horizontal shared edge: right column of (x0, y0) == left column of (x0 + 1, y0)
    assert np.allclose(g_00[:, -1], g_10[:, 0], rtol=0.0, atol=1e-4)
    assert np.array_equal(g_00[:, -1], g_10[:, 0])

    # Vertical shared edge: bottom row of (x0, y0) == top row of (x0, y0 + 1)
    assert np.allclose(g_00[-1, :], g_01[0, :], rtol=0.0, atol=1e-4)
    assert np.array_equal(g_00[-1, :], g_01[0, :])

    # Double-check bounds continuity
    assert e0 == _geographic_tile_bounds(z, x0 + 1, y0)[0]
    assert s0 == _geographic_tile_bounds(z, x0, y0 + 1)[3]


async def test_terrain_tile_oob_fast_flat_and_invalid_coords(
    api_client: AsyncClient,
    synthetic_float32_dem: Path,
) -> None:
    """Verify OOB tiles return flat fill grids and invalid coords/params return 400/422."""
    with synthetic_float32_dem.open("rb") as fh:
        up = await api_client.post(
            "/api/layers/upload",
            files=[("files", ("dem_oob.tif", fh, "image/tiff"))],
        )
    assert up.status_code == 202
    layer_id = up.json()["layers"][0]["id"]

    oob_resp = await api_client.get(f"/tiles/{layer_id}/terrain/14/0/0.f32?size=33&fill=-123.5")
    assert oob_resp.status_code == 200
    assert oob_resp.headers["x-terrain-size"] == "33"
    assert oob_resp.headers["x-terrain-has-data"] == "0"
    arr = np.frombuffer(oob_resp.content, dtype="<f4")
    assert arr.shape == (33 * 33,)
    assert np.all(arr == -123.5)

    for bad_url in (
        f"/tiles/{layer_id}/terrain/-1/0/0.f32",
        f"/tiles/{layer_id}/terrain/25/0/0.f32",
        f"/tiles/{layer_id}/terrain/0/2/0.f32",
        f"/tiles/{layer_id}/terrain/0/0/1.f32",
        f"/tiles/{layer_id}/terrain/1/-1/0.f32",
    ):
        resp = await api_client.get(bad_url)
        assert resp.status_code == 400

    assert (await api_client.get(f"/tiles/{layer_id}/terrain/0/0/0.f32?size=16")).status_code == 422
    assert (
        await api_client.get(f"/tiles/{layer_id}/terrain/0/0/0.f32?size=130")
    ).status_code == 422
    assert (
        await api_client.get(f"/tiles/{layer_id}/terrain/0/0/0.f32?fill=nan")
    ).status_code == 422


async def test_terrain_tile_rejects_non_elevation_and_missing_layer(
    api_client: AsyncClient,
    synthetic_rgba_ortho: Path,
) -> None:
    """Verify non-elevation rasters return 400 and unknown layers return 404."""
    with synthetic_rgba_ortho.open("rb") as fh:
        up = await api_client.post(
            "/api/layers/upload",
            files=[("files", ("ortho_rgba.tif", fh, "image/tiff"))],
        )
    assert up.status_code == 202
    ortho_id = up.json()["layers"][0]["id"]

    ortho_resp = await api_client.get(f"/tiles/{ortho_id}/terrain/10/1200/200.f32")
    assert ortho_resp.status_code == 400
    assert "single-band elevation" in ortho_resp.json()["detail"]

    missing_resp = await api_client.get("/tiles/nonexistent-layer/terrain/0/0/0.f32")
    assert missing_resp.status_code == 404


async def test_terrain_tile_custom_crs_reprojection(
    api_client: AsyncClient,
    tmp_path: Path,
) -> None:
    """Verify UTM Zone 36N elevation GeoTIFF with overviews reprojects cleanly to WGS84 grid."""
    utm_dem_path = tmp_path / "utm36_dem.tif"
    x = np.linspace(200.0, 400.0, 64, dtype=np.float32)
    y = np.linspace(0.0, 50.0, 64, dtype=np.float32)
    grid = y[:, None] + x[None, :]

    with rasterio.open(
        utm_dem_path,
        "w",
        driver="GTiff",
        width=64,
        height=64,
        count=1,
        dtype="float32",
        crs="EPSG:32636",
        transform=from_origin(500000.0, 6600000.0, 10.0, 10.0),
        tiled=True,
        blockxsize=64,
        blockysize=64,
    ) as dst:
        dst.write(grid, 1)
        dst.build_overviews([2, 4], Resampling.bilinear)

    with utm_dem_path.open("rb") as fh:
        up = await api_client.post(
            "/api/layers/upload",
            files=[("files", ("utm36_dem.tif", fh, "image/tiff"))],
        )
    assert up.status_code == 202
    layer = up.json()["layers"][0]
    bounds = layer["bounds_wgs84"]
    z, x_tile, y_tile = _geo_tile_for_point(
        0.5 * (bounds[0] + bounds[2]),
        0.5 * (bounds[1] + bounds[3]),
        13,
    )

    resp = await api_client.get(
        f"/tiles/{layer['id']}/terrain/{z}/{x_tile}/{y_tile}.f32?size=65&fill=-1.0"
    )
    assert resp.status_code == 200
    assert resp.headers["x-terrain-has-data"] == "1"
    heights = np.frombuffer(resp.content, dtype="<f4").reshape(65, 65)
    valid_vals = heights[heights != -1.0]
    assert valid_vals.size > 0
    assert float(valid_vals.min()) >= 200.0
    assert float(valid_vals.max()) <= 450.0


def test_terrain_tile_cache_and_invalidation(synthetic_float32_dem: Path) -> None:
    """Verify O(1) cache lookup, OOB disk-free shortcut, invalidate_layer, and close."""
    detail = inspect_geotiff_header(
        path=synthetic_float32_dem,
        layer_id="dem-cache-test",
        display_name="dem_float32.tif",
        relative_path="dem_float32.tif",
        source="uploaded",
        max_pixels=10_000_000,
    )
    assert detail.bounds_wgs84 is not None
    stat = synthetic_float32_dem.stat()
    record = StoredLayerRecord(
        detail=detail,
        source_path=synthetic_float32_dem,
        cog_path=None,
        file_size_bytes=stat.st_size,
        mtime_ns=stat.st_mtime_ns,
    )
    tiler = TileService(cache_size=16)
    try:
        z, x, y = _geo_tile_for_point(
            0.5 * (detail.bounds_wgs84[0] + detail.bounds_wgs84[2]),
            0.5 * (detail.bounds_wgs84[1] + detail.bounds_wgs84[3]),
            14,
        )

        # Uncached in-bounds tile returns None from get_cached_terrain_tile
        assert tiler.get_cached_terrain_tile(record=record, z=z, x=x, y=y) is None

        # OOB tile returns flat bytes immediately without touching disk
        missing_path_record = StoredLayerRecord(
            detail=detail.model_copy(
                update={
                    "id": "missing-disk",
                    "bounds_wgs84": [30.0, 60.0, 30.1, 60.1],
                }
            ),
            source_path=synthetic_float32_dem.parent / "does_not_exist.tif",
            cog_path=None,
            file_size_bytes=1024,
            mtime_ns=0,
        )
        oob_cached = tiler.get_cached_terrain_tile(
            record=missing_path_record, z=14, x=0, y=0, size=17, fill=42.0
        )
        assert oob_cached is not None
        assert oob_cached[1] is False
        assert np.all(np.frombuffer(oob_cached[0], dtype="<f4") == 42.0)

        # Render populates _terrain_cache
        rendered_bytes, has_data = tiler.render_terrain_tile(record=record, z=z, x=x, y=y)
        assert has_data is True
        cached_hit = tiler.get_cached_terrain_tile(record=record, z=z, x=x, y=y)
        assert cached_hit is not None
        assert cached_hit == (rendered_bytes, True)

        # invalidate_layer clears cached terrain tiles for the layer
        tiler.invalidate_layer(detail.id)
        assert tiler.get_cached_terrain_tile(record=record, z=z, x=x, y=y) is None

        # Render again and verify close() clears _terrain_cache
        tiler.render_terrain_tile(record=record, z=z, x=x, y=y)
        assert tiler.get_cached_terrain_tile(record=record, z=z, x=x, y=y) is not None
        tiler.close()
        assert tiler.get_cached_terrain_tile(record=record, z=z, x=x, y=y) is None
    finally:
        tiler.close()


def test_terrain_openapi_contract_sync() -> None:
    """Verify frozen contracts/openapi.json and live FastAPI schema agree on terrain endpoint."""
    openapi_path = Path(__file__).resolve().parents[2] / "contracts" / "openapi.json"
    contract = json.loads(openapi_path.read_text(encoding="utf-8"))
    terrain_path = "/tiles/{layer_id}/terrain/{z}/{x}/{y}.f32"
    assert terrain_path in contract["paths"]

    contract_op = contract["paths"][terrain_path]["get"]
    assert contract_op["operationId"] == "getLayerTerrainTile"

    app = create_app()
    live_schema = app.openapi()
    assert terrain_path in live_schema["paths"]
    live_op = live_schema["paths"][terrain_path]["get"]
    assert live_op["operationId"] == "getLayerTerrainTile"

    contract_params = {p["name"] for p in contract_op["parameters"]}
    live_params = {p["name"] for p in live_op["parameters"]}
    assert contract_params == live_params


async def test_terrain_float32_extreme_nodata_and_cubic_alpha_moat(
    api_client: AsyncClient,
    tmp_path: Path,
) -> None:
    """Verify float32 -3.4028235e+38 nodata masking and cubic alpha moat elimination."""
    extreme_nd = -3.4028235e38
    f32_path = tmp_path / "dem_extreme_nodata.tif"
    arr = np.full((64, 64), np.float32(extreme_nd), dtype=np.float32)
    arr[16:48, 16:48] = np.float32(320.0)
    arr[28:36, 28:36] = np.float32(extreme_nd)
    with rasterio.open(
        f32_path,
        "w",
        driver="GTiff",
        width=64,
        height=64,
        count=1,
        dtype="float32",
        crs="EPSG:4326",
        transform=from_origin(30.25, 60.05, 0.0002, 0.0002),
        nodata=extreme_nd,
    ) as dst:
        dst.write(arr, 1)

    with f32_path.open("rb") as fh:
        up = await api_client.post(
            "/api/layers/upload",
            files=[("files", ("dem_extreme_nodata.tif", fh, "image/tiff"))],
        )
    assert up.status_code == 202
    layer = up.json()["layers"][0]
    lid = layer["id"]
    bounds = layer["bounds_wgs84"]
    lon_mid = 0.5 * (bounds[0] + bounds[2])
    lat_mid = 0.5 * (bounds[1] + bounds[3])
    z, x, y = _geo_tile_for_point(lon_mid, lat_mid, 14)

    for resamp in ("bilinear", "cubic"):
        resp = await api_client.get(
            f"/tiles/{lid}/terrain/{z}/{x}/{y}.f32?size=65&fill=-100.0&resampling={resamp}"
        )
        assert resp.status_code == 200
        assert resp.headers["x-terrain-has-data"] == "1"
        grid = np.frombuffer(resp.content, dtype="<f4").reshape(65, 65)
        assert np.all(np.isfinite(grid))
        assert np.any(grid == -100.0)
        valid = grid[grid != -100.0]
        assert valid.size > 0
        assert float(valid.min()) >= 319.0
        assert float(valid.max()) <= 321.0

    # PNG tile must have transparent nodata border and opaque valid center
    wm_tile = morecantile.tms.get("WebMercatorQuad").tile(lon_mid, lat_mid, 14)
    png_resp = await api_client.get(f"/tiles/{lid}/{wm_tile.z}/{wm_tile.x}/{wm_tile.y}.png")
    assert png_resp.status_code == 200
    with Image.open(io.BytesIO(png_resp.content)) as img:
        rgba = np.asarray(img.convert("RGBA"))
    assert np.any(rgba[..., 3] == 0)
    assert np.any(rgba[..., 3] == 255)

    # Point query on in-bounds nodata hole returns None, valid pixel returns ~320.0
    pt_nd = await api_client.get(
        f"/api/layers/{lid}/point",
        params={"lon": 30.2564, "lat": 60.0436},
    )
    assert pt_nd.status_code == 200
    assert pt_nd.json()["band_values"]["b1"] is None

    pt_ok = await api_client.get(
        f"/api/layers/{lid}/point",
        params={"lon": 30.2540, "lat": 60.0460},
    )
    assert pt_ok.status_code == 200
    assert pt_ok.json()["band_values"]["b1"] == pytest.approx(320.0, abs=1e-3)

    # Cubic resampling on clean footprint (add_alpha=True) and explicit ColorInterp.alpha
    # must not produce negative/zero ringing moats outside footprint.
    clean_dem = tmp_path / "clean_cubic_dem.tif"
    with rasterio.open(
        clean_dem,
        "w",
        driver="GTiff",
        width=64,
        height=64,
        count=1,
        dtype="float32",
        crs="EPSG:4326",
        transform=from_origin(30.255, 60.045, 0.0001, 0.0001),
    ) as dst:
        dst.write(np.full((64, 64), 400.0, dtype=np.float32), 1)

    with clean_dem.open("rb") as fh:
        up_clean = await api_client.post(
            "/api/layers/upload",
            files=[("files", ("clean_cubic_dem.tif", fh, "image/tiff"))],
        )
    assert up_clean.status_code == 202
    clean_id = up_clean.json()["layers"][0]["id"]
    clean_resp = await api_client.get(
        f"/tiles/{clean_id}/terrain/{z}/{x}/{y}.f32?size=65&fill=-250.0&resampling=cubic"
    )
    assert clean_resp.status_code == 200
    clean_grid = np.frombuffer(clean_resp.content, dtype="<f4").reshape(65, 65)
    assert np.any(clean_grid == -250.0)
    clean_valid = clean_grid[clean_grid != -250.0]
    assert clean_valid.size > 0
    assert np.allclose(clean_valid, 400.0, atol=1e-2)

    # ColorInterp.alpha + positive nodata=255 must NOT blank opaque alpha=255 pixels
    alpha_dem = tmp_path / "alpha_pos_nodata_dem.tif"
    elev_u8 = np.full((64, 64), 120, dtype=np.uint8)
    elev_u8[:8, :8] = 255
    alpha_u8 = np.zeros((64, 64), dtype=np.uint8)
    alpha_u8[8:56, 8:56] = 255
    with rasterio.open(
        alpha_dem,
        "w",
        driver="GTiff",
        width=64,
        height=64,
        count=2,
        dtype="uint8",
        crs="EPSG:4326",
        transform=from_origin(30.255, 60.045, 0.0001, 0.0001),
        nodata=255,
    ) as dst:
        dst.write(elev_u8, 1)
        dst.write(alpha_u8, 2)
        dst.colorinterp = [ColorInterp.gray, ColorInterp.alpha]

    alpha_det = inspect_geotiff_header(
        path=alpha_dem,
        layer_id="alpha-pos-nd",
        display_name="alpha_pos_nodata_dem.tif",
        relative_path="alpha_pos_nodata_dem.tif",
        source="uploaded",
        max_pixels=10_000_000,
    ).model_copy(update={"raster_kind": "dem_elevation"})
    alpha_rec = StoredLayerRecord(
        detail=alpha_det,
        source_path=alpha_dem,
        cog_path=None,
        file_size_bytes=alpha_dem.stat().st_size,
        mtime_ns=alpha_dem.stat().st_mtime_ns,
    )
    tiler = TileService(cache_size=16)
    try:
        apayload, ahas = tiler.render_terrain_tile(
            record=alpha_rec, z=z, x=x, y=y, size=65, resampling="cubic", fill=-75.0
        )
        assert ahas is True
        agrid = np.frombuffer(apayload, dtype="<f4").reshape(65, 65)
        assert np.any(agrid == -75.0)
        avalid = agrid[agrid != -75.0]
        assert avalid.size > 0
        assert np.allclose(avalid, 120.0, atol=1e-2)
    finally:
        tiler.close()


async def test_terrain_validation_subpixel_cull_and_polar_fallback(
    api_client: AsyncClient,
    synthetic_float32_dem: Path,
    tmp_path: Path,
) -> None:
    """Reject fill overflow / invalid params, cull sub-pixel z=0, and survive polar DEMs."""
    with synthetic_float32_dem.open("rb") as fh:
        up = await api_client.post(
            "/api/layers/upload",
            files=[("files", ("dem_val.tif", fh, "image/tiff"))],
        )
    assert up.status_code == 202
    lid = up.json()["layers"][0]["id"]

    assert (await api_client.get(f"/tiles/{lid}/terrain/0/0/0.f32?fill=1e39")).status_code == 400
    assert (await api_client.get(f"/tiles/{lid}/terrain/0/0/0.f32?nodata=nan")).status_code == 422
    assert (
        await api_client.get(f"/tiles/{lid}/terrain/0/0/0.f32?resampling=invalid")
    ).status_code == 422

    # Sub-pixel z=0 cull returns flat fill without touching disk
    z0_resp = await api_client.get(f"/tiles/{lid}/terrain/0/1/0.f32?size=65&fill=-7.5")
    assert z0_resp.status_code == 200
    assert z0_resp.headers["x-terrain-has-data"] == "0"
    assert np.all(np.frombuffer(z0_resp.content, dtype="<f4") == -7.5)

    # Polar stereographic DEM covering the North Pole must not return 500
    polar_path = tmp_path / "polar_dem.tif"
    with rasterio.open(
        polar_path,
        "w",
        driver="GTiff",
        width=64,
        height=64,
        count=1,
        dtype="float32",
        crs="EPSG:3413",
        transform=from_origin(-320000.0, 320000.0, 10000.0, 10000.0),
    ) as dst:
        dst.write(np.full((64, 64), 250.0, dtype=np.float32), 1)

    with polar_path.open("rb") as fh:
        up_pol = await api_client.post(
            "/api/layers/upload",
            files=[("files", ("polar_dem.tif", fh, "image/tiff"))],
        )
    assert up_pol.status_code == 202
    polar_id = up_pol.json()["layers"][0]["id"]

    polar_resp = await api_client.get(f"/tiles/{polar_id}/terrain/2/3/0.f32?size=33&fill=-11.0")
    assert polar_resp.status_code == 200
    assert len(polar_resp.content) == 33 * 33 * 4


async def test_terrain_single_flight_and_cors_expose_headers(
    api_client: AsyncClient,
    synthetic_float32_dem: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Verify _inflight_terrain coalesces concurrent reads and CORS exposes terrain headers."""
    detail = inspect_geotiff_header(
        path=synthetic_float32_dem,
        layer_id="sf-terrain",
        display_name="dem_float32.tif",
        relative_path="dem_float32.tif",
        source="uploaded",
        max_pixels=10_000_000,
    )
    assert detail.bounds_wgs84 is not None
    rec = StoredLayerRecord(
        detail=detail,
        source_path=synthetic_float32_dem,
        cog_path=None,
        file_size_bytes=synthetic_float32_dem.stat().st_size,
        mtime_ns=0,
    )
    z, x, y = _geo_tile_for_point(
        0.5 * (detail.bounds_wgs84[0] + detail.bounds_wgs84[2]),
        0.5 * (detail.bounds_wgs84[1] + detail.bounds_wgs84[3]),
        14,
    )

    tiler = TileService(cache_size=64)
    try:
        read_calls = 0
        count_lock = threading.Lock()
        orig_load_meta = tiler._load_dataset_meta

        def _slow_load_meta(*args, **kwargs):  # type: ignore[no-untyped-def]
            nonlocal read_calls
            with count_lock:
                read_calls += 1
            time.sleep(0.03)
            return orig_load_meta(*args, **kwargs)

        monkeypatch.setattr(tiler, "_load_dataset_meta", _slow_load_meta)
        barrier = threading.Barrier(8)

        def _worker() -> tuple[bytes, bool]:
            barrier.wait(timeout=5.0)
            return tiler.render_terrain_tile(record=rec, z=z, x=x, y=y, size=65)

        with ThreadPoolExecutor(max_workers=8) as pool:
            results = list(pool.map(lambda _: _worker(), range(8)))

        assert read_calls == 1
        assert all(res == results[0] for res in results)
        assert tiler._inflight_terrain == {}
    finally:
        tiler.close()

    with synthetic_float32_dem.open("rb") as fh:
        up = await api_client.post(
            "/api/layers/upload",
            files=[("files", ("cors_dem.tif", fh, "image/tiff"))],
        )
    assert up.status_code == 202
    lid = up.json()["layers"][0]["id"]
    cors_resp = await api_client.get(
        f"/tiles/{lid}/terrain/{z}/{x}/{y}.f32",
        headers={"Origin": "http://localhost:5173"},
    )
    assert cors_resp.status_code == 200
    exposed = {
        h.strip().lower()
        for h in cors_resp.headers.get("access-control-expose-headers", "").split(",")
    }
    assert "x-terrain-size" in exposed
    assert "x-terrain-has-data" in exposed


def test_binary_routes_openapi_media_types() -> None:
    """Binary tile/preview/terrain routes expose binary media types without application/json."""
    schema = create_app().openapi()
    paths = schema["paths"]

    tile_200 = paths["/tiles/{layer_id}/{z}/{x}/{y}.png"]["get"]["responses"]["200"]
    assert "image/png" in tile_200["content"]
    assert "application/json" not in tile_200["content"]

    preview_200 = paths["/api/layers/{layer_id}/preview.png"]["get"]["responses"]["200"]
    assert "image/png" in preview_200["content"]
    assert "application/json" not in preview_200["content"]

    terrain_200 = paths["/tiles/{layer_id}/terrain/{z}/{x}/{y}.f32"]["get"]["responses"]["200"]
    assert "application/octet-stream" in terrain_200["content"]
    assert "application/json" not in terrain_200["content"]
    assert {"X-Terrain-Size", "X-Terrain-Has-Data", "Cache-Control"}.issubset(
        terrain_200["headers"].keys()
    )


def _make_terrain_record(path: Path, layer_id: str) -> StoredLayerRecord:
    detail = inspect_geotiff_header(
        path=path,
        layer_id=layer_id,
        display_name=path.name,
        relative_path=path.name,
        source="uploaded",
        max_pixels=10_000_000,
    ).model_copy(update={"raster_kind": "dem_elevation"})
    stat = path.stat()
    return StoredLayerRecord(
        detail=detail,
        source_path=path,
        cog_path=None,
        file_size_bytes=stat.st_size,
        mtime_ns=stat.st_mtime_ns,
    )


@pytest.mark.parametrize("crs_mode", ["wgs84", "epsg3857"])
def test_terrain_fast_path_matches_warped_vrt(
    crs_mode: str,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Fast terrain path matches WarpedVRT within 1e-2 m for interior and partial-nodata tiles."""
    cols, rows = 256, 256
    xs = np.linspace(0.0, 1.0, cols, dtype=np.float32)
    ys = np.linspace(0.0, 1.0, rows, dtype=np.float32)
    dem_grid = 100.0 + 400.0 * xs[None, :] + 300.0 * ys[:, None]
    dem_grid[:16, :] = np.float32(-9999.0)

    dem_path = tmp_path / f"fast_dem_{crs_mode}.tif"
    if crs_mode == "wgs84":
        z = 16
        lon_mid, lat_mid = 30.255, 60.045
        _, cx_t, cy_t = _geo_tile_for_point(lon_mid, lat_mid, z)
        w, s, e, n = _geographic_tile_bounds(z, cx_t, cy_t)
        px = (e - w) / 64.0 * 1.2
        transform = from_origin(w - 64.0 * px, n + 64.0 * px, px, px)
        crs = "EPSG:4326"
    else:
        z = 16
        lon_mid, lat_mid = 30.255, 60.045
        tr_3857 = Transformer.from_crs("EPSG:4326", "EPSG:3857", always_xy=True)
        cx_m, cy_m = tr_3857.transform(lon_mid, lat_mid)
        px_m = 10.0
        transform = from_origin(cx_m - 128.0 * px_m, cy_m + 128.0 * px_m, px_m, px_m)
        crs = "EPSG:3857"

    with rasterio.open(
        dem_path,
        "w",
        driver="GTiff",
        width=cols,
        height=rows,
        count=1,
        dtype="float32",
        crs=crs,
        transform=transform,
        nodata=-9999.0,
    ) as dst:
        dst.write(dem_grid, 1)

    record = _make_terrain_record(dem_path, f"fast-{crs_mode}")
    assert record.detail.bounds_wgs84 is not None
    lw, ls, le, ln = record.detail.bounds_wgs84

    # Interior all-valid tile and partial-nodata edge tile near north edge
    interior_z, interior_x, interior_y = _geo_tile_for_point(
        0.5 * (lw + le), ls + 0.25 * (ln - ls), z
    )
    edge_z, edge_x, edge_y = _geo_tile_for_point(0.5 * (lw + le), ln - 0.08 * (ln - ls), z)

    tiler_fast = TileService(cache_size=32)
    tiler_vrt = TileService(cache_size=32)
    try:
        fast_hits: list[bool] = []
        orig_fast = tiler_fast._try_read_terrain_tile_fast

        def _spy_fast(**kwargs: object) -> tuple[np.ndarray, np.ndarray] | None:
            res = orig_fast(**kwargs)  # type: ignore[arg-type]
            fast_hits.append(res is not None)
            return res

        monkeypatch.setattr(tiler_fast, "_try_read_terrain_tile_fast", _spy_fast)
        monkeypatch.setattr(tiler_vrt, "_try_read_terrain_tile_fast", lambda **kwargs: None)

        for label, (tz, tx, ty) in (
            ("interior", (interior_z, interior_x, interior_y)),
            ("edge", (edge_z, edge_x, edge_y)),
        ):
            payload_fast, has_fast = tiler_fast.render_terrain_tile(
                record=record, z=tz, x=tx, y=ty, size=65, resampling="bilinear", fill=-500.0
            )
            payload_vrt, has_vrt = tiler_vrt.render_terrain_tile(
                record=record, z=tz, x=tx, y=ty, size=65, resampling="bilinear", fill=-500.0
            )
            assert fast_hits[-1] is True, f"{crs_mode} {label} tile should use fast path"
            assert has_fast is True
            assert has_vrt is True

            grid_fast = np.frombuffer(payload_fast, dtype="<f4").reshape(65, 65)
            grid_vrt = np.frombuffer(payload_vrt, dtype="<f4").reshape(65, 65)
            if label == "interior":
                assert not np.any(grid_fast == -500.0)
            else:
                assert np.any(grid_fast == -500.0)
            assert np.array_equal(grid_fast == -500.0, grid_vrt == -500.0)
            valid_mask = grid_fast != -500.0
            assert np.any(valid_mask)
            assert np.allclose(grid_fast[valid_mask], grid_vrt[valid_mask], rtol=0.0, atol=1e-2)
    finally:
        tiler_fast.close()
        tiler_vrt.close()


def test_terrain_fast_path_shifted_alpha_fallback_prevents_spikes(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Shifted-alpha edge tile falls back to WarpedVRT and prevents 65535 spikes."""
    shifted_path = tmp_path / "shifted_alpha_edge.tif"
    elev = np.full((64, 64), 65535, dtype=np.uint16)
    elev[16:48, 16:48] = 500
    alpha = np.zeros((64, 64), dtype=np.uint16)
    alpha[16:48, 16:48] = 65535
    with rasterio.open(
        shifted_path,
        "w",
        driver="GTiff",
        width=64,
        height=64,
        count=2,
        dtype="uint16",
        crs="EPSG:4326",
        transform=from_origin(30.26, 60.32, 0.0001, 0.0001),
    ) as dst:
        dst.write(elev, 1)
        dst.write(alpha, 2)
        dst.colorinterp = [ColorInterp.gray, ColorInterp.undefined]

    base_detail = inspect_geotiff_header(
        path=shifted_path,
        layer_id="shifted-fast-fallback",
        display_name="shifted_alpha_edge.tif",
        relative_path="shifted_alpha_edge.tif",
        source="uploaded",
        max_pixels=10_000_000,
    )
    shifted_detail = base_detail.model_copy(
        update={
            "raster_kind": "dem_elevation",
            "data_bands": [1],
            "alpha_band": 2,
        }
    )
    stat = shifted_path.stat()
    shifted_rec = StoredLayerRecord(
        detail=shifted_detail,
        source_path=shifted_path,
        cog_path=None,
        file_size_bytes=stat.st_size,
        mtime_ns=stat.st_mtime_ns,
    )
    assert shifted_detail.bounds_wgs84 is not None
    tz, tx, ty = _geo_tile_for_point(
        0.5 * (shifted_detail.bounds_wgs84[0] + shifted_detail.bounds_wgs84[2]),
        0.5 * (shifted_detail.bounds_wgs84[1] + shifted_detail.bounds_wgs84[3]),
        14,
    )
    tiler = TileService(cache_size=16)
    try:
        fast_results: list[object] = []
        orig_fast = tiler._try_read_terrain_tile_fast

        def _spy_fast(**kwargs: object) -> tuple[np.ndarray, np.ndarray] | None:
            res = orig_fast(**kwargs)  # type: ignore[arg-type]
            fast_results.append(res)
            return res

        monkeypatch.setattr(tiler, "_try_read_terrain_tile_fast", _spy_fast)
        payload, has_data = tiler.render_terrain_tile(
            record=shifted_rec, z=tz, x=tx, y=ty, size=65, resampling="bilinear", fill=-50.0
        )
        assert len(fast_results) == 1
        assert fast_results[0] is None
        assert has_data is True
        grid = np.frombuffer(payload, dtype="<f4").reshape(65, 65)
        assert np.any(grid == -50.0)
        valid = grid[grid != -50.0]
        assert valid.size > 0
        assert np.allclose(valid, 500.0, atol=1e-2)
    finally:
        tiler.close()


def test_terrain_fast_path_oob_returns_flat_fill_without_read(
    synthetic_float32_dem: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """OOB terrain fast path returns flat fill without reading raster blocks."""
    record = _make_terrain_record(synthetic_float32_dem, "fast-oob")
    assert record.detail.bounds_wgs84 is not None
    # Widen bounds_wgs84 slightly so prepare_terrain_request does not short-circuit oob_flat,
    # ensuring _try_read_terrain_tile_fast handles the pixel-space OOB check directly.
    lw, ls, le, ln = record.detail.bounds_wgs84
    widened_rec = StoredLayerRecord(
        detail=record.detail.model_copy(
            update={"bounds_wgs84": [lw - 0.1, ls - 0.1, le + 0.1, ln + 0.1]}
        ),
        source_path=record.source_path,
        cog_path=record.cog_path,
        file_size_bytes=record.file_size_bytes,
        mtime_ns=record.mtime_ns,
    )
    oob_z, oob_x, oob_y = _geo_tile_for_point(lw - 0.05, ls - 0.05, 16)

    tiler = TileService(cache_size=16)
    try:
        orig_get_ds = tiler._get_dataset

        def _no_read_ds(*args: object, **kwargs: object) -> object:
            ds = orig_get_ds(*args, **kwargs)  # type: ignore[arg-type]

            def _fail_read(*_a: object, **_kw: object) -> object:
                raise AssertionError("unexpected ds.read")

            monkeypatch.setattr(ds, "read", _fail_read)
            return ds

        monkeypatch.setattr(tiler, "_get_dataset", _no_read_ds)
        payload, has_data = tiler.render_terrain_tile(
            record=widened_rec,
            z=oob_z,
            x=oob_x,
            y=oob_y,
            size=33,
            resampling="bilinear",
            fill=-77.5,
        )
        assert has_data is False
        arr = np.frombuffer(payload, dtype="<f4")
        assert arr.shape == (33 * 33,)
        assert np.all(arr == -77.5)
    finally:
        tiler.close()
