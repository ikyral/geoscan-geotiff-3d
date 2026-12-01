"""Tests for tiler accuracy vs rio-tiler, cache invalidation, DB cache, and fast point query."""

from __future__ import annotations

import asyncio
import io
import math
import shutil
import threading
import time
import warnings
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import morecantile
import numpy as np
import pytest
import rasterio
from httpx import AsyncClient
from PIL import Image
from rasterio.enums import Resampling
from rasterio.transform import from_origin
from rio_tiler.errors import NoOverviewWarning, ZoomOutsideNativeRangeWarning
from rio_tiler.io import Reader

from app.config import Settings
from app.db import LayerRepository, StoredLayerRecord
from app.services.classifier import CVD_SAFE_PALETTE
from app.services.cog_pipeline import CogPipeline
from app.services.inspector import inspect_geotiff_header
from app.services.scanner import scan_input_directory
from app.services.tiler import (
    HILLSHADE_BUFFER,
    TILE_SIZE,
    TileService,
    _apply_categories_rgba,
    _apply_hillshade_lighting,
    _compute_horn_hillshade_grid,
    _encode_rgba_png,
    _extract_array_and_valid,
    _rescale_channel_to_u8,
    _select_overview_level,
    evaluate_expression,
    get_colormap_lut,
    transparent_tile_png,
    transparent_tile_webp,
)


def _decode_png_rgba(png_bytes: bytes) -> np.ndarray:
    img = Image.open(io.BytesIO(png_bytes))
    assert img.mode == "RGBA"
    return np.asarray(img)


def _tms() -> morecantile.TileMatrixSet:
    return morecantile.tms.get("WebMercatorQuad")


def _reference_rio_tiler_tile(
    path: Path,
    z: int,
    x: int,
    y: int,
    *,
    indexes: list[int],
    shifted_alpha: bool = False,
    resampling: str = "bilinear",
    nodata: float | None = None,
    tile_buffer: int = 0,
) -> tuple[np.ndarray, np.ndarray]:
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", NoOverviewWarning)
        warnings.simplefilter("ignore", ZoomOutsideNativeRangeWarning)
        with Reader(str(path)) as dst:
            img = dst.tile(
                x,
                y,
                z,
                tilesize=TILE_SIZE,
                indexes=indexes,
                buffer=tile_buffer if tile_buffer > 0 else None,
                resampling_method=resampling,
                reproject_method=resampling,
                nodata=nodata,
            )
    return _extract_array_and_valid(
        img.array,
        shifted_alpha_present=shifted_alpha,
        resampling=resampling,  # type: ignore[arg-type]
    )


def test_tiler_accuracy_vs_rio_tiler_interior_edge_3857_mask_nodata_and_shifted_alpha(
    tmp_path: Path,
    synthetic_rgba_ortho: Path,
    synthetic_float32_dem: Path,
) -> None:
    """New TileService matches rio-tiler across UTM, 3857, edge tiles, masks, and shifted alpha."""
    tiler = TileService(cache_size=64)
    tms = _tms()
    try:
        # 1. UTM RGBA ortho with overviews: interior and edge tiles
        ortho_det = inspect_geotiff_header(
            path=synthetic_rgba_ortho,
            layer_id="utm-ortho",
            display_name="ortho.tif",
            relative_path="ortho.tif",
            source="preloaded",
            max_pixels=10_000_000,
        )
        ortho_rec = StoredLayerRecord(
            detail=ortho_det,
            source_path=synthetic_rgba_ortho,
            cog_path=None,
            file_size_bytes=synthetic_rgba_ortho.stat().st_size,
            mtime_ns=0,
        )
        assert ortho_det.bounds_wgs84 is not None
        # Edge tile at top-left corner and interior tile
        tl_tile = tms.tile(ortho_det.bounds_wgs84[0], ortho_det.bounds_wgs84[3], 17)
        mid_tile = tms.tile(
            0.5 * (ortho_det.bounds_wgs84[0] + ortho_det.bounds_wgs84[2]),
            0.5 * (ortho_det.bounds_wgs84[1] + ortho_det.bounds_wgs84[3]),
            17,
        )
        for tile in (tl_tile, mid_tile):
            new_data, new_valid = tiler._read_tile_raw(
                detail=ortho_det,
                active_path=synthetic_rgba_ortho,
                z=tile.z,
                x=tile.x,
                y=tile.y,
                base_bands=[1, 2, 3],
                tile_buffer=0,
                eff_resampling="bilinear",
                eff_nodata=None,
                is_buffered_single=False,
            )
            ref_data, ref_valid = _reference_rio_tiler_tile(
                synthetic_rgba_ortho,
                tile.z,
                tile.x,
                tile.y,
                indexes=[1, 2, 3],
                resampling="bilinear",
            )
            assert int(np.sum(new_valid != ref_valid)) == 0
            assert np.array_equal(new_data[:, new_valid], ref_data[:, ref_valid])

        # 2. Native EPSG:3857 raster (interior + partial edge tile) with explicit nodata
        merc_path = tmp_path / "native_3857.tif"
        merc_arr = np.arange(1, 512 * 512 + 1, dtype=np.float32).reshape(512, 512)
        merc_arr[:32, :32] = -9999.0
        # Centered at WebMercator (0, 0) with 10m pixel size -> spans multiple z=12 edge tiles
        with rasterio.open(
            merc_path,
            "w",
            driver="GTiff",
            width=512,
            height=512,
            count=1,
            dtype="float32",
            crs="EPSG:3857",
            transform=from_origin(-2560.0, 2560.0, 10.0, 10.0),
            nodata=-9999.0,
            tiled=True,
            blockxsize=256,
            blockysize=256,
        ) as dst:
            dst.write(merc_arr, 1)
            dst.build_overviews([2, 4], Resampling.average)

        merc_det = inspect_geotiff_header(
            path=merc_path,
            layer_id="merc-1",
            display_name="native_3857.tif",
            relative_path="native_3857.tif",
            source="preloaded",
            max_pixels=10_000_000,
        )
        # z=14 (native res): exact match with rio-tiler; z=12 (edge): interior matches exactly
        # (1-row diff on edge comes from rio-tiler's 4326->3857 roundtrip vs exact 3857 bounds)
        edge_merc = tms.tile(0.005, 0.005, 12)
        new_m_data, new_m_valid = tiler._read_tile_raw(
            detail=merc_det,
            active_path=merc_path,
            z=edge_merc.z,
            x=edge_merc.x,
            y=edge_merc.y,
            base_bands=[1],
            tile_buffer=HILLSHADE_BUFFER,
            eff_resampling="nearest",
            eff_nodata=-9999.0,
            is_buffered_single=True,
        )
        ref_m_data, ref_m_valid = _reference_rio_tiler_tile(
            merc_path,
            edge_merc.z,
            edge_merc.x,
            edge_merc.y,
            indexes=[1],
            resampling="nearest",
            nodata=-9999.0,
            tile_buffer=HILLSHADE_BUFFER,
        )
        both_m = new_m_valid & ref_m_valid
        assert both_m.any()
        assert int(np.sum(new_m_valid != ref_m_valid)) <= 260
        assert float(np.median(np.abs(new_m_data[:, both_m] - ref_m_data[:, both_m]))) == 0.0

        native_merc = tms.tile(0.005, 0.005, 14)
        new_m14_data, new_m14_valid = tiler._read_tile_raw(
            detail=merc_det,
            active_path=merc_path,
            z=native_merc.z,
            x=native_merc.x,
            y=native_merc.y,
            base_bands=[1],
            tile_buffer=HILLSHADE_BUFFER,
            eff_resampling="nearest",
            eff_nodata=-9999.0,
            is_buffered_single=True,
        )
        ref_m14_data, ref_m14_valid = _reference_rio_tiler_tile(
            merc_path,
            native_merc.z,
            native_merc.x,
            native_merc.y,
            indexes=[1],
            resampling="nearest",
            nodata=-9999.0,
            tile_buffer=HILLSHADE_BUFFER,
        )
        assert np.array_equal(new_m14_valid, ref_m14_valid)
        assert np.allclose(
            new_m14_data[:, new_m14_valid], ref_m14_data[:, ref_m14_valid], atol=1e-4
        )

        # 3. Internal MaskFlags.per_dataset raster (no alpha, no nodata)
        msk_path = tmp_path / "internal_mask.tif"
        msk_arr = np.full((3, 128, 128), 160, dtype=np.uint8)
        with rasterio.open(
            msk_path,
            "w",
            driver="GTiff",
            width=128,
            height=128,
            count=3,
            dtype="uint8",
            crs="EPSG:4326",
            transform=from_origin(30.25, 60.05, 0.0001, 0.0001),
        ) as dst:
            dst.write(msk_arr)
            mask = np.full((128, 128), 255, dtype=np.uint8)
            mask[:32, :32] = 0
            dst.write_mask(mask)

        msk_det = inspect_geotiff_header(
            path=msk_path,
            layer_id="msk-1",
            display_name="internal_mask.tif",
            relative_path="internal_mask.tif",
            source="preloaded",
            max_pixels=10_000_000,
        )
        assert msk_det.bounds_wgs84 is not None
        mt = tms.tile(30.255, 60.045, 14)
        new_k_data, new_k_valid = tiler._read_tile_raw(
            detail=msk_det,
            active_path=msk_path,
            z=mt.z,
            x=mt.x,
            y=mt.y,
            base_bands=[1, 2, 3],
            tile_buffer=0,
            eff_resampling="nearest",
            eff_nodata=None,
            is_buffered_single=False,
        )
        ref_k_data, ref_k_valid = _reference_rio_tiler_tile(
            msk_path,
            mt.z,
            mt.x,
            mt.y,
            indexes=[1, 2, 3],
            resampling="nearest",
        )
        assert np.array_equal(new_k_valid, ref_k_valid)
        assert np.array_equal(new_k_data[:, new_k_valid], ref_k_data[:, ref_k_valid])

        # 4. Shifted alpha (MicaSense-like) matches rio-tiler
        ms_path = tmp_path / "shifted_alpha.tif"
        rng = np.random.default_rng(17)
        ms = np.full((6, 128, 128), 65535, dtype=np.uint16)
        ms[5] = 0
        ms[0:5, 24:104, 24:104] = rng.integers(5000, 15000, size=(5, 80, 80), dtype=np.uint16)
        ms[5, 24:104, 24:104] = 65535
        with rasterio.open(
            ms_path,
            "w",
            driver="GTiff",
            width=128,
            height=128,
            count=6,
            dtype="uint16",
            crs="EPSG:4326",
            transform=from_origin(-119.436, 36.560, 0.00005, 0.00005),
            alpha="yes",
        ) as dst:
            dst.write(ms)
        ms_det = inspect_geotiff_header(
            path=ms_path,
            layer_id="ms-shifted",
            display_name="shifted_alpha.tif",
            relative_path="shifted_alpha.tif",
            source="preloaded",
            max_pixels=10_000_000,
        )
        assert ms_det.alpha_band == 6
        mst = tms.tile(-119.433, 36.557, 16)
        new_ms_data, new_ms_valid = tiler._read_tile_raw(
            detail=ms_det,
            active_path=ms_path,
            z=mst.z,
            x=mst.x,
            y=mst.y,
            base_bands=[3, 2, 1],
            tile_buffer=0,
            eff_resampling="bilinear",
            eff_nodata=None,
            is_buffered_single=False,
        )
        ref_ms_data, ref_ms_valid = _reference_rio_tiler_tile(
            ms_path,
            mst.z,
            mst.x,
            mst.y,
            indexes=[3, 2, 1, 6],
            shifted_alpha=True,
            resampling="bilinear",
        )
        assert np.array_equal(new_ms_valid, ref_ms_valid)
        assert np.array_equal(new_ms_data[:, new_ms_valid], ref_ms_data[:, ref_ms_valid])

        # 5. NaN nodata DEM matches rio-tiler
        nan_path = tmp_path / "nan_dem.tif"
        nan_arr = np.linspace(10.0, 90.0, 64 * 64, dtype=np.float32).reshape(64, 64)
        nan_arr[:16, :16] = np.nan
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
            dst.write(nan_arr, 1)
        nan_det = inspect_geotiff_header(
            path=nan_path,
            layer_id="nan-dem",
            display_name="nan_dem.tif",
            relative_path="nan_dem.tif",
            source="preloaded",
            max_pixels=10_000_000,
        )
        nt = tms.tile(30.253, 60.047, 15)
        new_n_data, new_n_valid = tiler._read_tile_raw(
            detail=nan_det,
            active_path=nan_path,
            z=nt.z,
            x=nt.x,
            y=nt.y,
            base_bands=[1],
            tile_buffer=HILLSHADE_BUFFER,
            eff_resampling="bilinear",
            eff_nodata=float("nan"),
            is_buffered_single=True,
        )
        ref_n_data, ref_n_valid = _reference_rio_tiler_tile(
            nan_path,
            nt.z,
            nt.x,
            nt.y,
            indexes=[1],
            resampling="bilinear",
            nodata=float("nan"),
            tile_buffer=HILLSHADE_BUFFER,
        )
        assert np.array_equal(new_n_valid, ref_n_valid)
        assert np.allclose(new_n_data[:, new_n_valid], ref_n_data[:, ref_n_valid], atol=1e-4)

        # Render full PNG to verify RGBA mode and non-empty output
        png = tiler.render_tile(record=ortho_rec, z=mid_tile.z, x=mid_tile.x, y=mid_tile.y)
        assert np.any(_decode_png_rgba(png)[..., 3] > 0)
        assert synthetic_float32_dem.exists()
    finally:
        tiler.close()


def test_categorical_lut_fast_paths_and_horn_hillshade_float32(tmp_path: Path) -> None:
    """Categorical LUT (<=255, 256..65535, negative fallback) and Horn hillshade stay accurate."""
    from app.schemas import CategoryItem

    cats = [
        CategoryItem(value=1, label="Forest", color_hex="#2d7a47"),
        CategoryItem(value=300, label="Urban", color_hex="#d4b84a"),
    ]

    # 1. <=255 fast path + uncatalogued fallback
    arr_u8 = np.array([[1, 40], [0, 1]], dtype=np.float32)
    valid_u8 = np.array([[True, True], [False, True]])
    rgba_u8 = _apply_categories_rgba(arr_u8, valid_u8, cats)
    assert tuple(rgba_u8[0, 0]) == (0x2D, 0x7A, 0x47, 255)
    assert tuple(rgba_u8[1, 0]) == (0, 0, 0, 0)
    fb_hex = CVD_SAFE_PALETTE[40 % len(CVD_SAFE_PALETTE)].lstrip("#")
    assert tuple(rgba_u8[0, 1]) == (
        int(fb_hex[0:2], 16),
        int(fb_hex[2:4], 16),
        int(fb_hex[4:6], 16),
        255,
    )

    # 2. 256..65535 LUT path
    arr_u16 = np.array([[1, 300], [500, 300]], dtype=np.float32)
    valid_u16 = np.ones((2, 2), dtype=bool)
    rgba_u16 = _apply_categories_rgba(arr_u16, valid_u16, cats)
    assert tuple(rgba_u16[0, 1]) == (0xD4, 0xB8, 0x4A, 255)
    fb_500 = CVD_SAFE_PALETTE[500 % len(CVD_SAFE_PALETTE)].lstrip("#")
    assert tuple(rgba_u16[1, 0]) == (
        int(fb_500[0:2], 16),
        int(fb_500[2:4], 16),
        int(fb_500[4:6], 16),
        255,
    )

    # 3. Negative / >65535 fallback path
    arr_neg = np.array([[-3, 1], [70000, 300]], dtype=np.float32)
    rgba_neg = _apply_categories_rgba(arr_neg, valid_u16, cats)
    assert tuple(rgba_neg[0, 1]) == (0x2D, 0x7A, 0x47, 255)
    assert tuple(rgba_neg[1, 1]) == (0xD4, 0xB8, 0x4A, 255)

    # 4. Horn hillshade all-valid fast path vs partial-valid path
    elev = np.linspace(100.0, 200.0, 14 * 14, dtype=np.float32).reshape(14, 14)
    all_valid = np.ones((14, 14), dtype=bool)
    shade_fast = _compute_horn_hillshade_grid(
        elev,
        all_valid,
        buf=2,
        out_h=10,
        out_w=10,
        dx_m=1.0,
        dy_m=1.0,
        azimuth=315.0,
        altitude=45.0,
        z_factor=1.0,
    )
    partial_valid = all_valid.copy()
    partial_valid[0, 0] = False
    shade_partial = _compute_horn_hillshade_grid(
        elev,
        partial_valid,
        buf=2,
        out_h=10,
        out_w=10,
        dx_m=1.0,
        dy_m=1.0,
        azimuth=315.0,
        altitude=45.0,
        z_factor=1.0,
    )
    assert shade_fast.dtype == np.float32
    assert np.allclose(shade_fast[1:, 1:], shade_partial[1:, 1:], atol=1e-6)
    assert tmp_path.exists()


def test_tiler_thread_local_invalidation_and_close_across_threads(
    synthetic_float32_dem: Path,
    synthetic_rgba_ortho: Path,
) -> None:
    """invalidate_layer and close safely purge caches and thread-local DatasetReaders."""
    tiler = TileService(cache_size=64, max_open_datasets=6)
    det = inspect_geotiff_header(
        path=synthetic_rgba_ortho,
        layer_id="inv-layer",
        display_name="ortho.tif",
        relative_path="ortho.tif",
        source="uploaded",
        max_pixels=10_000_000,
    )
    rec = StoredLayerRecord(
        detail=det,
        source_path=synthetic_rgba_ortho,
        cog_path=None,
        file_size_bytes=synthetic_rgba_ortho.stat().st_size,
        mtime_ns=0,
    )
    assert det.bounds_wgs84 is not None
    tile = _tms().tile(
        0.5 * (det.bounds_wgs84[0] + det.bounds_wgs84[2]),
        0.5 * (det.bounds_wgs84[1] + det.bounds_wgs84[3]),
        16,
    )

    # Populate tile, raw, preview, meta, and worker thread-local DatasetReader handles
    def _worker_render() -> int:
        tiler.render_tile(record=rec, z=tile.z, x=tile.x, y=tile.y)
        tiler.render_preview(rec, max_size=64)
        return len(tiler._thread_datasets())

    with ThreadPoolExecutor(max_workers=1) as pool:
        open_before = pool.submit(_worker_render).result()
        assert open_before >= 1

        # Invalidate from main thread (different thread than worker!)
        tiler.invalidate_layer("inv-layer")
        assert all(k[0] != "inv-layer" for k in tiler._cache)
        assert all(k[0] != "inv-layer" for k in tiler._raw_cache)
        assert all(k[0] != "inv-layer" for k in tiler._preview_cache)
        assert all(k[1] != "inv-layer" for k in tiler._meta_cache)
        assert tiler._layer_generations["inv-layer"] == 1

        # Worker re-renders on the same thread -> purges gen=0 handle in its own thread, opens gen=1
        def _worker_recheck() -> list[int]:
            tiler.render_tile(record=rec, z=tile.z, x=tile.x, y=tile.y)
            return [k[4] for k in tiler._thread_datasets()]

        gens = pool.submit(_worker_recheck).result()
        assert len(gens) >= 1
        assert all(g == 1 for g in gens)

        # Close in worker thread before shutdown
        pool.submit(tiler.close).result()

    # Main thread open + close
    tiler.render_preview(rec, max_size=64)
    assert len(tiler._thread_datasets()) >= 1
    tiler.close()
    assert len(tiler._thread_datasets()) == 0
    assert len(tiler._preview_cache) == 0
    assert synthetic_float32_dem.exists()


def test_layer_repository_write_through_cache_consistency_and_concurrency(
    tmp_path: Path,
    synthetic_float32_dem: Path,
) -> None:
    """LayerRepository RAM cache matches SQLite across CRUD ops and concurrent threads."""
    db_path = tmp_path / "registry.db"
    repo = LayerRepository(db_path)

    base_det = inspect_geotiff_header(
        path=synthetic_float32_dem,
        layer_id="layer-b",
        display_name="b.tif",
        relative_path="b.tif",
        source="preloaded",
        max_pixels=10_000_000,
    )
    t0 = datetime(2026, 1, 1, 12, 0, 0, tzinfo=UTC)
    det_b = base_det.model_copy(update={"id": "layer-b", "created_at": t0, "status": "queued"})
    det_a = base_det.model_copy(
        update={
            "id": "layer-a",
            "relative_path": "a.tif",
            "created_at": t0,
            "status": "ready",
        }
    )
    det_c = base_det.model_copy(
        update={
            "id": "layer-c",
            "relative_path": "c.tif",
            "source": "uploaded",
            "created_at": t0 + timedelta(seconds=10),
            "status": "converting",
        }
    )

    repo.upsert(det_b, synthetic_float32_dem, mtime_ns=111)
    repo.upsert(det_a, synthetic_float32_dem, mtime_ns=222)
    repo.upsert(det_c, synthetic_float32_dem, mtime_ns=333)

    # Exact ordering: created_at DESC, id ASC -> layer-c, layer-a, layer-b
    assert [s.id for s in repo.list_summaries()] == ["layer-c", "layer-a", "layer-b"]
    assert repo.count_ready() == 1
    assert len(repo.list_records_by_source("preloaded")) == 2
    assert len(repo.list_records_by_source("uploaded")) == 1
    fp = repo.find_by_fingerprint("preloaded", "b.tif", det_b.file_size_bytes, 111)
    assert fp is not None and fp.detail.id == "layer-b"

    # Update status and delete
    assert repo.update_status(
        "layer-c",
        status="ready",
        progress=100,
        status_message="done",
        cog_path=tmp_path / "c_cog.tif",
        cog_size_bytes=1234,
        processing_time_ms=12.5,
    )
    assert repo.count_ready() == 2
    assert repo.delete("layer-b") is True
    assert repo.delete("layer-b") is False
    assert repo.get_record("layer-b") is None

    # Reopening fresh repository from SQLite produces identical state
    reopened = LayerRepository(db_path)
    assert [s.id for s in reopened.list_summaries()] == [s.id for s in repo.list_summaries()]
    assert reopened.count_ready() == repo.count_ready()
    rec_c_cached = repo.get_record("layer-c")
    rec_c_db = reopened.get_record("layer-c")
    assert rec_c_cached == rec_c_db

    # Concurrent multithreaded reads/writes remain consistent
    errors: list[Exception] = []

    def _writer(idx: int) -> None:
        try:
            lid = f"conc-{idx}"
            d = base_det.model_copy(
                update={
                    "id": lid,
                    "relative_path": f"{lid}.tif",
                    "created_at": t0 + timedelta(seconds=20 + idx),
                    "status": "queued",
                }
            )
            repo.upsert(d, synthetic_float32_dem, mtime_ns=idx)
            repo.update_status(lid, status="ready", progress=100)
            _ = repo.get_record(lid)
            _ = repo.list_summaries()
        except Exception as exc:
            errors.append(exc)

    threads = [threading.Thread(target=_writer, args=(i,)) for i in range(12)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert not errors
    assert repo.count_ready() == 14


def test_fast_query_point_multi_crs_nodata_shifted_alpha_and_bounds(
    tmp_path: Path,
    synthetic_rgba_ortho: Path,
    synthetic_float32_dem: Path,
) -> None:
    """Fast query_point handles UTM, EPSG:4326, shifted_alpha, nodata, expression, and OOB."""
    tiler = TileService(cache_size=32)
    try:
        # 1. UTM RGBA ortho
        ortho_det = inspect_geotiff_header(
            path=synthetic_rgba_ortho,
            layer_id="pt-utm",
            display_name="ortho.tif",
            relative_path="ortho.tif",
            source="preloaded",
            max_pixels=10_000_000,
        )
        ortho_rec = StoredLayerRecord(
            detail=ortho_det,
            source_path=synthetic_rgba_ortho,
            cog_path=None,
            file_size_bytes=synthetic_rgba_ortho.stat().st_size,
            mtime_ns=0,
        )
        assert ortho_det.bounds_wgs84 is not None
        lon = 0.5 * (ortho_det.bounds_wgs84[0] + ortho_det.bounds_wgs84[2])
        lat = 0.5 * (ortho_det.bounds_wgs84[1] + ortho_det.bounds_wgs84[3])
        pt = tiler.query_point(ortho_rec, lon, lat, expression="(b1-b3)/(b1+b3)")
        assert pt.band_values == {"b1": 180.0, "b2": 120.0, "b3": 75.0}
        assert pt.expression_value == pytest.approx((180.0 - 75.0) / 255.0, abs=1e-4)

        with pytest.raises(LookupError):
            tiler.query_point(ortho_rec, 0.0, 0.0)

        # 2. DEM with nodata cell (-32767.0 at top-left 4x4)
        dem_det = inspect_geotiff_header(
            path=synthetic_float32_dem,
            layer_id="pt-dem",
            display_name="dem.tif",
            relative_path="dem.tif",
            source="preloaded",
            max_pixels=10_000_000,
        )
        dem_rec = StoredLayerRecord(
            detail=dem_det,
            source_path=synthetic_float32_dem,
            cog_path=None,
            file_size_bytes=synthetic_float32_dem.stat().st_size,
            mtime_ns=0,
        )
        pt_nd = tiler.query_point(dem_rec, 30.25015, 60.04985)
        assert pt_nd.band_values["b1"] is None

        # 3. Shifted alpha (valid vs transparent hole inside bounds_wgs84)
        ms_path = tmp_path / "ms_pt.tif"
        rng = np.random.default_rng(3)
        ms = np.full((6, 32, 32), 65535, dtype=np.uint16)
        ms[5] = 0
        ms[0:5, 8:28, 8:28] = rng.integers(3000, 5000, size=(5, 20, 20), dtype=np.uint16)
        ms[5, 8:28, 8:28] = 65535
        ms[0:5, 16:20, 16:20] = 65535
        ms[5, 16:20, 16:20] = 0
        with rasterio.open(
            ms_path,
            "w",
            driver="GTiff",
            width=32,
            height=32,
            count=6,
            dtype="uint16",
            crs="EPSG:4326",
            transform=from_origin(30.0, 60.0, 0.001, 0.001),
            alpha="yes",
        ) as dst:
            dst.write(ms)
        ms_det = inspect_geotiff_header(
            path=ms_path,
            layer_id="pt-ms",
            display_name="ms_pt.tif",
            relative_path="ms_pt.tif",
            source="preloaded",
            max_pixels=10_000_000,
        )
        assert ms_det.alpha_band == 6
        ms_rec = StoredLayerRecord(
            detail=ms_det,
            source_path=ms_path,
            cog_path=None,
            file_size_bytes=ms_path.stat().st_size,
            mtime_ns=0,
        )
        pt_valid = tiler.query_point(ms_rec, 30.012, 59.988)
        assert pt_valid.band_values["b1"] is not None
        assert 3000.0 <= pt_valid.band_values["b1"] <= 5000.0
        pt_alpha0 = tiler.query_point(ms_rec, 30.018, 59.982)
        assert pt_alpha0.band_values["b1"] is None
    finally:
        tiler.close()


async def test_api_fast_cache_hit_tiles_and_preview(
    api_client: AsyncClient,
    synthetic_rgba_ortho: Path,
) -> None:
    """Warm tile and preview requests hit RAM cache directly with RGBA PNG and Cache-Control."""
    with synthetic_rgba_ortho.open("rb") as fh:
        up = await api_client.post(
            "/api/layers/upload",
            files=[("files", ("fast_cache.tif", fh, "image/tiff"))],
        )
    assert up.status_code == 202
    layer = up.json()["layers"][0]
    lid = layer["id"]
    tile = _tms().tile(
        0.5 * (layer["bounds_wgs84"][0] + layer["bounds_wgs84"][2]),
        0.5 * (layer["bounds_wgs84"][1] + layer["bounds_wgs84"][3]),
        16,
    )

    t1 = await api_client.get(f"/tiles/{lid}/{tile.z}/{tile.x}/{tile.y}.png")
    t2 = await api_client.get(f"/tiles/{lid}/{tile.z}/{tile.x}/{tile.y}.png")
    assert t1.status_code == 200 and t2.status_code == 200
    assert t1.content == t2.content
    assert _decode_png_rgba(t2.content).shape == (256, 256, 4)

    p1 = await api_client.get(f"/api/layers/{lid}/preview.png?max_size=128")
    p2 = await api_client.get(f"/api/layers/{lid}/preview.png?max_size=128")
    assert p1.status_code == 200 and p2.status_code == 200
    assert p1.content == p2.content
    assert np.any(_decode_png_rgba(p2.content)[..., 3] > 0)


def test_fast_png_encoder_roundtrip_and_transparent_tile() -> None:
    """Custom vectorized PNG encoder decodes pixel-identically via Pillow across edge cases."""
    rng = np.random.default_rng(42)
    cases = [
        np.zeros((256, 256, 4), dtype=np.uint8),
        rng.integers(0, 256, size=(256, 256, 4), dtype=np.uint8),
        rng.integers(0, 256, size=(1, 17, 4), dtype=np.uint8),
        np.full((32, 32, 4), 127, dtype=np.uint8),
    ]
    for arr in cases:
        for level in (0, 1, 6):
            png = _encode_rgba_png(arr, compress_level=level)
            decoded = _decode_png_rgba(png)
            assert np.array_equal(decoded, arr)

    empty_tile = _decode_png_rgba(transparent_tile_png())
    assert empty_tile.shape == (TILE_SIZE, TILE_SIZE, 4)
    assert int(empty_tile.max()) == 0


def test_empty_inbounds_tile_is_cached_and_skips_second_read(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """In-bounds tiles whose pixels are all nodata store transparent PNG in TileService._cache."""
    nodata_path = tmp_path / "half_nodata.tif"
    arr = np.full((64, 64), -9999.0, dtype=np.float32)
    # Valid corners at top-right and bottom-left so tight bounds_wgs84 spans the full 64x64 raster,
    # leaving the top-left quadrant inside bounds_wgs84 yet 100% nodata.
    arr[:16, 48:] = 150.0
    arr[48:, :16] = 160.0
    with rasterio.open(
        nodata_path,
        "w",
        driver="GTiff",
        width=64,
        height=64,
        count=1,
        dtype="float32",
        crs="EPSG:4326",
        transform=from_origin(30.0, 60.0, 0.001, 0.001),
        nodata=-9999.0,
    ) as dst:
        dst.write(arr, 1)

    det = inspect_geotiff_header(
        path=nodata_path,
        layer_id="half-nd",
        display_name="half_nodata.tif",
        relative_path="half_nodata.tif",
        source="preloaded",
        max_pixels=10_000_000,
    )
    rec = StoredLayerRecord(
        detail=det,
        source_path=nodata_path,
        cog_path=None,
        file_size_bytes=nodata_path.stat().st_size,
        mtime_ns=0,
    )
    # Top-left quadrant of raster is inside bounds_wgs84 but 100% nodata at zoom 16
    tile = _tms().tile(30.004, 59.996, 16)
    tiler = TileService(cache_size=32)
    try:
        read_calls = 0
        orig_read = tiler._read_tile_raw

        def _counting_read(**kwargs: Any) -> tuple[np.ndarray, np.ndarray]:
            nonlocal read_calls
            read_calls += 1
            return orig_read(**kwargs)

        monkeypatch.setattr(tiler, "_read_tile_raw", _counting_read)

        p1 = tiler.render_tile(record=rec, z=tile.z, x=tile.x, y=tile.y)
        assert p1 == transparent_tile_png()
        assert read_calls == 1

        cached = tiler.get_cached_tile(record=rec, z=tile.z, x=tile.x, y=tile.y)
        assert cached == transparent_tile_png()
        p2 = tiler.render_tile(record=rec, z=tile.z, x=tile.x, y=tile.y)
        assert p2 == p1
        assert read_calls == 1
    finally:
        tiler.close()


def test_hillshade_2d_lut_matches_float_lighting_and_expression_dtypes() -> None:
    """2D hillshade LUT matches float32 lighting within 1 LSB; expression f32/f64 works."""
    rng = np.random.default_rng(7)
    elev = rng.uniform(100.0, 500.0, size=(36, 36)).astype(np.float32)
    valid = np.ones((36, 36), dtype=bool)
    valid[0:4, 0:4] = False
    band_i = elev[2:34, 2:34]
    valid_i = valid[2:34, 2:34]
    shade = _compute_horn_hillshade_grid(
        elev_buf=elev,
        valid_buf=valid,
        buf=2,
        out_h=32,
        out_w=32,
        dx_m=5.0,
        dy_m=5.0,
        azimuth=315.0,
        altitude=45.0,
        z_factor=1.0,
    )

    tiler = TileService(cache_size=0)
    try:
        rgba_lut = tiler._render_hillshade_rgba(band_i, valid_i, shade, (100.0, 500.0), "terrain")
    finally:
        tiler.close()

    safe = np.where(valid_i, band_i, 100.0)
    u8 = _rescale_channel_to_u8(safe, 100.0, 500.0)
    rgba_ref = get_colormap_lut("terrain")[u8].copy()
    rgba_ref[~valid_i, 3] = 0
    rgba_ref = _apply_hillshade_lighting(rgba_ref, shade, valid_i)

    assert np.array_equal(rgba_lut[..., 3], rgba_ref[..., 3])
    assert int(np.abs(rgba_lut[..., :3].astype(int) - rgba_ref[..., :3].astype(int)).max()) <= 1

    # Expression float32 fast path vs float64 fallback & div-by-zero safety
    b1_u16 = np.array([[100, 200], [0, 5000]], dtype=np.uint16)
    b2_u16 = np.array([[50, 200], [0, 3000]], dtype=np.uint16)
    ndvi_u16 = evaluate_expression("(b1-b2)/(b1+b2)", {1: b1_u16, 2: b2_u16})
    assert ndvi_u16.dtype == np.float32
    assert ndvi_u16[0, 0] == pytest.approx(50.0 / 150.0, abs=1e-5)
    assert np.isnan(ndvi_u16[1, 0])

    b1_i32 = np.array([[1_000_000_001, 2_000_000_000]], dtype=np.int32)
    b2_i32 = np.array([[1_000_000_000, 1_000_000_000]], dtype=np.int32)
    diff_i32 = evaluate_expression("b1-b2", {1: b1_i32, 2: b2_i32})
    assert float(diff_i32[0, 0]) == pytest.approx(1.0, abs=1e-3)


def test_single_flight_coalesces_concurrent_requests_for_same_tile(
    synthetic_rgba_ortho: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """8 simultaneous threads requesting the same uncached tile trigger _read_tile_raw once."""
    det = inspect_geotiff_header(
        path=synthetic_rgba_ortho,
        layer_id="sf-ortho",
        display_name="ortho.tif",
        relative_path="ortho.tif",
        source="preloaded",
        max_pixels=10_000_000,
    )
    rec = StoredLayerRecord(
        detail=det,
        source_path=synthetic_rgba_ortho,
        cog_path=None,
        file_size_bytes=synthetic_rgba_ortho.stat().st_size,
        mtime_ns=0,
    )
    assert det.bounds_wgs84 is not None
    tile = _tms().tile(
        0.5 * (det.bounds_wgs84[0] + det.bounds_wgs84[2]),
        0.5 * (det.bounds_wgs84[1] + det.bounds_wgs84[3]),
        17,
    )

    tiler = TileService(cache_size=64)
    try:
        read_calls = 0
        count_lock = threading.Lock()
        orig_read = tiler._read_tile_raw

        def _slow_read(**kwargs: Any) -> tuple[np.ndarray, np.ndarray]:
            nonlocal read_calls
            with count_lock:
                read_calls += 1
            time.sleep(0.03)
            return orig_read(**kwargs)

        monkeypatch.setattr(tiler, "_read_tile_raw", _slow_read)
        barrier = threading.Barrier(8)

        def _worker() -> bytes:
            barrier.wait(timeout=5.0)
            return tiler.render_tile(record=rec, z=tile.z, x=tile.x, y=tile.y)

        with ThreadPoolExecutor(max_workers=8) as pool:
            results = [f.result() for f in [pool.submit(_worker) for _ in range(8)]]

        assert read_calls == 1
        assert all(r == results[0] for r in results)
    finally:
        tiler.close()


def test_parallel_scan_input_directory_discovers_multiple_layers_idempotently(
    tmp_path: Path,
    synthetic_rgba_ortho: Path,
    synthetic_float32_dem: Path,
    synthetic_thermal_alpha: Path,
) -> None:
    """Parallel directory scan indexes all valid GeoTIFFs in deterministic order."""
    input_dir = tmp_path / "input"
    storage_dir = tmp_path / "storage"
    input_dir.mkdir()
    shutil.copy2(synthetic_rgba_ortho, input_dir / "a_ortho.tif")
    shutil.copy2(synthetic_float32_dem, input_dir / "b_dem.tif")
    shutil.copy2(synthetic_thermal_alpha, input_dir / "c_therm.tif")

    settings = Settings(input_dir=input_dir, storage_dir=storage_dir, worker_concurrency=1)
    repo = LayerRepository(settings.db_path)
    pipeline = CogPipeline(settings=settings, repo=repo)
    try:
        res1 = scan_input_directory(settings, repo, pipeline)
        assert res1.discovered == 3
        assert res1.already_indexed == 0
        pipeline.wait_all(timeout=15.0)

        res2 = scan_input_directory(settings, repo, pipeline)
        assert res2.discovered == 0
        assert res2.already_indexed == 3
        assert len(repo.list_summaries()) == 3
    finally:
        pipeline.shutdown(wait=True)


def test_try_read_tile_fast_partial_alpha_nodata_edge_and_cubic_do_not_fallback(
    tmp_path: Path,
    synthetic_rgba_ortho: Path,
) -> None:
    """_try_read_tile_fast handles partial alpha, partial nodata, edges, and cubic in RAM."""
    tms = _tms()
    tiler = TileService(cache_size=64)
    try:
        # 1. Partial-alpha + edge tile on UTM uint8 RGBA ortho (nearest, bilinear, cubic)
        ortho_det = inspect_geotiff_header(
            path=synthetic_rgba_ortho,
            layer_id="fast-ortho",
            display_name="ortho.tif",
            relative_path="ortho.tif",
            source="preloaded",
            max_pixels=10_000_000,
        )
        assert ortho_det.bounds_wgs84 is not None
        tl_tile = tms.tile(ortho_det.bounds_wgs84[0], ortho_det.bounds_wgs84[3], 17)
        with tiler._dataset_lease():
            gen, epoch = tiler._current_generation_and_epoch(ortho_det.id)
            meta = tiler._load_dataset_meta(ortho_det.id, synthetic_rgba_ortho, gen, epoch)
            xy = tms.xy_bounds(tl_tile)
            tile_res = (xy.right - xy.left) / float(TILE_SIZE)
            ovr_idx = _select_overview_level(meta.overviews, tile_res / meta.native_res_3857)
            ds = tiler._get_dataset(ortho_det.id, synthetic_rgba_ortho, ovr_idx, gen, epoch)
            for method in ("nearest", "bilinear", "cubic"):
                fast_res = tiler._try_read_tile_fast(
                    ds=ds,
                    meta=meta,
                    detail=ortho_det,
                    base_bands=[1, 2, 3],
                    shifted_alpha=False,
                    eff_ds_nodata=None,
                    eff_resampling=method,  # type: ignore[arg-type]
                    bx0=xy.left,
                    by0=xy.bottom,
                    bx1=xy.right,
                    by1=xy.top,
                    out_dim=TILE_SIZE,
                )
                assert fast_res is not None
                fast_data, fast_valid = fast_res
                assert fast_valid.any()
                if method in ("nearest", "bilinear"):
                    ref_data, ref_valid = _reference_rio_tiler_tile(
                        synthetic_rgba_ortho,
                        tl_tile.z,
                        tl_tile.x,
                        tl_tile.y,
                        indexes=[1, 2, 3],
                        resampling=method,
                    )
                    assert int(np.sum(fast_valid != ref_valid)) == 0
                    assert np.array_equal(fast_data[:, fast_valid], ref_data[:, ref_valid])

        # 2. Partial-nodata uint16 UTM raster (nearest, bilinear, cubic)
        u16_path = tmp_path / "partial_nodata_u16.tif"
        u16_arr = np.full((128, 128), 2500, dtype=np.uint16)
        u16_arr[:40, :40] = 65535
        with rasterio.open(
            u16_path,
            "w",
            driver="GTiff",
            width=128,
            height=128,
            count=1,
            dtype="uint16",
            crs="EPSG:32636",
            transform=from_origin(500000.0, 6600000.0, 1.0, 1.0),
            nodata=65535,
        ) as dst:
            dst.write(u16_arr, 1)

        u16_det = inspect_geotiff_header(
            path=u16_path,
            layer_id="fast-u16",
            display_name="partial_nodata_u16.tif",
            relative_path="partial_nodata_u16.tif",
            source="preloaded",
            max_pixels=10_000_000,
        )
        assert u16_det.bounds_wgs84 is not None
        ut = tms.tile(
            0.5 * (u16_det.bounds_wgs84[0] + u16_det.bounds_wgs84[2]),
            0.5 * (u16_det.bounds_wgs84[1] + u16_det.bounds_wgs84[3]),
            17,
        )
        with tiler._dataset_lease():
            gen, epoch = tiler._current_generation_and_epoch(u16_det.id)
            meta_u16 = tiler._load_dataset_meta(u16_det.id, u16_path, gen, epoch)
            xy_u16 = tms.xy_bounds(ut)
            ds_u16 = tiler._get_dataset(u16_det.id, u16_path, -1, gen, epoch)
            for method in ("nearest", "bilinear", "cubic"):
                fast_u16 = tiler._try_read_tile_fast(
                    ds=ds_u16,
                    meta=meta_u16,
                    detail=u16_det,
                    base_bands=[1],
                    shifted_alpha=False,
                    eff_ds_nodata=65535.0,
                    eff_resampling=method,  # type: ignore[arg-type]
                    bx0=xy_u16.left,
                    by0=xy_u16.bottom,
                    bx1=xy_u16.right,
                    by1=xy_u16.top,
                    out_dim=TILE_SIZE,
                )
                assert fast_u16 is not None
                f_data, f_valid = fast_u16
                assert f_valid.any()
                assert not f_valid.all()
                ref_u16_d, ref_u16_v = _reference_rio_tiler_tile(
                    u16_path,
                    ut.z,
                    ut.x,
                    ut.y,
                    indexes=[1],
                    resampling=method,
                    nodata=65535.0,
                )
                assert int(np.sum(f_valid != ref_u16_v)) <= 2
                both = f_valid & ref_u16_v
                assert np.allclose(f_data[:, both], ref_u16_d[:, both], atol=2)

        # 3. Partial-nodata float32 raster (NaN nodata, must not return None or NaN*0)
        f32_path = tmp_path / "partial_nan_f32.tif"
        f32_arr = np.linspace(50.0, 150.0, 64 * 64, dtype=np.float32).reshape(64, 64)
        f32_arr[:20, :20] = np.nan
        with rasterio.open(
            f32_path,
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
            dst.write(f32_arr, 1)
        f32_det = inspect_geotiff_header(
            path=f32_path,
            layer_id="fast-f32",
            display_name="partial_nan_f32.tif",
            relative_path="partial_nan_f32.tif",
            source="preloaded",
            max_pixels=10_000_000,
        )
        ft = tms.tile(30.253, 60.047, 15)
        with tiler._dataset_lease():
            gen, epoch = tiler._current_generation_and_epoch(f32_det.id)
            meta_f32 = tiler._load_dataset_meta(f32_det.id, f32_path, gen, epoch)
            xy_f32 = tms.xy_bounds(ft)
            ds_f32 = tiler._get_dataset(f32_det.id, f32_path, -1, gen, epoch)
            fast_f32 = tiler._try_read_tile_fast(
                ds=ds_f32,
                meta=meta_f32,
                detail=f32_det,
                base_bands=[1],
                shifted_alpha=False,
                eff_ds_nodata=float("nan"),
                eff_resampling="bilinear",
                bx0=xy_f32.left,
                by0=xy_f32.bottom,
                bx1=xy_f32.right,
                by1=xy_f32.top,
                out_dim=TILE_SIZE,
            )
            assert fast_f32 is not None
            ff_data, ff_valid = fast_f32
            assert ff_valid.any()
            assert not ff_valid.all()
            assert np.all(np.isfinite(ff_data[:, ff_valid]))
    finally:
        tiler.close()


async def test_http_etag_304_and_cache_control_headers(
    api_client: AsyncClient,
    tmp_path: Path,
) -> None:
    """Ready PNG tiles, terrain .f32 tiles, previews return ETag + 304; /api/presets caches 1d."""
    presets_resp = await api_client.get("/api/presets")
    assert presets_resp.status_code == 200
    assert presets_resp.headers["cache-control"] == "public, max-age=86400"

    # Zero-copy COG DEM so status is immediately ready on upload
    dem_path = tmp_path / "ready_dem_cog.tif"
    dem_grid = np.linspace(100.0, 300.0, 256 * 256, dtype=np.float32).reshape(256, 256)
    with rasterio.open(
        dem_path,
        "w",
        driver="GTiff",
        width=256,
        height=256,
        count=1,
        dtype="float32",
        crs="EPSG:4326",
        transform=from_origin(30.25, 60.05, 0.0001, 0.0001),
        tiled=True,
        blockxsize=256,
        blockysize=256,
        nodata=-9999.0,
    ) as dst:
        dst.write(dem_grid, 1)
        dst.build_overviews([2], Resampling.average)

    with dem_path.open("rb") as fh:
        up = await api_client.post(
            "/api/layers/upload",
            files=[("files", ("ready_dem_cog.tif", fh, "image/tiff"))],
        )
    assert up.status_code == 202
    layer = up.json()["layers"][0]
    lid = layer["id"]
    for _ in range(40):
        detail_resp = await api_client.get(f"/api/layers/{lid}")
        if detail_resp.json()["status"] == "ready":
            break
        await asyncio.sleep(0.05)
    assert detail_resp.json()["status"] == "ready"

    expected_cc = "public, max-age=3600, stale-while-revalidate=86400"
    lon_mid = 0.5 * (layer["bounds_wgs84"][0] + layer["bounds_wgs84"][2])
    lat_mid = 0.5 * (layer["bounds_wgs84"][1] + layer["bounds_wgs84"][3])
    tile = _tms().tile(lon_mid, lat_mid, 14)

    # 1. PNG tile ETag + 304
    t_url = f"/tiles/{lid}/{tile.z}/{tile.x}/{tile.y}.png"
    r1 = await api_client.get(t_url)
    assert r1.status_code == 200
    assert r1.headers["cache-control"] == expected_cc
    etag = r1.headers["etag"]
    assert etag

    r_304 = await api_client.get(t_url, headers={"If-None-Match": etag})
    assert r_304.status_code == 304
    assert r_304.content == b""
    assert r_304.headers["etag"] == etag
    assert r_304.headers["cache-control"] == expected_cc

    r_weak_304 = await api_client.get(t_url, headers={"If-None-Match": f'"other", W/{etag}'})
    assert r_weak_304.status_code == 304

    r_miss = await api_client.get(t_url, headers={"If-None-Match": '"stale-etag"'})
    assert r_miss.status_code == 200

    # 2. Terrain .f32 tile ETag + 304
    x_tiles = 2 << 14
    y_tiles = 1 << 14
    tx = max(0, min(x_tiles - 1, int(math.floor((lon_mid + 180.0) / 360.0 * x_tiles))))
    ty = max(0, min(y_tiles - 1, int(math.floor((90.0 - lat_mid) / 180.0 * y_tiles))))
    ter_url = f"/tiles/{lid}/terrain/14/{tx}/{ty}.f32?size=33"
    tr1 = await api_client.get(ter_url)
    assert tr1.status_code == 200
    assert tr1.headers["cache-control"] == expected_cc
    ter_etag = tr1.headers["etag"]
    assert ter_etag

    tr_304 = await api_client.get(ter_url, headers={"If-None-Match": ter_etag})
    assert tr_304.status_code == 304
    assert tr_304.content == b""
    assert tr_304.headers["etag"] == ter_etag
    assert tr_304.headers["cache-control"] == expected_cc
    assert tr_304.headers["x-terrain-size"] == "33"

    # 3. Preview ETag + 304
    prev_url = f"/api/layers/{lid}/preview.png?max_size=128"
    pr1 = await api_client.get(prev_url)
    assert pr1.status_code == 200
    assert pr1.headers["cache-control"] == expected_cc
    prev_etag = pr1.headers["etag"]
    assert prev_etag

    pr_304 = await api_client.get(prev_url, headers={"If-None-Match": prev_etag})
    assert pr_304.status_code == 304
    assert pr_304.content == b""
    assert pr_304.headers["etag"] == prev_etag
    assert pr_304.headers["cache-control"] == expected_cc


def test_byte_bounded_tile_caches_eviction_oversized_guard_and_executor_shutdown(
    synthetic_float32_dem: Path,
) -> None:
    """Byte-bounded LRUCache evicts by byte size, skips oversized items, and close() stops pool."""
    det = inspect_geotiff_header(
        path=synthetic_float32_dem,
        layer_id="byte-dem",
        display_name="dem_float32.tif",
        relative_path="dem_float32.tif",
        source="preloaded",
        max_pixels=10_000_000,
    )
    assert det.bounds_wgs84 is not None
    rec = StoredLayerRecord(
        detail=det,
        source_path=synthetic_float32_dem,
        cog_path=None,
        file_size_bytes=synthetic_float32_dem.stat().st_size,
        mtime_ns=synthetic_float32_dem.stat().st_mtime_ns,
    )

    # Tiny byte limits (< actual rendered tile / raw / terrain sizes) must not raise ValueError
    tiler = TileService(
        cache_size=64,
        max_workers=2,
        max_open_datasets=8,
        tile_cache_max_bytes=512,
        raw_cache_max_bytes=1024,
        terrain_cache_max_bytes=512,
    )
    try:
        assert tiler.executor._max_workers == 2
        assert tiler._max_open_datasets == 8

        # Byte-based eviction on _cache
        tiler._cache_put(tiler._cache, ("k1",), b"a" * 240)
        tiler._cache_put(tiler._cache, ("k2",), b"b" * 240)
        assert ("k1",) in tiler._cache and ("k2",) in tiler._cache
        tiler._cache_put(tiler._cache, ("k3",), b"c" * 240)
        assert ("k1",) not in tiler._cache
        assert ("k2",) in tiler._cache and ("k3",) in tiler._cache

        # Oversized guard must silently skip without raising or evicting existing items
        tiler._cache_put(tiler._cache, ("huge",), b"x" * 1024)
        assert ("huge",) not in tiler._cache
        assert ("k2",) in tiler._cache and ("k3",) in tiler._cache

        # Rendering PNG & terrain larger than 512 bytes succeeds cleanly
        lon_mid = 0.5 * (det.bounds_wgs84[0] + det.bounds_wgs84[2])
        lat_mid = 0.5 * (det.bounds_wgs84[1] + det.bounds_wgs84[3])
        tile = _tms().tile(lon_mid, lat_mid, 15)
        png = tiler.render_tile(record=rec, z=tile.z, x=tile.x, y=tile.y)
        assert len(png) > 512
        assert len(tiler._cache) == 2

        x_tiles = 2 << 14
        y_tiles = 1 << 14
        tx = max(0, min(x_tiles - 1, int(math.floor((lon_mid + 180.0) / 360.0 * x_tiles))))
        ty = max(0, min(y_tiles - 1, int(math.floor((90.0 - lat_mid) / 180.0 * y_tiles))))
        ter_bytes, has_data = tiler.render_terrain_tile(record=rec, z=14, x=tx, y=ty, size=33)
        assert has_data is True
        assert len(ter_bytes) == 33 * 33 * 4
        assert len(tiler._terrain_cache) == 0
    finally:
        tiler.close()

    with pytest.raises(RuntimeError):
        tiler.executor.submit(lambda: None)


async def test_webp_content_negotiation_and_categorical_fallback(
    api_client: AsyncClient,
    tmp_path: Path,
) -> None:
    """Negotiate WebP for non-categorical tiles via Accept header; keep categorical as PNG."""
    # 1. Non-categorical RGB ortho COG (256x256 with gradient so WebP < PNG)
    rgb_path = tmp_path / "ortho_rgb_cog.tif"
    yy, xx = np.mgrid[0:256, 0:256]
    rgb = np.stack(
        [
            ((xx * 3 + yy) % 256).astype(np.uint8),
            ((xx + yy * 5) % 256).astype(np.uint8),
            (((xx ^ yy) * 2) % 256).astype(np.uint8),
        ],
        axis=0,
    )
    with rasterio.open(
        rgb_path,
        "w",
        driver="GTiff",
        width=256,
        height=256,
        count=3,
        dtype="uint8",
        crs="EPSG:4326",
        transform=from_origin(30.25, 60.05, 0.0001, 0.0001),
        tiled=True,
        blockxsize=256,
        blockysize=256,
    ) as dst:
        dst.write(rgb)
        dst.build_overviews([2], Resampling.average)

    with rgb_path.open("rb") as fh:
        up = await api_client.post(
            "/api/layers/upload",
            files=[("files", ("ortho_rgb_cog.tif", fh, "image/tiff"))],
        )
    assert up.status_code == 202
    rgb_layer = up.json()["layers"][0]
    rgb_id = rgb_layer["id"]
    for _ in range(40):
        detail_resp = await api_client.get(f"/api/layers/{rgb_id}")
        if detail_resp.json()["status"] == "ready":
            break
        await asyncio.sleep(0.05)
    assert detail_resp.json()["status"] == "ready"
    assert detail_resp.json()["raster_kind"] != "categorical"

    lon_mid = 0.5 * (rgb_layer["bounds_wgs84"][0] + rgb_layer["bounds_wgs84"][2])
    lat_mid = 0.5 * (rgb_layer["bounds_wgs84"][1] + rgb_layer["bounds_wgs84"][3])
    tile = _tms().tile(lon_mid, lat_mid, 14)
    tile_url = f"/tiles/{rgb_id}/{tile.z}/{tile.x}/{tile.y}.png"

    def _vary_tokens(resp_headers: Any) -> set[str]:
        return {v.strip() for v in resp_headers.get("vary", "").split(",") if v.strip()}

    # Without image/webp in Accept -> PNG with Vary: Accept
    png_resp = await api_client.get(tile_url, headers={"Accept": "image/png,*/*"})
    assert png_resp.status_code == 200
    assert png_resp.headers["content-type"] == "image/png"
    assert "Accept" in _vary_tokens(png_resp.headers)
    png_etag = png_resp.headers["etag"]
    png_rgba = _decode_png_rgba(png_resp.content)
    assert png_rgba.shape == (TILE_SIZE, TILE_SIZE, 4)

    # With Accept: image/webp,image/png,*/* -> WebP, smaller than PNG, distinct ETag, Vary: Accept
    webp_resp = await api_client.get(tile_url, headers={"Accept": "image/webp,image/png,*/*"})
    assert webp_resp.status_code == 200
    assert webp_resp.headers["content-type"] == "image/webp"
    assert "Accept" in _vary_tokens(webp_resp.headers)
    webp_etag = webp_resp.headers["etag"]
    assert webp_etag
    assert webp_etag != png_etag

    webp_img = Image.open(io.BytesIO(webp_resp.content))
    assert webp_img.format == "WEBP"
    assert webp_img.mode == "RGBA"
    assert webp_img.size == (TILE_SIZE, TILE_SIZE)
    assert len(webp_resp.content) < len(png_resp.content)

    # Cached WebP hit & 304 on matching If-None-Match (with Vary: Accept)
    webp_cached_resp = await api_client.get(
        tile_url, headers={"Accept": "image/webp,image/png,*/*"}
    )
    assert webp_cached_resp.status_code == 200
    assert webp_cached_resp.headers["content-type"] == "image/webp"
    assert "Accept" in _vary_tokens(webp_cached_resp.headers)

    webp_304 = await api_client.get(
        tile_url,
        headers={"Accept": "image/webp,image/png,*/*", "If-None-Match": webp_etag},
    )
    assert webp_304.status_code == 304
    assert webp_304.content == b""
    assert webp_304.headers["etag"] == webp_etag
    assert "Accept" in _vary_tokens(webp_304.headers)

    # Culled/out-of-bounds tile with Accept: image/webp returns transparent WebP
    oob_resp = await api_client.get(
        f"/tiles/{rgb_id}/14/0/0.png",
        headers={"Accept": "image/webp"},
    )
    assert oob_resp.status_code == 200
    assert oob_resp.headers["content-type"] == "image/webp"
    assert "Accept" in _vary_tokens(oob_resp.headers)
    assert oob_resp.content == transparent_tile_webp()
    oob_img = Image.open(io.BytesIO(oob_resp.content))
    assert oob_img.format == "WEBP"
    assert oob_img.size == (TILE_SIZE, TILE_SIZE)
    assert np.all(np.asarray(oob_img.convert("RGBA")) == 0)

    # 2. Categorical layer with Accept: image/webp still returns image/png
    cat_path = tmp_path / "landcover_cog.tif"
    cat_arr = np.full((256, 256), 2, dtype=np.uint8)
    cat_arr[:128, :] = 1
    with rasterio.open(
        cat_path,
        "w",
        driver="GTiff",
        width=256,
        height=256,
        count=1,
        dtype="uint8",
        crs="EPSG:4326",
        transform=from_origin(30.25, 60.05, 0.0001, 0.0001),
        tiled=True,
        blockxsize=256,
        blockysize=256,
    ) as dst:
        dst.write(cat_arr, 1)
        dst.write_colormap(1, {1: (45, 122, 71, 255), 2: (212, 184, 74, 255)})
        dst.build_overviews([2], Resampling.nearest)

    with cat_path.open("rb") as fh:
        cat_up = await api_client.post(
            "/api/layers/upload",
            files=[("files", ("landcover_cog.tif", fh, "image/tiff"))],
        )
    assert cat_up.status_code == 202
    cat_layer = cat_up.json()["layers"][0]
    cat_id = cat_layer["id"]
    assert cat_layer["raster_kind"] == "categorical"

    cat_resp = await api_client.get(
        f"/tiles/{cat_id}/{tile.z}/{tile.x}/{tile.y}.png",
        headers={"Accept": "image/webp,image/png,*/*"},
    )
    assert cat_resp.status_code == 200
    assert cat_resp.headers["content-type"] == "image/png"
    assert "Accept" in _vary_tokens(cat_resp.headers)
    cat_rgba = _decode_png_rgba(cat_resp.content)
    assert cat_rgba.shape == (TILE_SIZE, TILE_SIZE, 4)
