"""Targeted regression tests for backend audit fixes."""

from __future__ import annotations

import io
import threading
import time
from collections.abc import AsyncIterator
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np
import pytest
import rasterio
from httpx import ASGITransport, AsyncClient
from PIL import Image
from rasterio.crs import CRS
from rasterio.enums import ColorInterp
from rasterio.transform import Affine, from_origin

from app.config import Settings, get_settings
from app.db import LayerRepository, StoredLayerRecord
from app.main import create_app
from app.schemas import BandStats
from app.services.classifier import _format_single_rescale, classify_raster
from app.services.cog_pipeline import CogPipeline, cleanup_orphan_temp_files
from app.services.inspector import inspect_geotiff_header
from app.services.scanner import scan_input_directory
from app.services.tiler import TileService


def _decode_png(png_bytes: bytes) -> np.ndarray:
    with Image.open(io.BytesIO(png_bytes)) as img:
        return np.asarray(img.convert("RGBA"))


async def test_upload_boundary_charset_and_chunked_dos_limits(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Reject >256 boundary with 400, survive charset=hex, and block chunked size bypasses."""
    input_dir = tmp_path / "input"
    storage_dir = tmp_path / "storage"
    input_dir.mkdir()
    storage_dir.mkdir()
    monkeypatch.setenv("INPUT_DIR", str(input_dir))
    monkeypatch.setenv("STORAGE_DIR", str(storage_dir))
    monkeypatch.setenv("MAX_UPLOAD_SIZE_MB", "1")
    get_settings.cache_clear()

    app = create_app()
    try:
        async with app.router.lifespan_context(app):
            transport = ASGITransport(app=app)
            async with AsyncClient(transport=transport, base_url="http://testserver") as client:
                # 1. Boundary > 256 bytes must return 400 (not 500)
                long_boundary = "a" * 257
                resp = await client.post(
                    "/api/layers/upload",
                    content=b"--" + long_boundary.encode() + b"--\r\n",
                    headers={"Content-Type": f"multipart/form-data; boundary={long_boundary}"},
                )
                assert resp.status_code == 400

                # 2. Non-text charset (hex) must not crash with 500 LookupError
                b2 = "b2"
                payload = (
                    f"--{b2}\r\n"
                    'Content-Disposition: form-data; name="files"; filename="bad.tif"\r\n'
                    "Content-Type: image/tiff\r\n\r\n"
                    "NOT_TIFF\r\n"
                    f"--{b2}--\r\n"
                ).encode()
                resp = await client.post(
                    "/api/layers/upload",
                    content=payload,
                    headers={"Content-Type": f"multipart/form-data; boundary={b2}; charset=hex"},
                )
                assert resp.status_code == 400

                # 3. Ignored file part (field name != files) still counts against max_upload_bytes
                b3 = "b3"

                async def _ignored_part_stream() -> AsyncIterator[bytes]:
                    yield (
                        f"--{b3}\r\n"
                        'Content-Disposition: form-data; name="other"; filename="junk.bin"\r\n'
                        "\r\n"
                    ).encode()
                    chunk = b"\x00" * (256 * 1024)
                    for _ in range(8):
                        yield chunk
                    yield f"\r\n--{b3}--\r\n".encode()

                resp = await client.post(
                    "/api/layers/upload",
                    content=_ignored_part_stream(),
                    headers={"Content-Type": f"multipart/form-data; boundary={b3}"},
                )
                assert resp.status_code == 413

                # 4. Oversized epilogue after closing boundary must abort with 413
                b4 = "b4"

                async def _epilogue_stream() -> AsyncIterator[bytes]:
                    yield (
                        (
                            f"--{b4}\r\n"
                            'Content-Disposition: form-data; name="files"; filename="ok.tif"\r\n'
                            "\r\nII*\x00"
                        ).encode()
                        + (b"\x00" * 16)
                        + f"\r\n--{b4}--\r\n".encode()
                    )
                    junk = b"X" * (256 * 1024)
                    for _ in range(25):
                        yield junk

                resp = await client.post(
                    "/api/layers/upload",
                    content=_epilogue_stream(),
                    headers={"Content-Type": f"multipart/form-data; boundary={b4}"},
                )
                assert resp.status_code == 413
    finally:
        get_settings.cache_clear()


def test_inspector_float32_nodata_and_custom_projected_crs(tmp_path: Path) -> None:
    """Float32 -3.4e38 nodata masks cleanly and non-bound custom projected CRS stays custom."""
    # 1. Float32 DEM with -3.4028235e+38 nodata sentinel
    f32_path = tmp_path / "f32_nodata.tif"
    arr = np.full((64, 64), np.float32(-3.4028235e38), dtype=np.float32)
    arr[16:48, 16:48] = np.linspace(100.0, 200.0, 32 * 32, dtype=np.float32).reshape(32, 32)
    with rasterio.open(
        f32_path,
        "w",
        driver="GTiff",
        width=64,
        height=64,
        count=1,
        dtype="float32",
        crs="EPSG:4326",
        transform=from_origin(30.0, 60.0, 0.001, 0.001),
        nodata=-3.4028235e38,
    ) as dst:
        dst.write(arr, 1)

    det = inspect_geotiff_header(
        path=f32_path,
        layer_id="f32-nd",
        display_name="f32_nodata.tif",
        relative_path="f32_nodata.tif",
        source="uploaded",
        max_pixels=10_000_000,
    )
    assert 99.0 <= det.bands_stats[0].min <= 105.0
    assert 195.0 <= det.bands_stats[0].max <= 201.0
    assert 20.0 <= det.bands_stats[0].valid_percent <= 30.0

    # 2. Custom ProjectedCRS on WGS84 datum must NOT collapse to EPSG:4326
    custom_crs = CRS.from_proj4(
        "+proj=tmerc +lat_0=55.0 +lon_0=37.5 +k=1 +x_0=0 +y_0=0 +datum=WGS84 +units=m +no_defs"
    )
    custom_path = tmp_path / "custom_proj.tif"
    with rasterio.open(
        custom_path,
        "w",
        driver="GTiff",
        width=64,
        height=64,
        count=1,
        dtype="float32",
        crs=custom_crs,
        transform=from_origin(0.0, 100.0, 1.0, 1.0),
    ) as dst:
        dst.write(np.ones((64, 64), dtype=np.float32), 1)

    custom_det = inspect_geotiff_header(
        path=custom_path,
        layer_id="custom-proj",
        display_name="custom_proj.tif",
        relative_path="custom_proj.tif",
        source="uploaded",
        max_pixels=10_000_000,
    )
    assert custom_det.crs_epsg is None
    assert custom_det.processing_flags.is_custom_crs is True


def test_classifier_near_infrared_not_red_and_small_float_rescale() -> None:
    """Near Infrared band must not match 'red', and small float rescale keeps non-zero span."""
    stats = [
        BandStats(
            band_index=i,
            description=desc,
            color_interp="undefined",
            min=0.00001,
            max=0.00004,
            mean=0.000025,
            std=0.00001,
            p2=0.000012,
            p98=0.000038,
            valid_percent=100.0,
            histogram_counts=[],
            histogram_bins=[],
        )
        for i, desc in enumerate(["Near Infrared", "Green", "Red", "Blue"], start=1)
    ]
    res = classify_raster(
        data_bands=[1, 2, 3, 4],
        dtype="float32",
        has_colormap=False,
        embedded_colormap=None,
        nodata=None,
        crs_wkt=None,
        tags={},
        display_name="ms.tif",
        descriptions=["Near Infrared", "Green", "Red", "Blue"],
        bands_stats=stats,
        primary_band_sample=None,
    )
    ndvi = next(p for p in res.spectral_presets if p.id == "ndvi")
    # NIR=b1, Red=b3 (must NOT be b1-b1)
    assert ndvi.expression == "(b1-b3)/(b1+b3)"

    small_rescale = _format_single_rescale(stats[0])
    assert small_rescale is not None
    lo_s, hi_s = small_rescale.split(",")
    assert float(hi_s) > float(lo_s)


def test_tiler_cubic_clamp_utm_z0_south_up_rgba_nodata_and_cross_thread_close(
    tmp_path: Path,
) -> None:
    """Verify cubic uint16 clamp, UTM z=0, south-up 3857, RGBA+nodata, and cross-thread close."""
    tiler = TileService()
    try:
        # 1. uint16 cubic step edge must clamp to [0, 65535] (no wraparound to ~63000)
        step_path = tmp_path / "step_u16.tif"
        step = np.zeros((64, 64), dtype=np.uint16)
        step[:, 32:] = 50000
        with rasterio.open(
            step_path,
            "w",
            driver="GTiff",
            width=64,
            height=64,
            count=1,
            dtype="uint16",
            crs="EPSG:4326",
            transform=from_origin(30.0, 60.0, 0.001, 0.001),
        ) as dst:
            dst.write(step, 1)
        step_det = inspect_geotiff_header(
            path=step_path,
            layer_id="step-u16",
            display_name="step_u16.tif",
            relative_path="step_u16.tif",
            source="uploaded",
            max_pixels=10_000_000,
        )
        tile = tiler._tms.tile(30.032, 59.968, 13)
        raw_cubic, _ = tiler._read_tile_raw(
            detail=step_det,
            active_path=step_path,
            z=tile.z,
            x=tile.x,
            y=tile.y,
            base_bands=[1],
            tile_buffer=0,
            eff_resampling="cubic",
            eff_nodata=None,
            is_buffered_single=False,
        )
        # Left side of step must stay near 0 (not wrapped around to >60000)
        assert int(raw_cubic[0, 128, 30]) < 100

        # 2. Large UTM Zone 37N scene at z=0 must NOT be culled as empty
        utm_path = tmp_path / "utm_big.tif"
        with rasterio.open(
            utm_path,
            "w",
            driver="GTiff",
            width=128,
            height=128,
            count=1,
            dtype="uint8",
            crs="EPSG:32637",
            transform=from_origin(300000.0, 6200000.0, 3125.0, 3125.0),
        ) as dst:
            dst.write(np.full((128, 128), 200, dtype=np.uint8), 1)
        utm_det = inspect_geotiff_header(
            path=utm_path,
            layer_id="utm-z0",
            display_name="utm_big.tif",
            relative_path="utm_big.tif",
            source="uploaded",
            max_pixels=10_000_000,
        )
        utm_rec = StoredLayerRecord(
            detail=utm_det,
            source_path=utm_path,
            cog_path=None,
            file_size_bytes=utm_path.stat().st_size,
            mtime_ns=0,
        )
        z0_rgba = _decode_png(tiler.render_tile(record=utm_rec, z=0, x=0, y=0))
        assert np.any(z0_rgba[..., 3] > 0)

        # 3. South-up EPSG:3857 must render cleanly (no WindowError)
        south_path = tmp_path / "south_3857.tif"
        south_tr = Affine(100.0, 0.0, 3339584.0, 0.0, 100.0, 8399737.0)
        with rasterio.open(
            south_path,
            "w",
            driver="GTiff",
            width=64,
            height=64,
            count=1,
            dtype="uint8",
            crs="EPSG:3857",
            transform=south_tr,
        ) as dst:
            dst.write(np.full((64, 64), 150, dtype=np.uint8), 1)
        south_det = inspect_geotiff_header(
            path=south_path,
            layer_id="south-3857",
            display_name="south_3857.tif",
            relative_path="south_3857.tif",
            source="uploaded",
            max_pixels=10_000_000,
        )
        south_rec = StoredLayerRecord(
            detail=south_det,
            source_path=south_path,
            cog_path=None,
            file_size_bytes=south_path.stat().st_size,
            mtime_ns=0,
        )
        assert south_det.bounds_wgs84 is not None
        st = tiler._tms.tile(
            0.5 * (south_det.bounds_wgs84[0] + south_det.bounds_wgs84[2]),
            0.5 * (south_det.bounds_wgs84[1] + south_det.bounds_wgs84[3]),
            12,
        )
        south_rgba = _decode_png(tiler.render_tile(record=south_rec, z=st.z, x=st.x, y=st.y))
        assert np.any(south_rgba[..., 3] > 0)

        # 4. RGBA + ?nodata keeps alpha=0 white collar transparent & ignores out-of-range nodata
        rgba_path = tmp_path / "rgba_collar.tif"
        rgba_arr = np.full((4, 64, 64), 120, dtype=np.uint8)
        rgba_arr[3] = 255
        rgba_arr[0:3, :32, :32] = 255
        rgba_arr[3, :32, :32] = 0
        with rasterio.open(
            rgba_path,
            "w",
            driver="GTiff",
            width=64,
            height=64,
            count=4,
            dtype="uint8",
            crs="EPSG:4326",
            transform=from_origin(30.25, 60.05, 0.0005, 0.0005),
        ) as dst:
            dst.write(rgba_arr)
            dst.colorinterp = (
                ColorInterp.red,
                ColorInterp.green,
                ColorInterp.blue,
                ColorInterp.alpha,
            )
        rgba_det = inspect_geotiff_header(
            path=rgba_path,
            layer_id="rgba-nd",
            display_name="rgba_collar.tif",
            relative_path="rgba_collar.tif",
            source="uploaded",
            max_pixels=10_000_000,
        )
        rgba_rec = StoredLayerRecord(
            detail=rgba_det,
            source_path=rgba_path,
            cog_path=None,
            file_size_bytes=rgba_path.stat().st_size,
            mtime_ns=0,
        )
        rt = tiler._tms.tile(30.266, 60.034, 13)
        rgba_with_nd = _decode_png(
            tiler.render_tile(record=rgba_rec, z=rt.z, x=rt.x, y=rt.y, nodata=50.0)
        )
        assert np.any(rgba_with_nd[..., 3] == 0)
        assert not np.any(
            (rgba_with_nd[..., 0] == 255)
            & (rgba_with_nd[..., 1] == 255)
            & (rgba_with_nd[..., 3] == 255)
        )

        # Out-of-range nodata=-9999 on uint8 must leave OOB pixels transparent
        oob_nd = _decode_png(
            tiler.render_tile(record=rgba_rec, z=rt.z, x=rt.x, y=rt.y, nodata=-9999.0)
        )
        assert np.any(oob_nd[..., 3] == 0)

        # 5. Cross-thread invalidate_layer() and close() close idle worker thread datasets
        with ThreadPoolExecutor(max_workers=2) as pool:

            def _open_on_worker() -> int:
                tiler.render_preview(rgba_rec, max_size=64)
                return len(tiler._thread_datasets())

            assert pool.submit(_open_on_worker).result() >= 1
            tiler.invalidate_layer("rgba-nd")
            assert all(
                k[1] != "rgba-nd" for st_obj in tiler._thread_states for k in st_obj.datasets
            )

            assert pool.submit(_open_on_worker).result() >= 1
            tiler.close()
            assert all(len(st_obj.datasets) == 0 for st_obj in tiler._thread_states)
    finally:
        tiler.close()


def test_rescan_cog_pipeline_race_and_orphan_temp_cleanup(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """In-flight v1 COG job must not attach stale COG or error onto v2; orphans get swept."""
    input_dir = tmp_path / "input"
    storage_dir = tmp_path / "storage"
    input_dir.mkdir()
    storage_dir.mkdir()

    # Create orphan temp files in cogs_dir
    cogs_dir = storage_dir / "cogs"
    cogs_dir.mkdir(parents=True)
    orphan = cogs_dir / "deadlayer.abc12345.tmp.tif"
    orphan.write_bytes(b"junk")
    cleanup_orphan_temp_files(cogs_dir)
    assert not orphan.exists()

    tif_path = input_dir / "replace_me.tif"

    def _write_non_cog(val: int) -> None:
        with rasterio.open(
            tif_path,
            "w",
            driver="GTiff",
            width=64,
            height=64,
            count=1,
            dtype="uint8",
            crs="EPSG:4326",
            transform=from_origin(30.0, 60.0, 0.001, 0.001),
        ) as dst:
            dst.write(np.full((64, 64), val, dtype=np.uint8), 1)

    _write_non_cog(10)
    settings = Settings(input_dir=input_dir, storage_dir=storage_dir, worker_concurrency=1)
    repo = LayerRepository(settings.db_path)
    tiler = TileService()

    v1_entered = threading.Event()
    release_v1 = threading.Event()
    call_count = 0
    import app.services.cog_pipeline as cog_mod

    orig_cog_translate = cog_mod.cog_translate

    def _slow_first_cog_translate(src, dst, *args, **kwargs):  # type: ignore[no-untyped-def]
        nonlocal call_count
        call_count += 1
        if call_count == 1:
            v1_entered.set()
            release_v1.wait(timeout=5.0)
        return orig_cog_translate(src, dst, *args, **kwargs)

    monkeypatch.setattr(cog_mod, "cog_translate", _slow_first_cog_translate)
    pipeline = CogPipeline(settings=settings, repo=repo, on_layer_ready=tiler.invalidate_layer)
    try:
        scan_input_directory(settings, repo, pipeline, tiler)
        assert v1_entered.wait(timeout=5.0)

        # Replace v1 with v2 while v1 COG conversion is blocked mid-flight
        time.sleep(0.01)
        _write_non_cog(200)
        res = scan_input_directory(settings, repo, pipeline, tiler)
        assert res.discovered == 1
        assert res.queued_for_cog == 1

        release_v1.set()
        pipeline.wait_all(timeout=15.0)

        recs = repo.list_records_by_source("preloaded")
        assert len(recs) == 1
        rec = recs[0]
        assert rec.detail.status == "ready"
        assert rec.cog_path is not None and rec.cog_path.exists()
        with rasterio.open(rec.cog_path) as cog_ds:
            assert int(cog_ds.read(1)[0, 0]) == 200

        # Corrupt replacement on rescan must prune stale "ready" layer instead of leaving broken row
        tif_path.write_bytes(b"corrupt")
        scan_input_directory(settings, repo, pipeline, tiler)
        assert repo.list_records_by_source("preloaded") == []
    finally:
        release_v1.set()
        pipeline.shutdown(wait=True)
        tiler.close()
