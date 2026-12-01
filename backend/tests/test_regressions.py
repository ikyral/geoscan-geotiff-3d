"""Regression tests for real-world GeoTIFF edge cases, tiler caching, SQLite, and pipeline races."""

from __future__ import annotations

import asyncio
import io
import logging
import time
import warnings
from pathlib import Path

import morecantile
import numpy as np
import pytest
import rasterio
from httpx import ASGITransport, AsyncClient
from PIL import Image
from rasterio.crs import CRS
from rasterio.enums import ColorInterp
from rasterio.transform import from_origin

from app.config import Settings, get_settings
from app.db import LayerRepository, StoredLayerRecord
from app.main import create_app
from app.services.classifier import CVD_SAFE_PALETTE
from app.services.cog_pipeline import CogPipeline
from app.services.inspector import _resolve_crs_metadata, inspect_geotiff_header
from app.services.scanner import scan_input_directory
from app.services.tiler import TileService, _bounds_intersect

KRASOVSKY_MSK_WKT = (
    'PROJCS["msk_Natalkinskaya",'
    'GEOGCS["Krassovsky, 1942",'
    'DATUM["unnamed",SPHEROID["unnamed",6378245,298.3]],'
    'PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433]],'
    'PROJECTION["Transverse_Mercator"],'
    'PARAMETER["latitude_of_origin",0],'
    'PARAMETER["central_meridian",147.5],'
    'PARAMETER["scale_factor",1],'
    'PARAMETER["false_easting",250000],'
    'PARAMETER["false_northing",0],'
    'UNIT["metre",1]]'
)

BANJALUKA_TOWGS84_WKT = (
    'PROJCS["MGI / Balkans zone 6",'
    'GEOGCS["MGI",'
    'DATUM["Militar-Geographische_Institut",'
    'SPHEROID["Bessel 1841",6377397.155,299.152812800003,AUTHORITY["EPSG","7004"]],'
    "TOWGS84[577.326,90.129,463.919,5.137,1.474,5.297,2.4232],"
    'AUTHORITY["EPSG","6312"]],'
    'PRIMEM["Greenwich",0],'
    'UNIT["degree",0.0174532925199433,AUTHORITY["EPSG","9122"]],'
    'AUTHORITY["EPSG","4312"]],'
    'PROJECTION["Transverse_Mercator"],'
    'PARAMETER["latitude_of_origin",0],'
    'PARAMETER["central_meridian",18],'
    'PARAMETER["scale_factor",0.9999],'
    'PARAMETER["false_easting",6500000],'
    'PARAMETER["false_northing",0],'
    'UNIT["metre",1,AUTHORITY["EPSG","9001"]],'
    'AXIS["Easting",EAST],AXIS["Northing",NORTH],'
    'AUTHORITY["EPSG","31276"]]'
)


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


async def _wait_for_status(
    client: AsyncClient,
    layer_id: str,
    target_status: str,
    timeout: float = 10.0,
) -> dict:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        resp = await client.get(f"/api/layers/{layer_id}")
        assert resp.status_code == 200
        payload: dict = resp.json()
        if payload["status"] == target_status:
            return payload
        await asyncio.sleep(0.05)
    raise AssertionError(f"Timed out waiting for layer {layer_id} status={target_status}.")


async def test_nan_nodata_float32_upload_detail_tile_and_preview(
    api_client: AsyncClient,
    tmp_path: Path,
) -> None:
    """float32 GeoTIFF with nodata=NaN serializes as 'NaN', sets has_nodata=True, and renders."""
    nan_path = tmp_path / "dem_nan.tif"
    arr = np.linspace(100.0, 200.0, 64 * 64, dtype=np.float32).reshape(64, 64)
    arr[:16, :16] = np.nan

    with rasterio.open(
        nan_path,
        "w",
        driver="GTiff",
        width=64,
        height=64,
        count=1,
        dtype="float32",
        crs="EPSG:4326",
        transform=from_origin(30.25, 60.05, 0.0001, 0.0001),
        nodata=float("nan"),
    ) as dst:
        dst.write(arr, 1)

    with nan_path.open("rb") as fh:
        up = await api_client.post(
            "/api/layers/upload",
            files=[("files", ("dem_nan.tif", fh, "image/tiff"))],
        )
    assert up.status_code == 202
    layer_id = up.json()["layers"][0]["id"]

    detail_resp = await api_client.get(f"/api/layers/{layer_id}")
    assert detail_resp.status_code == 200
    detail = detail_resp.json()
    assert detail["nodata"] == "NaN"
    assert detail["processing_flags"]["has_nodata"] is True
    assert detail["default_render_params"]["nodata"] is None

    z, x, y = _inbounds_tile_xyz(detail["bounds_wgs84"], 15)
    tile_resp = await api_client.get(f"/tiles/{layer_id}/{z}/{x}/{y}.png")
    assert tile_resp.status_code == 200
    assert np.any(_decode_png(tile_resp.content)[..., 3] > 0)

    prev_resp = await api_client.get(f"/api/layers/{layer_id}/preview.png")
    assert prev_resp.status_code == 200
    assert np.any(_decode_png(prev_resp.content)[..., 3] > 0)


async def test_reject_non_finite_query_params_and_missing_crs_tiff(
    api_client: AsyncClient,
    synthetic_rgba_ortho: Path,
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Reject NaN/Inf/out-of-range query params with 422 and CRS-less TIFF with 400 / skip."""
    with synthetic_rgba_ortho.open("rb") as fh:
        up = await api_client.post(
            "/api/layers/upload",
            files=[("files", ("ortho.tif", fh, "image/tiff"))],
        )
    assert up.status_code == 202
    layer = up.json()["layers"][0]
    layer_id = layer["id"]
    z, x, y = _inbounds_tile_xyz(layer["bounds_wgs84"], 14)

    for params in [
        {"azimuth": "nan"},
        {"altitude": "95"},
        {"z_factor": "0"},
        {"nodata": "inf"},
    ]:
        resp = await api_client.get(f"/tiles/{layer_id}/{z}/{x}/{y}.png", params=params)
        assert resp.status_code == 422

    for params in [
        {"lon": "nan", "lat": "60"},
        {"lon": "30", "lat": "95"},
    ]:
        resp = await api_client.get(f"/api/layers/{layer_id}/point", params=params)
        assert resp.status_code == 422

    no_crs_path = tmp_path / "plain_image.tif"
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", rasterio.errors.NotGeoreferencedWarning)
        with rasterio.open(
            no_crs_path,
            "w",
            driver="GTiff",
            width=32,
            height=32,
            count=3,
            dtype="uint8",
        ) as dst:
            dst.write(np.full((3, 32, 32), 100, dtype=np.uint8))

        with no_crs_path.open("rb") as fh:
            bad_up = await api_client.post(
                "/api/layers/upload",
                files=[("files", ("plain_image.tif", fh, "image/tiff"))],
            )
        assert bad_up.status_code == 400

        # Scanner skips CRS-less file with warning
        scan_in = tmp_path / "scan_in"
        scan_store = tmp_path / "scan_store"
        scan_in.mkdir()
        scan_store.mkdir()
        no_crs_path.replace(scan_in / "plain_image.tif")
        settings = Settings(input_dir=scan_in, storage_dir=scan_store)
        repo = LayerRepository(settings.db_path)
        pipeline = CogPipeline(settings=settings, repo=repo)
        try:
            with caplog.at_level(logging.WARNING):
                res = scan_input_directory(settings, repo, pipeline)
            assert res.discovered == 0
            assert repo.list_summaries() == []
            assert any("plain_image.tif" in rec.message for rec in caplog.records)
        finally:
            pipeline.shutdown(wait=True)


def test_bound_crs_with_towgs84_extracts_epsg_31276(tmp_path: Path) -> None:
    """Extract EPSG:31276 from BoundCRS WKT containing TOWGS84 and AUTHORITY['EPSG','31276']."""
    bound_crs = CRS.from_wkt(BANJALUKA_TOWGS84_WKT)
    assert bound_crs.to_epsg() is None
    crs_epsg, _, crs_name, is_custom_crs, needs_reproj = _resolve_crs_metadata(bound_crs)
    assert crs_epsg == 31276
    assert crs_name == "MGI / Balkans zone 6"
    assert is_custom_crs is False
    assert needs_reproj is True

    custom_crs = CRS.from_wkt(KRASOVSKY_MSK_WKT)
    custom_epsg, _, custom_name, custom_flag, _ = _resolve_crs_metadata(custom_crs)
    assert custom_epsg is None
    assert custom_name == "msk_Natalkinskaya"
    assert custom_flag is True

    out_path = tmp_path / "small_tiled.tif"
    data = np.full((3, 64, 64), 120, dtype=np.uint8)
    with rasterio.open(
        out_path,
        "w",
        driver="GTiff",
        width=64,
        height=64,
        count=3,
        dtype="uint8",
        crs="EPSG:32636",
        transform=from_origin(500000.0, 6600000.0, 0.5, 0.5),
        tiled=True,
        blockxsize=256,
        blockysize=256,
    ) as dst:
        dst.write(data)
        dst.colorinterp = [ColorInterp.red, ColorInterp.green, ColorInterp.blue]

    detail = inspect_geotiff_header(
        path=out_path,
        layer_id="small-1",
        display_name="small_tiled.tif",
        relative_path="small_tiled.tif",
        source="preloaded",
        max_pixels=10_000_000,
    )
    assert detail.crs_epsg == 32636
    assert detail.processing_flags.is_custom_crs is False
    # Small tiled raster <= 512x512 without overviews also qualifies for Zero-Copy
    assert detail.processing_flags.is_zero_copy is True


async def test_rescan_removes_vanished_preloaded_file_and_cog_and_cache(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Deleting a preloaded file and calling POST /api/layers/rescan purges DB, COG, and cache."""
    input_dir = tmp_path / "input"
    storage_dir = tmp_path / "storage"
    input_dir.mkdir()
    storage_dir.mkdir()

    stripped = input_dir / "vanish_me.tif"
    arr = np.linspace(10.0, 80.0, 512 * 512, dtype=np.float32).reshape(512, 512)
    with rasterio.open(
        stripped,
        "w",
        driver="GTiff",
        width=512,
        height=512,
        count=1,
        dtype="float32",
        crs="EPSG:4326",
        transform=from_origin(30.25, 60.05, 0.0001, 0.0001),
        nodata=-32767.0,
    ) as dst:
        dst.write(arr, 1)

    monkeypatch.setenv("INPUT_DIR", str(input_dir))
    monkeypatch.setenv("STORAGE_DIR", str(storage_dir))
    get_settings.cache_clear()

    app = create_app()
    try:
        async with app.router.lifespan_context(app):
            transport = ASGITransport(app=app)
            async with AsyncClient(transport=transport, base_url="http://testserver") as client:
                layers = (await client.get("/api/layers")).json()
                assert len(layers) == 1
                lid = layers[0]["id"]
                await _wait_for_status(client, lid, "ready")

                cog_file = storage_dir / "cogs" / f"{lid}.tif"
                assert cog_file.exists()

                z, x, y = _inbounds_tile_xyz(layers[0]["bounds_wgs84"], 14)
                tile_resp = await client.get(f"/tiles/{lid}/{z}/{x}/{y}.png")
                assert tile_resp.status_code == 200
                assert (
                    tile_resp.headers["cache-control"]
                    == "public, max-age=3600, stale-while-revalidate=86400"
                )

                # Delete source file and rescan
                stripped.unlink()
                rescan_resp = await client.post("/api/layers/rescan")
                assert rescan_resp.status_code == 200
                assert rescan_resp.json() == {
                    "discovered": 0,
                    "already_indexed": 0,
                    "queued_for_cog": 0,
                }
                assert (await client.get("/api/layers")).json() == []
                assert (await client.get(f"/api/layers/{lid}")).status_code == 404
                assert not cog_file.exists()
                tiler: TileService = app.state.tiler
                assert all(k[0] != lid for k in tiler._cache)
                assert all(k[0] != lid for k in tiler._raw_cache)
    finally:
        get_settings.cache_clear()


async def test_sparse_cir_tight_bounds_and_shifted_alpha_no_white_halo(
    api_client: AsyncClient,
    tmp_path: Path,
) -> None:
    """Sparse RGBA/CIR gets tight bounds_wgs84 & full preview; shifted_alpha avoids white halo."""
    # 1. Sparse 1024x1024 RGBA where only top-left 64x64 has valid pixels (~0.39% area)
    sparse_path = tmp_path / "sparse_CIR.tif"
    sparse = np.zeros((4, 1024, 1024), dtype=np.uint16)
    sparse[0, :64, :64] = 12000
    sparse[1, :64, :64] = 8000
    sparse[2, :64, :64] = 5000
    sparse[3, :64, :64] = 65535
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
        tiled=True,
        blockxsize=256,
        blockysize=256,
    ) as dst:
        dst.write(sparse)
        dst.colorinterp = [
            ColorInterp.red,
            ColorInterp.green,
            ColorInterp.blue,
            ColorInterp.alpha,
        ]
        dst.build_overviews([2, 4], rasterio.enums.Resampling.nearest)

    with sparse_path.open("rb") as fh:
        up_sparse = await api_client.post(
            "/api/layers/upload",
            files=[("files", ("sparse_CIR.tif", fh, "image/tiff"))],
        )
    assert up_sparse.status_code == 202
    sparse_layer = up_sparse.json()["layers"][0]
    west, south, east, north = sparse_layer["bounds_wgs84"]
    # Full raster spans [107.0, 51.9976, 107.1024, 52.1]; tight bounds cover only top-left corner
    assert east < 107.02
    assert south > 52.08

    prev_resp = await api_client.get(f"/api/layers/{sparse_layer['id']}/preview.png?max_size=128")
    assert prev_resp.status_code == 200
    rgba_prev = _decode_png(prev_resp.content)
    assert np.mean(rgba_prev[..., 3] > 0) > 0.5

    # 2. 6-band uint16 MicaSense-like shifted_alpha with 65535 background where b6 == 0
    ms_path = tmp_path / "micasense_halo.tif"
    rng = np.random.default_rng(7)
    ms = np.full((6, 256, 256), 65535, dtype=np.uint16)
    ms[5] = 0
    ms[0:5, 48:208, 48:208] = rng.integers(5000, 15000, size=(5, 160, 160), dtype=np.uint16)
    ms[5, 48:208, 48:208] = 65535
    with rasterio.open(
        ms_path,
        "w",
        driver="GTiff",
        width=256,
        height=256,
        count=6,
        dtype="uint16",
        crs="EPSG:4326",
        transform=from_origin(-119.436, 36.560, 0.00002, 0.00002),
        tiled=True,
        blockxsize=256,
        blockysize=256,
        alpha="yes",
    ) as dst:
        dst.write(ms)

    with ms_path.open("rb") as fh:
        up_ms = await api_client.post(
            "/api/layers/upload",
            files=[("files", ("Micasence_halo.tif", fh, "image/tiff"))],
        )
    assert up_ms.status_code == 202
    ms_layer = up_ms.json()["layers"][0]
    ms_detail = (await api_client.get(f"/api/layers/{ms_layer['id']}")).json()
    assert ms_detail["alpha_band"] == 6
    z, x, y = _inbounds_tile_xyz(ms_layer["bounds_wgs84"], 17)
    tile_resp = await api_client.get(
        f"/tiles/{ms_layer['id']}/{z}/{x}/{y}.png?resampling=bilinear&rescale=0,30000"
    )
    assert tile_resp.status_code == 200
    rgba_tile = _decode_png(tile_resp.content)
    opaque = rgba_tile[rgba_tile[..., 3] > 0]
    assert len(opaque) > 0
    # Without the fix, blended edge pixels have RGB == 65534 -> clipped to 255,255,255
    assert not np.any(np.all(opaque[..., :3] >= 250, axis=-1))


def test_narrow_strip_cog_overviews_and_delete_race_during_conversion(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Narrow strip 2048x64 gets [2, 4, 8] overviews; concurrent DELETE leaves no orphan COG."""
    settings = Settings(input_dir=tmp_path / "in", storage_dir=tmp_path / "store")
    settings.input_dir.mkdir()
    settings.storage_dir.mkdir()
    repo = LayerRepository(settings.db_path)

    # 1. Narrow strip 2048x64
    strip_path = settings.uploads_dir / "strip001.tif"
    strip_path.parent.mkdir(parents=True, exist_ok=True)
    strip_arr = np.linspace(50.0, 150.0, 64 * 2048, dtype=np.float32).reshape(64, 2048)
    with rasterio.open(
        strip_path,
        "w",
        driver="GTiff",
        width=2048,
        height=64,
        count=1,
        dtype="float32",
        crs="EPSG:4326",
        transform=from_origin(147.79, 61.64, 0.0001, 0.0001),
        nodata=-32767.0,
    ) as dst:
        dst.write(strip_arr, 1)

    detail = inspect_geotiff_header(
        path=strip_path,
        layer_id="strip001",
        display_name="strip.tif",
        relative_path="uploads/strip001.tif",
        source="uploaded",
        max_pixels=10_000_000,
    )
    repo.upsert(detail=detail, source_path=strip_path, mtime_ns=1)

    pipeline = CogPipeline(settings=settings, repo=repo)
    try:
        pipeline.submit("strip001", strip_path, detail.raster_kind, detail.dtype)
        pipeline.wait_all(timeout=15.0)
        cog_path = settings.cogs_dir / "strip001.tif"
        assert cog_path.exists()
        with rasterio.open(cog_path) as cog_src:
            assert cog_src.overviews(1) == [2, 4, 8]

        # 2. Simulate concurrent DELETE right before cog_translate finishes
        race_src = settings.uploads_dir / "race001.tif"
        with rasterio.open(
            race_src,
            "w",
            driver="GTiff",
            width=512,
            height=512,
            count=1,
            dtype="float32",
            crs="EPSG:4326",
            transform=from_origin(30.25, 60.05, 0.0001, 0.0001),
            nodata=-32767.0,
        ) as dst:
            dst.write(np.full((512, 512), 100.0, dtype=np.float32), 1)

        race_detail = inspect_geotiff_header(
            path=race_src,
            layer_id="race001",
            display_name="race.tif",
            relative_path="uploads/race001.tif",
            source="uploaded",
            max_pixels=10_000_000,
        )
        repo.upsert(detail=race_detail, source_path=race_src, mtime_ns=1)

        from app.services import cog_pipeline as cog_mod

        orig_translate = cog_mod.cog_translate

        def _translate_then_delete(*args, **kwargs):  # type: ignore[no-untyped-def]
            orig_translate(*args, **kwargs)
            repo.delete("race001")

        monkeypatch.setattr(cog_mod, "cog_translate", _translate_then_delete)
        pipeline.submit("race001", race_src, race_detail.raster_kind, race_detail.dtype)
        pipeline.wait_all(timeout=15.0)

        assert not (settings.cogs_dir / "race001.tif").exists()
        assert not (settings.cogs_dir / "race001.tmp.tif").exists()
    finally:
        pipeline.shutdown(wait=True)


async def test_palette_transparent_entry_uncatalogued_fallback_and_point_extra_band(
    api_client: AsyncClient,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Transparent palette alpha=0 stays transparent; unseen class uses CVD_SAFE_PALETTE."""
    pal_path = tmp_path / "pal_sparse_class.tif"
    arr = np.full((64, 64), 1, dtype=np.uint8)
    arr[:16, :16] = 0
    arr[48:64, 48:64] = 40  # Beyond 32-class cap if 33+ classes, or unseen if rare
    cmap = {0: (0, 0, 0, 0), 1: (45, 122, 71, 255)}
    for idx in range(2, 41):
        cmap[idx] = (100, 100, 100, 255)
    with rasterio.open(
        pal_path,
        "w",
        driver="GTiff",
        width=64,
        height=64,
        count=1,
        dtype="uint8",
        crs="EPSG:4326",
        transform=from_origin(30.25, 60.05, 0.0001, 0.0001),
    ) as dst:
        dst.write(arr, 1)
        dst.write_colormap(1, cmap)

    monkeypatch.setattr(
        rasterio.io.DatasetReader,
        "colormap",
        lambda self, bidx: dict(cmap),
    )

    detail = inspect_geotiff_header(
        path=pal_path,
        layer_id="pal-tr",
        display_name="pal.tif",
        relative_path="pal.tif",
        source="uploaded",
        max_pixels=10_000_000,
    )
    assert detail.categories is not None
    assert all(c.value != 0 for c in detail.categories)

    # Render via TileService with only category 1 in categories so class 40 exercises fallback
    tiler = TileService()
    detail_subset = detail.model_copy(update={"categories": [detail.categories[0]]})
    record = StoredLayerRecord(
        detail=detail_subset,
        source_path=pal_path,
        cog_path=None,
        file_size_bytes=pal_path.stat().st_size,
        mtime_ns=0,
    )
    z, x, y = _inbounds_tile_xyz(detail.bounds_wgs84 or [30.25, 60.0436, 30.2564, 60.05], 14)
    png = tiler.render_tile(record=record, z=z, x=x, y=y)
    rgba = _decode_png(png)
    # Class 0 pixels inside the raster preview are transparent (not opaque #000000)
    prev_rgba = _decode_png(tiler.render_preview(record, max_size=64))
    assert np.any(prev_rgba[..., 3] == 0)
    assert np.any((prev_rgba[..., 0] == 45) & (prev_rgba[..., 1] == 122))
    # Class 40 pixel falls back deterministically to CVD_SAFE_PALETTE[40 % len]
    expected_hex = CVD_SAFE_PALETTE[40 % len(CVD_SAFE_PALETTE)].lstrip("#")
    er, eg, eb = int(expected_hex[0:2], 16), int(expected_hex[2:4], 16), int(expected_hex[4:6], 16)
    assert np.any((rgba[..., 0] == er) & (rgba[..., 1] == eg) & (rgba[..., 2] == eb))

    # query_point with expression referencing b4 (alpha band outside data_bands)
    rgba_path = tmp_path / "rgba_pt.tif"
    rgba_arr = np.zeros((4, 32, 32), dtype=np.uint8)
    rgba_arr[0] = 100
    rgba_arr[1] = 150
    rgba_arr[2] = 200
    rgba_arr[3] = 255
    with rasterio.open(
        rgba_path,
        "w",
        driver="GTiff",
        width=32,
        height=32,
        count=4,
        dtype="uint8",
        crs="EPSG:4326",
        transform=from_origin(30.25, 60.05, 0.0001, 0.0001),
    ) as dst:
        dst.write(rgba_arr)
        dst.colorinterp = [
            ColorInterp.red,
            ColorInterp.green,
            ColorInterp.blue,
            ColorInterp.alpha,
        ]
    with rgba_path.open("rb") as fh:
        up = await api_client.post(
            "/api/layers/upload",
            files=[("files", ("rgba_pt.tif", fh, "image/tiff"))],
        )
    assert up.status_code == 202
    lid = up.json()["layers"][0]["id"]
    bounds = up.json()["layers"][0]["bounds_wgs84"]
    pt = await api_client.get(
        f"/api/layers/{lid}/point",
        params={
            "lon": 0.5 * (bounds[0] + bounds[2]),
            "lat": 0.5 * (bounds[1] + bounds[3]),
            "expression": "b4-b1",
        },
    )
    assert pt.status_code == 200
    assert pt.json()["expression_value"] == pytest.approx(155.0)


def test_raw_tile_cache_reused_and_antimeridian_bounds(
    synthetic_float32_dem: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Changing colormap/hillshade reuses decoded raw tile cache; antimeridian bounds match."""
    assert _bounds_intersect([179.5, 10.0, -179.5, 20.0], (179.8, 12.0, 180.0, 15.0))
    assert _bounds_intersect([179.5, 10.0, -179.5, 20.0], (-180.0, 12.0, -179.8, 15.0))
    assert not _bounds_intersect([179.5, 10.0, -179.5, 20.0], (10.0, 12.0, 20.0, 15.0))

    read_calls = 0
    orig_read_tile_raw = TileService._read_tile_raw

    def _counting_read_tile_raw(self: TileService, *args, **kwargs):  # type: ignore[no-untyped-def]
        nonlocal read_calls
        read_calls += 1
        return orig_read_tile_raw(self, *args, **kwargs)

    monkeypatch.setattr(TileService, "_read_tile_raw", _counting_read_tile_raw)

    detail = inspect_geotiff_header(
        path=synthetic_float32_dem,
        layer_id="cache-dem",
        display_name="dem.tif",
        relative_path="dem.tif",
        source="uploaded",
        max_pixels=10_000_000,
    )
    rec = StoredLayerRecord(
        detail=detail,
        source_path=synthetic_float32_dem,
        cog_path=None,
        file_size_bytes=synthetic_float32_dem.stat().st_size,
        mtime_ns=0,
    )
    tiler = TileService(cache_size=64, raw_cache_size=16)
    z, x, y = _inbounds_tile_xyz(detail.bounds_wgs84 or [30.25, 60.04, 30.26, 60.05], 15)

    tiler.render_tile(record=rec, z=z, x=x, y=y, colormap="terrain", hillshade=True)
    tiler.render_tile(record=rec, z=z, x=x, y=y, colormap="viridis", hillshade=False)
    tiler.render_tile(record=rec, z=z, x=x, y=y, colormap="inferno", azimuth=180.0, hillshade=True)
    assert read_calls == 1
    tiler.close()


async def test_batch_upload_rollback_cache_control_and_startup_recovery(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    synthetic_rgba_ortho: Path,
    synthetic_float32_dem: Path,
) -> None:
    """Batch upload rolls back on error; converting tiles use no-store; startup recovers jobs."""
    input_dir = tmp_path / "in"
    storage_dir = tmp_path / "store"
    input_dir.mkdir()
    storage_dir.mkdir()

    monkeypatch.setenv("INPUT_DIR", str(input_dir))
    monkeypatch.setenv("STORAGE_DIR", str(storage_dir))
    get_settings.cache_clear()

    # 1. Batch upload rollback when 2nd file is invalid TIFF
    app = create_app()
    try:
        async with app.router.lifespan_context(app):
            transport = ASGITransport(app=app)
            async with AsyncClient(transport=transport, base_url="http://testserver") as client:
                with synthetic_rgba_ortho.open("rb") as fh:
                    bad_batch = await client.post(
                        "/api/layers/upload",
                        files=[
                            ("files", ("good.tif", fh, "image/tiff")),
                            ("files", ("bad.tif", b"not-a-tiff", "image/tiff")),
                        ],
                    )
                assert bad_batch.status_code == 400
                assert (await client.get("/api/layers")).json() == []
                assert list((storage_dir / "uploads").glob("*.tif")) == []

                # Missing source file returns 404 instead of 500
                with synthetic_rgba_ortho.open("rb") as fh:
                    ok_up = await client.post(
                        "/api/layers/upload",
                        files=[("files", ("ok.tif", fh, "image/tiff"))],
                    )
                assert ok_up.status_code == 202
                ok_layer = ok_up.json()["layers"][0]
                ok_id = ok_layer["id"]
                (storage_dir / "uploads" / f"{ok_id}.tif").unlink()
                assert (await client.get(f"/api/layers/{ok_id}/preview.png")).status_code == 404
                await client.delete(f"/api/layers/{ok_id}")

        # 2. Seed two pending uploaded layers in DB before startup: one with file, one missing
        repo = LayerRepository(storage_dir / "registry.db")
        existing_src = storage_dir / "uploads" / "recoverok123.tif"
        existing_src.write_bytes(synthetic_float32_dem.read_bytes())
        d_ok = inspect_geotiff_header(
            path=existing_src,
            layer_id="recoverok123",
            display_name="recover_ok.tif",
            relative_path="uploads/recoverok123.tif",
            source="uploaded",
            max_pixels=10_000_000,
        )
        repo.upsert(detail=d_ok, source_path=existing_src, mtime_ns=1)

        missing_src = storage_dir / "uploads" / "recoverbad12.tif"
        d_bad = d_ok.model_copy(
            update={
                "id": "recoverbad12",
                "name": "recover_bad.tif",
                "relative_path": "uploads/recoverbad12.tif",
            }
        )
        repo.upsert(detail=d_bad, source_path=missing_src, mtime_ns=1)

        app2 = create_app()
        async with app2.router.lifespan_context(app2):
            transport2 = ASGITransport(app=app2)
            async with AsyncClient(transport=transport2, base_url="http://testserver") as client2:
                # While converting (or immediately after startup), missing source is marked error
                bad_state = (await client2.get("/api/layers/recoverbad12")).json()
                assert bad_state["status"] == "error"

                # Test Cache-Control: no-store if still converting
                z, x, y = _inbounds_tile_xyz(d_ok.bounds_wgs84 or [30.25, 60.04, 30.26, 60.05], 15)
                tile_r = await client2.get(f"/tiles/recoverok123/{z}/{x}/{y}.png")
                assert tile_r.status_code == 200
                cur_status = (await client2.get("/api/layers/recoverok123")).json()["status"]
                if cur_status != "ready":
                    assert tile_r.headers["cache-control"] == "no-store"

                ready = await _wait_for_status(client2, "recoverok123", "ready")
                assert ready["cog_size_bytes"] is not None
                tile_r2 = await client2.get(f"/tiles/recoverok123/{z}/{x}/{y}.png")
                assert (
                    tile_r2.headers["cache-control"]
                    == "public, max-age=3600, stale-while-revalidate=86400"
                )
    finally:
        get_settings.cache_clear()
