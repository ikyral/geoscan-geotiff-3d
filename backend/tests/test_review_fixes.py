"""Regressions found by the independent re-check of the jury dataset report."""

from __future__ import annotations

from pathlib import Path

import morecantile
import numpy as np
import rasterio
from httpx import AsyncClient
from rasterio.enums import ColorInterp, Resampling
from rasterio.transform import from_origin

from app.db import StoredLayerRecord
from app.services.classifier import detect_nir_rededge
from app.services.inspector import inspect_geotiff_header
from app.services.tiler import TileService
from tests.test_datum_shift import MSK_WKT, _inspect, _write_custom_dem

TMS = morecantile.tms.get("WebMercatorQuad")


def _record(path: Path, towgs84: list[float] | None = None) -> StoredLayerRecord:
    return StoredLayerRecord(
        detail=_inspect(path, towgs84=towgs84),
        source_path=path,
        cog_path=None,
        file_size_bytes=path.stat().st_size,
        mtime_ns=1,
    )


def test_stale_render_after_datum_change_is_not_served_under_new_datum(tmp_path: Path) -> None:
    """A tile request that read the row before PUT /datum may finish after invalidation."""
    path = _write_custom_dem(tmp_path / "msk.tif", MSK_WKT)
    old = _record(path)  # Pulkovo defaults
    new = _record(path, towgs84=[0.0] * 7)  # ~127 m away
    assert old.detail.bounds_wgs84 is not None
    west, south, east, north = old.detail.bounds_wgs84
    tile = TMS.tile(0.5 * (west + east), 0.5 * (south + north), 19)

    tiler = TileService()
    tiler.invalidate_layer(old.detail.id)  # PUT /datum bumped the generation ...
    stale = tiler.render_tile(record=old, z=tile.z, x=tile.x, y=tile.y)  # ... old row finishes
    stale_heights = tiler.render_heightmap(old, tile.z, tile.x, tile.y)

    served = tiler.render_tile(record=new, z=tile.z, x=tile.x, y=tile.y)
    served_heights = tiler.render_heightmap(new, tile.z, tile.x, tile.y)
    fresh = TileService()
    assert served == fresh.render_tile(record=new, z=tile.z, x=tile.x, y=tile.y)
    assert served != stale
    assert served_heights == fresh.render_heightmap(new, tile.z, tile.x, tile.y)
    assert served_heights != stale_heights


def test_equal_nir_and_rededge_bands_give_no_verdict() -> None:
    """Duplicated bands must not be reported as a 100 % vote for one order."""
    rng = np.random.default_rng(1)
    n = 2000
    red = rng.uniform(5000, 15000, n)
    same = rng.uniform(15000, 25000, n)
    cube = np.stack([red, red, red, same, same])
    assert detect_nir_rededge(cube, 2, 3, 4) is None


async def test_datum_update_requires_towgs84_key(api_client: AsyncClient, tmp_path: Path) -> None:
    _write_custom_dem(tmp_path / "input" / "msk.tif", MSK_WKT)
    await api_client.post("/api/layers/rescan")
    layer_id = (await api_client.get("/api/layers")).json()[0]["id"]
    resp = await api_client.put(f"/api/layers/{layer_id}/datum", json={})
    assert resp.status_code == 422


def _write_sparse_cir(path: Path) -> Path:
    """2048² canvas, data only in a 256² corner with a pixel-level NDVI checkerboard.

    Averaged overviews blur the checkerboard to a constant NDVI of 0.25, like the jury CIR file
    whose NDVI spread shrinks with every overview level.
    """
    size, data = 2048, 256
    bands = np.full((4, size, size), 65535, dtype=np.uint16)
    bands[3] = 0
    checker = (np.indices((data, data)).sum(axis=0) % 2).astype(bool)
    bands[0, :data, :data] = np.where(checker, 30000, 20000)  # NIR
    bands[1, :data, :data] = np.where(checker, 10000, 20000)  # Red
    bands[2, :data, :data] = 15000
    bands[3, :data, :data] = 65535
    with rasterio.open(
        path,
        "w",
        driver="GTiff",
        width=size,
        height=size,
        count=4,
        dtype="uint16",
        crs="EPSG:4326",
        transform=from_origin(107.0786, 52.0751, 2.5e-6, 1.5e-6),
        tiled=True,
        blockxsize=256,
        blockysize=256,
        compress="deflate",
        photometric="RGB",
        alpha="YES",
    ) as dst:
        dst.write(bands)
        dst.colorinterp = [ColorInterp.red, ColorInterp.green, ColorInterp.blue, ColorInterp.alpha]
        dst.build_overviews([2, 4, 8], Resampling.average)
    return path


def test_sparse_raster_index_range_comes_from_the_tight_window(tmp_path: Path) -> None:
    path = _write_sparse_cir(tmp_path / "15 квартал ОРТО CIR.tif")
    detail = inspect_geotiff_header(
        path=path,
        layer_id="cir",
        display_name=path.name,
        relative_path=path.name,
        source="preloaded",
        max_pixels=10_000_000,
    )
    assert detail.alpha_band == 4
    ndvi = next(p for p in detail.spectral_presets if p.id == "ndvi")
    assert ndvi.expression == "(b1-b2)/(b1+b2)"
    assert ndvi.rescale is not None
    lo, hi = (float(v) for v in ndvi.rescale.split(","))
    # Full-resolution pixels hold NDVI 0.0 and 0.5. The coarse canvas sees only 0.25, finds no
    # spread and falls back to the generic -0.2..0.9 preset.
    assert -0.05 <= lo <= 0.05
    assert 0.45 <= hi <= 0.55
