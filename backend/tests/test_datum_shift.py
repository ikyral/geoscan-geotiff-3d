"""Datum shift (TOWGS84) handling for custom and regional CRS: resolver and inspector."""

from __future__ import annotations

import asyncio
from pathlib import Path

import numpy as np
import pytest
import rasterio
from httpx import AsyncClient
from pyproj import Geod
from rasterio.crs import CRS
from rasterio.transform import from_origin

from app.db import StoredLayerRecord
from app.schemas import DatumShift
from app.services.datum import (
    PULKOVO_1942_TOWGS84,
    reprojection_override_wkt,
    resolve_datum,
)
from app.services.inspector import inspect_geotiff_header
from app.services.tiler import TileService

# The jury's "msk_Natalkinskaya": Transverse Mercator on Krassovsky without TOWGS84.
MSK_WKT = (
    'PROJCS["msk_Natalkinskaya",GEOGCS["Krassovsky, 1942",DATUM["unnamed",'
    'SPHEROID["unnamed",6378245,298.3]],PRIMEM["Greenwich",0],'
    'UNIT["degree",0.0174532925199433]],PROJECTION["Transverse_Mercator"],'
    'PARAMETER["latitude_of_origin",0],PARAMETER["central_meridian",147],'
    'PARAMETER["scale_factor",1],PARAMETER["false_easting",-110009.6],'
    'PARAMETER["false_northing",-6599995.099999],UNIT["metre",1],'
    'AXIS["Easting",EAST],AXIS["Northing",NORTH]]'
)
# The same system with an explicit zero shift written into the file: placed without Pulkovo.
MSK_NULL_SHIFT_WKT = MSK_WKT.replace(
    'SPHEROID["unnamed",6378245,298.3]]',
    'SPHEROID["unnamed",6378245,298.3],TOWGS84[0,0,0,0,0,0,0]]',
)
# Same projection on an ellipsoid nobody can guess a datum for.
UNKNOWN_ELLIPSOID_WKT = MSK_WKT.replace("6378245,298.3", "6378000,297.5")
MGI_BOUND_WKT = (
    'PROJCS["MGI / Balkans zone 6",GEOGCS["MGI",DATUM["Militar-Geographische_Institut",'
    'SPHEROID["Bessel 1841",6377397.155,299.1528128],'
    "TOWGS84[577.326,90.129,463.919,5.137,1.474,5.297,2.4232]],"
    'PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433]],'
    'PROJECTION["Transverse_Mercator"],PARAMETER["latitude_of_origin",0],'
    'PARAMETER["central_meridian",18],PARAMETER["scale_factor",0.9999],'
    'PARAMETER["false_easting",6500000],PARAMETER["false_northing",0],UNIT["metre",1]]'
)
MSK_CENTER = (-67772.8, 237022.6)
BANJALUKA_CENTER = (6434416.0, 4960471.2)
_GEOD = Geod(ellps="WGS84")


def _write_custom_dem(path: Path, wkt: str, *, all_nodata: bool = False) -> Path:
    data = np.full((32, 256), -32767.0 if all_nodata else 812.5, dtype=np.float32)
    # GDAL drops a TOWGS84 it cannot tie to an EPSG datum unless asked to keep it.
    with (
        rasterio.Env(GTIFF_WRITE_TOWGS84="YES"),
        rasterio.open(
            path,
            "w",
            driver="GTiff",
            width=256,
            height=32,
            count=1,
            dtype="float32",
            crs=CRS.from_wkt(wkt),
            transform=from_origin(MSK_CENTER[0] - 2.56, MSK_CENTER[1] + 0.32, 0.02, 0.02),
            nodata=-32767.0,
        ) as dst,
    ):
        dst.write(data, 1)
    return path


def _inspect(path: Path):  # type: ignore[no-untyped-def]
    return inspect_geotiff_header(
        path=path,
        layer_id="msk",
        display_name=path.name,
        relative_path=path.name,
        source="preloaded",
        max_pixels=10_000_000,
    )


def _center(bounds: list[float]) -> tuple[float, float]:
    return 0.5 * (bounds[0] + bounds[2]), 0.5 * (bounds[1] + bounds[3])


def test_custom_krassovsky_crs_gets_pulkovo_defaults_and_warning() -> None:
    res = resolve_datum(MSK_WKT, is_custom_crs=True, center=MSK_CENTER)
    assert res.shift is not None
    assert res.shift.source == "default"
    assert res.shift.towgs84 == list(PULKOVO_1942_TOWGS84)
    assert res.shift.warning
    assert res.shift.shift_meters is not None and 100.0 < res.shift.shift_meters < 160.0
    assert "TOWGS84" in res.crs_wkt
    assert reprojection_override_wkt(res.shift, res.crs_wkt) == res.crs_wkt


def test_towgs84_stored_in_file_is_reported_not_overridden() -> None:
    res = resolve_datum(MGI_BOUND_WKT, is_custom_crs=False, center=BANJALUKA_CENTER)
    assert res.shift is not None
    assert res.shift.source == "file"
    assert res.shift.towgs84 is not None and res.shift.towgs84[0] == pytest.approx(577.326)
    # Without the 7 parameters the ortho would land ~84 m off the OSM basemap.
    assert res.shift.shift_meters is not None and 60.0 < res.shift.shift_meters < 110.0
    assert reprojection_override_wkt(res.shift, res.crs_wkt) is None


def test_wgs84_and_epsg_systems_need_no_shift() -> None:
    assert resolve_datum(CRS.from_epsg(32612).to_wkt(), is_custom_crs=False).shift is None
    assert resolve_datum(CRS.from_epsg(4326).to_wkt(), is_custom_crs=False).shift is None


def test_unknown_ellipsoid_without_towgs84_warns_and_applies_nothing() -> None:
    res = resolve_datum(UNKNOWN_ELLIPSOID_WKT, is_custom_crs=True, center=MSK_CENTER)
    assert res.shift is not None
    assert res.shift.source == "none"
    assert res.shift.towgs84 is None
    assert res.shift.warning
    assert reprojection_override_wkt(res.shift, res.crs_wkt) is None


def test_legacy_manual_shift_rows_stay_readable() -> None:
    """Rows saved by the removed datum editor keep their stored WKT for reprojection."""
    shift = DatumShift.model_validate(
        {"source": "user", "towgs84": [0.0] * 7, "label": "manual", "shift_meters": None}
    )
    assert reprojection_override_wkt(shift, MSK_NULL_SHIFT_WKT) == MSK_NULL_SHIFT_WKT


def test_inspector_moves_custom_crs_bounds_by_the_datum_shift(tmp_path: Path) -> None:
    shifted = _inspect(_write_custom_dem(tmp_path / "msk.tif", MSK_WKT))
    plain = _inspect(_write_custom_dem(tmp_path / "msk_null.tif", MSK_NULL_SHIFT_WKT))

    assert shifted.processing_flags.is_custom_crs is True
    assert shifted.datum_shift is not None and shifted.datum_shift.source == "default"
    assert plain.datum_shift is not None and plain.datum_shift.source == "file"
    assert plain.datum_shift.towgs84 == [0.0] * 7
    assert shifted.bounds_wgs84 is not None and plain.bounds_wgs84 is not None
    lon0, lat0 = _center(plain.bounds_wgs84)
    lon1, lat1 = _center(shifted.bounds_wgs84)
    _, _, dist = _GEOD.inv(lon0, lat0, lon1, lat1)
    assert 100.0 < dist < 160.0


def test_all_nodata_custom_dem_keeps_full_footprint(tmp_path: Path) -> None:
    path = _write_custom_dem(tmp_path / "empty.tif", MSK_WKT, all_nodata=True)
    detail = _inspect(path)
    assert detail.raster_kind == "dem_elevation"
    assert detail.bands_stats[0].valid_percent == 0.0
    assert detail.bounds_wgs84 is not None
    west, _, east, _ = detail.bounds_wgs84
    assert 147.7 < west < east < 147.9


async def _wait_ready(client: AsyncClient, layer_id: str) -> dict[str, object]:
    for _ in range(100):
        body = (await client.get(f"/api/layers/{layer_id}")).json()
        if body["status"] in ("ready", "error"):
            return dict(body)
        await asyncio.sleep(0.05)
    raise AssertionError("layer never became ready")


async def test_point_query_reads_value_at_default_pulkovo_position(
    api_client: AsyncClient, tmp_path: Path
) -> None:
    _write_custom_dem(tmp_path / "input" / "msk.tif", MSK_WKT)
    await api_client.post("/api/layers/rescan")
    layer_id = (await api_client.get("/api/layers")).json()[0]["id"]
    detail = await _wait_ready(api_client, layer_id)
    assert detail["status"] == "ready"
    assert detail["datum_shift"]["source"] == "default"  # type: ignore[index]

    lon, lat = _center(detail["bounds_wgs84"])  # type: ignore[arg-type]
    point = await api_client.get(f"/api/layers/{layer_id}/point", params={"lon": lon, "lat": lat})
    assert point.status_code == 200
    assert point.json()["band_values"]["b1"] == pytest.approx(812.5)


def test_terrain_tile_follows_the_default_pulkovo_shift(tmp_path: Path) -> None:
    """3D terrain must sit where the imagery sits: at the datum-shifted position."""
    path = _write_custom_dem(tmp_path / "msk.tif", MSK_WKT)
    detail = _inspect(path)
    assert detail.datum_shift is not None and detail.datum_shift.source == "default"
    record = StoredLayerRecord(
        detail=detail,
        source_path=path,
        cog_path=None,
        file_size_bytes=path.stat().st_size,
        mtime_ns=1,
    )
    lon, lat = _center(detail.bounds_wgs84)  # type: ignore[arg-type]
    z = 22  # the fixture is ~0.7 m tall: vertices must be denser than that
    x = int((lon + 180.0) / (360.0 / (2 << z)))
    y = int((90.0 - lat) / (180.0 / (1 << z)))

    payload, has_data = TileService().render_terrain_tile(record=record, z=z, x=x, y=y)

    assert has_data
    heights = np.frombuffer(payload, dtype="<f4")
    assert float(heights.max()) == pytest.approx(812.5)


def test_shift_meters_counts_from_no_shift_when_proj_knows_the_datum() -> None:
    """A custom CRS naming 'Pulkovo 1942' made PROJ shift the reference point too: 0 m was shown."""
    from app.services.datum import resolve_datum as _resolve

    wkt = (
        'PROJCS["MSK test",GEOGCS["Pulkovo 1942",DATUM["Pulkovo_1942",'
        'SPHEROID["Krassowsky 1940",6378245,298.3]],PRIMEM["Greenwich",0],'
        'UNIT["degree",0.0174532925199433]],PROJECTION["Transverse_Mercator"],'
        'PARAMETER["latitude_of_origin",0],PARAMETER["central_meridian",30.5],'
        'PARAMETER["scale_factor",1],PARAMETER["false_easting",1300000],'
        'PARAMETER["false_northing",-6200000],UNIT["metre",1]]'
    )
    result = _resolve(wkt, is_custom_crs=True, center=(1300128.0, 449872.0))
    assert result.shift is not None and result.shift.source == "default"
    assert result.shift.shift_meters is not None and 100.0 < result.shift.shift_meters < 160.0
