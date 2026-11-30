"""Datum shift (TOWGS84) handling for custom and regional CRS: inspector, tiler and API."""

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

from app.services.datum import (
    PULKOVO_1942_TOWGS84,
    reprojection_override_wkt,
    resolve_datum,
    validate_towgs84,
)
from app.services.inspector import inspect_geotiff_header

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
    with rasterio.open(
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
    ) as dst:
        dst.write(data, 1)
    return path


def _inspect(path: Path, towgs84: list[float] | None = None):  # type: ignore[no-untyped-def]
    return inspect_geotiff_header(
        path=path,
        layer_id="msk",
        display_name=path.name,
        relative_path=path.name,
        source="preloaded",
        max_pixels=10_000_000,
        towgs84_override=towgs84,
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


def test_user_override_replaces_defaults() -> None:
    params = [25.0, -141.0, -80.0, 0.0, 0.35, 0.82, -0.12]
    res = resolve_datum(MSK_WKT, is_custom_crs=True, towgs84_override=params, center=MSK_CENTER)
    assert res.shift is not None
    assert res.shift.source == "user"
    assert res.shift.towgs84 == params


@pytest.mark.parametrize(
    "params",
    [
        [1.0, 2.0, 3.0],
        [5000.0, 0, 0, 0, 0, 0, 0],
        [0, 0, 0, 120.0, 0, 0, 0],
        [0, 0, 0, 0, 0, 0, 500.0],
        [float("nan"), 0, 0, 0, 0, 0, 0],
    ],
)
def test_towgs84_validation_rejects_out_of_range(params: list[float]) -> None:
    with pytest.raises(ValueError):
        validate_towgs84(params)


def test_inspector_moves_custom_crs_bounds_by_the_datum_shift(tmp_path: Path) -> None:
    path = _write_custom_dem(tmp_path / "msk.tif", MSK_WKT)
    shifted = _inspect(path)
    plain = _inspect(path, towgs84=[0.0] * 7)

    assert shifted.processing_flags.is_custom_crs is True
    assert shifted.datum_shift is not None and shifted.datum_shift.source == "default"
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


async def test_datum_endpoint_updates_bounds_and_point_query(
    api_client: AsyncClient, tmp_path: Path
) -> None:
    _write_custom_dem(tmp_path / "input" / "msk.tif", MSK_WKT)
    await api_client.post("/api/layers/rescan")
    layer_id = (await api_client.get("/api/layers")).json()[0]["id"]
    before = await _wait_ready(api_client, layer_id)
    assert before["datum_shift"]["source"] == "default"  # type: ignore[index]

    # The value is readable at the shifted (default Pulkovo) position.
    lon, lat = _center(before["bounds_wgs84"])  # type: ignore[arg-type]
    point = await api_client.get(f"/api/layers/{layer_id}/point", params={"lon": lon, "lat": lat})
    assert point.status_code == 200
    assert point.json()["band_values"]["b1"] == pytest.approx(812.5)

    resp = await api_client.put(f"/api/layers/{layer_id}/datum", json={"towgs84": [0.0] * 7})
    assert resp.status_code == 200
    after = resp.json()
    assert after["datum_shift"]["source"] == "user"
    assert after["status"] == "ready"
    lon2, lat2 = _center(after["bounds_wgs84"])
    _, _, dist = _GEOD.inv(lon, lat, lon2, lat2)
    assert dist > 100.0

    # Tiles and point queries follow the new parameters at once (cache invalidated).
    moved = await api_client.get(f"/api/layers/{layer_id}/point", params={"lon": lon2, "lat": lat2})
    assert moved.json()["band_values"]["b1"] == pytest.approx(812.5)

    reset = await api_client.put(f"/api/layers/{layer_id}/datum", json={"towgs84": None})
    assert reset.json()["datum_shift"]["source"] == "default"


async def test_datum_endpoint_rejects_standard_crs_and_bad_params(
    api_client: AsyncClient, tmp_path: Path, synthetic_float32_dem: Path
) -> None:
    (tmp_path / "input" / "wgs.tif").write_bytes(synthetic_float32_dem.read_bytes())
    _write_custom_dem(tmp_path / "input" / "msk.tif", MSK_WKT)
    await api_client.post("/api/layers/rescan")
    layers = {item["name"]: item["id"] for item in (await api_client.get("/api/layers")).json()}

    standard = await api_client.put(
        f"/api/layers/{layers['wgs.tif']}/datum", json={"towgs84": [0.0] * 7}
    )
    assert standard.status_code == 400

    too_big = await api_client.put(
        f"/api/layers/{layers['msk.tif']}/datum", json={"towgs84": [9000.0, 0, 0, 0, 0, 0, 0]}
    )
    assert too_big.status_code == 400

    wrong_len = await api_client.put(
        f"/api/layers/{layers['msk.tif']}/datum", json={"towgs84": [1.0, 2.0]}
    )
    assert wrong_len.status_code == 422

    missing = await api_client.put("/api/layers/nope/datum", json={"towgs84": None})
    assert missing.status_code == 404


def test_georef_update_keeps_processing_state_written_meanwhile(tmp_path: Path) -> None:
    """A COG finished during the datum recompute must not be overwritten by a stale snapshot."""
    from app.db import LayerRepository

    path = _write_custom_dem(tmp_path / "msk.tif", MSK_WKT)
    detail = _inspect(path).model_copy(update={"status": "converting", "progress": 5})
    repo = LayerRepository(tmp_path / "registry.db")
    repo.upsert(detail=detail, source_path=path, mtime_ns=1)

    # The pipeline finishes while the API recomputes georeferencing from the old snapshot.
    cog = tmp_path / "msk.cog.tif"
    repo.update_status(
        layer_id=detail.id, status="ready", progress=100, cog_path=cog, cog_size_bytes=42
    )
    fresh = _inspect(path, towgs84=[0.0] * 7)
    updated = repo.update_georef(
        layer_id=detail.id,
        bounds_wgs84=fresh.bounds_wgs84,
        crs_wkt=fresh.crs_wkt,
        datum_shift=fresh.datum_shift,
        min_zoom=fresh.min_zoom,
        max_zoom=fresh.max_zoom,
    )

    assert updated is not None
    record = repo.get_record(detail.id)
    assert record is not None
    assert record.detail.status == "ready"
    assert record.detail.cog_size_bytes == 42
    assert record.cog_path == cog
    assert record.detail.datum_shift is not None
    assert record.detail.datum_shift.source == "user"
    # Survives a restart: the change is in SQLite, not only in the cache.
    reloaded = LayerRepository(tmp_path / "registry.db").get_record(detail.id)
    assert reloaded is not None and reloaded.detail.datum_shift is not None
    assert reloaded.detail.datum_shift.source == "user"
    assert reloaded.detail.status == "ready"
