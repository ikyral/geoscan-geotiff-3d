"""Datum shift (TOWGS84) resolution for regional and custom coordinate reference systems."""

from __future__ import annotations

import math
from collections.abc import Sequence
from dataclasses import dataclass

from pyproj import CRS, Geod, Transformer
from pyproj.crs import BoundCRS
from pyproj.crs.coordinate_operation import ToWGS84Transformation

from app.schemas import DatumShift

# GOST R 51794-2008 "SK-42 -> WGS 84" in the PROJ position-vector convention
# (dx, dy, dz in metres; rx, ry, rz in arc seconds; scale in ppm).
PULKOVO_1942_TOWGS84: tuple[float, ...] = (23.57, -140.95, -79.8, 0.0, 0.35, 0.79, -0.22)
PULKOVO_1942_LABEL = "Pulkovo 1942 → WGS 84 (ГОСТ Р 51794-2008)"
_KRASSOVSKY_A = 6378245.0
_KRASSOVSKY_INV_F = 298.3

_WGS84_DATUM_TOKENS = ("world geodetic system 1984", "wgs_1984", "wgs 84", "wgs84")
_GEOD = Geod(ellps="WGS84")

DEFAULT_SHIFT_WARNING = (
    "В файле нет параметров сдвига датума (TOWGS84). Применены стандартные параметры "
    "Pulkovo 1942; для местной системы координат их стоит уточнить."
)
UNKNOWN_SHIFT_WARNING = (
    "В файле нет параметров сдвига датума (TOWGS84), эллипсоид не распознан. Сдвиг не "
    "применён: положение может отличаться на сотни метров."
)


@dataclass(frozen=True)
class DatumResolution:
    """Effective CRS for reprojection plus the datum shift description shown to users."""

    crs_wkt: str
    shift: DatumShift | None


def _is_wgs84_datum(crs: CRS) -> bool:
    datum = crs.datum
    name = (datum.name if datum is not None else "").lower()
    return any(token in name for token in _WGS84_DATUM_TOKENS)


def _is_krassovsky(crs: CRS) -> bool:
    ellipsoid = crs.ellipsoid
    if ellipsoid is None:
        return False
    return (
        abs(ellipsoid.semi_major_metre - _KRASSOVSKY_A) < 0.5
        and abs(ellipsoid.inverse_flattening - _KRASSOVSKY_INV_F) < 1e-3
    )


def _bound_wkt(base: CRS, towgs84: Sequence[float]) -> str:
    bound = BoundCRS(
        source_crs=base,
        target_crs="EPSG:4326",
        transformation=ToWGS84Transformation(base.geodetic_crs, *towgs84),
    )
    return str(bound.to_wkt("WKT1_GDAL"))


def _shift_meters(
    base: CRS, effective_wkt: str, center: tuple[float, float] | None
) -> float | None:
    """Ground distance between the raster center placed with and without the datum shift."""
    if center is None:
        return None
    try:
        # "No shift" = the file's own latitude and longitude read as WGS 84. A plain
        # transformation to EPSG:4326 would apply PROJ's own shift for a datum it knows
        # (e.g. "Pulkovo 1942") and the difference would read 0 m.
        plain = Transformer.from_crs(base, base.geodetic_crs or base, always_xy=True)
        shifted = Transformer.from_crs(CRS.from_wkt(effective_wkt), "EPSG:4326", always_xy=True)
        lon0, lat0 = plain.transform(*center)
        lon1, lat1 = shifted.transform(*center)
        _, _, dist = _GEOD.inv(lon0, lat0, lon1, lat1)
    except Exception:
        return None
    return round(float(dist), 1) if math.isfinite(dist) else None


def resolve_datum(
    crs_wkt: str,
    *,
    is_custom_crs: bool,
    center: tuple[float, float] | None = None,
) -> DatumResolution:
    """Decide which datum shift applies and return the WKT the tiler must reproject from.

    Order: TOWGS84 stored in the file, Pulkovo 1942 defaults for a custom CRS on the
    Krassovsky ellipsoid, otherwise an explicit "unknown shift" warning.
    Standard EPSG systems are left to PROJ, which picks a transformation from its database.
    """
    parsed = CRS.from_wkt(crs_wkt)
    base = parsed.source_crs if parsed.is_bound and parsed.source_crs is not None else parsed

    if parsed.is_bound and parsed.coordinate_operation is not None:
        params = [float(p.value) for p in parsed.coordinate_operation.params][:7]
        if len(params) == 3:
            params += [0.0, 0.0, 0.0, 0.0]
        is_null = all(abs(v) < 1e-12 for v in params)
        if is_null and _is_wgs84_datum(base):
            return DatumResolution(crs_wkt=crs_wkt, shift=None)
        return DatumResolution(
            crs_wkt=crs_wkt,
            shift=DatumShift(
                source="file",
                towgs84=params if len(params) == 7 else None,
                label=f"Из файла: {base.datum.name if base.datum else 'датум'} → WGS 84",
                shift_meters=_shift_meters(base, crs_wkt, center),
                warning=None,
            ),
        )

    if _is_wgs84_datum(base) or not is_custom_crs:
        return DatumResolution(crs_wkt=crs_wkt, shift=None)

    if _is_krassovsky(base):
        effective = _bound_wkt(base, PULKOVO_1942_TOWGS84)
        return DatumResolution(
            crs_wkt=effective,
            shift=DatumShift(
                source="default",
                towgs84=list(PULKOVO_1942_TOWGS84),
                label=PULKOVO_1942_LABEL,
                shift_meters=_shift_meters(base, effective, center),
                warning=DEFAULT_SHIFT_WARNING,
            ),
        )

    return DatumResolution(
        crs_wkt=crs_wkt,
        shift=DatumShift(
            source="none",
            towgs84=None,
            label="Сдвиг датума не задан",
            shift_meters=None,
            warning=UNKNOWN_SHIFT_WARNING,
        ),
    )


def reprojection_override_wkt(shift: DatumShift | None, crs_wkt: str | None) -> str | None:
    """WKT the tiler must use instead of the file CRS (only when the shift is not in the file).

    ``"user"`` comes from rows written by the removed manual datum editor: their stored WKT
    still carries those parameters, so such layers keep rendering where they were.
    """
    if shift is None or crs_wkt is None:
        return None
    return crs_wkt if shift.source in ("default", "user") else None
