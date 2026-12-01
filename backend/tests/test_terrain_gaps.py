"""Terrain heightmaps never drop to 0 or nodata: holes filled, outside uses the DEM floor."""

from __future__ import annotations

from pathlib import Path

import numpy as np
import rasterio
from rasterio.transform import from_origin

from app.db import StoredLayerRecord
from app.services.inspector import inspect_geotiff_header
from app.services.tiler import TileService

NODATA = -32767.0


def _dem_with_hole(tmp_path: Path) -> Path:
    """128x128 float32 DEM at 50..80 m with a nodata hole in the middle."""
    path = tmp_path / "dem_hole.tif"
    y, x = np.mgrid[0:128, 0:128].astype(np.float32)
    grid = 50.0 + 30.0 * (x + y) / 254.0
    grid[48:80, 48:80] = NODATA
    with rasterio.open(
        path,
        "w",
        driver="GTiff",
        width=128,
        height=128,
        count=1,
        dtype="float32",
        crs="EPSG:4326",
        transform=from_origin(30.0, 60.0, 0.0001, 0.0001),
        nodata=NODATA,
    ) as dst:
        dst.write(grid, 1)
    return path


def _record(path: Path) -> StoredLayerRecord:
    detail = inspect_geotiff_header(
        path=path,
        layer_id="hole",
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


def _tile_for(lon: float, lat: float, z: int) -> tuple[int, int]:
    return int((lon + 180.0) / 360.0 * 2 ** (z + 1)), int((90.0 - lat) / 180.0 * 2**z)


def _heights(
    svc: TileService,
    rec: StoredLayerRecord,
    lon: float,
    lat: float,
    z: int,
    fill: float | None = None,
) -> tuple[np.ndarray, bool]:
    x, y = _tile_for(lon, lat, z)
    payload, has_data = svc.render_terrain_tile_prepared(
        svc.prepare_terrain_request(record=rec, z=z, x=x, y=y, size=65, fill=fill)
    )
    return np.frombuffer(payload, dtype="<f4"), has_data


def test_hole_inside_dem_takes_neighbouring_heights(tmp_path: Path) -> None:
    rec = _record(_dem_with_hole(tmp_path))
    svc = TileService(cache_size=0)
    # Centre of the hole, at a zoom where the tile is smaller than the hole plus its rim.
    h, has_data = _heights(svc, rec, 30.0064, 59.9936, 15)
    assert has_data
    assert np.isfinite(h).all()
    assert h.min() >= 49.0 and h.max() <= 81.0, (h.min(), h.max())
    assert not np.any(np.isclose(h, NODATA)) and not np.any(h == 0)


def test_edge_and_outside_use_the_dem_floor(tmp_path: Path) -> None:
    rec = _record(_dem_with_hole(tmp_path))
    floor = rec.detail.bands_stats[0].min
    svc = TileService(cache_size=0)
    # A tile on the west edge: part DEM, part outside.
    edge, _ = _heights(svc, rec, 30.0, 59.9936, 15)
    assert np.isfinite(edge).all() and edge.min() >= floor - 1e-3 and not np.any(edge == 0)
    # A tile far outside: a flat grid at the floor, no 0 and no nodata.
    far, has_data = _heights(svc, rec, 31.0, 59.0, 15)
    assert not has_data
    assert np.allclose(far, floor)


def test_explicit_fill_keeps_marking_gaps_for_the_global_blend(tmp_path: Path) -> None:
    rec = _record(_dem_with_hole(tmp_path))
    svc = TileService(cache_size=0)
    far, _ = _heights(svc, rec, 31.0, 59.0, 15, fill=-99999.0)
    assert np.all(far == -99999.0)
    hole, _ = _heights(svc, rec, 30.0064, 59.9936, 15, fill=-99999.0)
    assert np.any(hole == -99999.0) and hole.max() > 49.0


def test_edge_slopes_down_to_the_floor_without_a_wall(tmp_path: Path) -> None:
    rec = _record(_dem_with_hole(tmp_path))
    floor = rec.detail.bands_stats[0].min
    svc = TileService(cache_size=0)
    # A z17 tile across the west edge: 65 vertices about 2.5 m apart.
    edge, _ = _heights(svc, rec, 30.0, 59.9936, 17)
    grid = edge.reshape(65, 65)
    step = np.abs(np.diff(grid, axis=1)).max()
    assert step < 10.0, f"largest jump between neighbouring vertices {step:.1f} m"
    assert grid.min() >= floor - 1e-3
