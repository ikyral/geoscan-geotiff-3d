"""Baseline GeoTIFF header inspection and initial classification skeleton."""

from __future__ import annotations

import math
import time
from datetime import UTC, datetime
from pathlib import Path

import rasterio
from rasterio.enums import ColorInterp
from rasterio.warp import transform_bounds

from app.schemas import (
    BandStats,
    ComplexityTier,
    ContinuousSubKind,
    LayerDetail,
    LayerSource,
    ProcessingFlags,
    RasterKind,
    RenderParams,
)

TIFF_MAGIC_HEADERS = (b"II*\x00", b"MM\x00*", b"II+\x00", b"MM\x00+")


def is_tiff_magic(header: bytes) -> bool:
    """Validate TIFF / BigTIFF 4-byte file signature."""
    return len(header) >= 4 and header[:4] in TIFF_MAGIC_HEADERS


def _compute_zoom_range(
    bounds_wgs84: list[float] | None, width: int, height: int
) -> tuple[int, int]:
    """Estimate sensible min/max WebMercator zoom levels from WGS84 bounds and dimensions."""
    if not bounds_wgs84 or width <= 0 or height <= 0:
        return 0, 18
    west, south, east, north = bounds_wgs84
    lon_span = max(abs(east - west), 1e-6)
    lat_span = max(abs(north - south), 1e-6)
    deg_per_px = min(lon_span / width, lat_span / height)
    # Approximate WebMercator zoom where 1 tile pixel (~1/256 tile) matches GSD
    zoom_exact = math.log2(360.0 / (256.0 * deg_per_px))
    max_zoom = max(12, min(24, int(math.ceil(zoom_exact)) + 1))
    min_zoom_fit = int(math.floor(math.log2(360.0 / max(lon_span, lat_span))))
    min_zoom = max(0, min(max_zoom - 2, min_zoom_fit))
    return min_zoom, max_zoom


def _classify_baseline(
    data_bands: list[int],
    dtype: str,
    has_colormap: bool,
    nodata: float | str | None,
    crs_wkt: str | None,
) -> tuple[ComplexityTier, RasterKind, ContinuousSubKind | None]:
    """Initial deterministic raster taxonomy; Developer A expands with overview statistics."""
    if has_colormap:
        return "complex", "categorical", None
    if len(data_bands) == 1:
        is_elev = (
            dtype in ("float32", "float64", "int16")
            or (crs_wkt is not None and "VERT_CS" in crs_wkt)
            or nodata == -32767.0
        )
        if is_elev:
            return "medium", "dem_elevation", "elevation"
        return "medium", "single_band_continuous", "generic"
    if len(data_bands) == 3 and dtype == "uint8":
        return "simple", "rgb_ortho", None
    return "complex", "multispectral", None


def inspect_geotiff_header(
    path: Path,
    layer_id: str,
    display_name: str,
    relative_path: str,
    source: LayerSource,
    max_pixels: int,
) -> LayerDetail:
    """Open a GeoTIFF safely, separate data vs alpha bands, and extract baseline metadata."""
    started = time.perf_counter()
    file_size = path.stat().st_size

    with path.open("rb") as fh:
        magic = fh.read(4)
    if not is_tiff_magic(magic):
        raise ValueError("File does not have a valid TIFF/BigTIFF signature.")
    is_bigtiff = magic in (b"II+\x00", b"MM\x00+")

    with rasterio.open(path) as src:
        width = int(src.width)
        height = int(src.height)
        if width * height > max_pixels:
            raise ValueError(
                f"Raster dimensions {width}x{height} exceed MAX_RASTER_PIXELS ({max_pixels})."
            )

        band_count = int(src.count)
        dtype = str(src.dtypes[0])
        colorinterp = list(src.colorinterp)
        data_bands: list[int] = []
        alpha_band: int | None = None
        for idx, interp in enumerate(colorinterp, start=1):
            if interp == ColorInterp.alpha and alpha_band is None:
                alpha_band = idx
            else:
                data_bands.append(idx)
        if not data_bands:
            data_bands = list(range(1, band_count + 1))

        has_colormap = ColorInterp.palette in colorinterp
        overviews_present = any(len(src.overviews(b)) > 0 for b in data_bands)
        is_tiled = bool(src.profile.get("tiled", False))
        is_zero_copy = is_tiled and overviews_present

        crs = src.crs
        crs_epsg = crs.to_epsg() if crs is not None else None
        crs_wkt = crs.to_wkt() if crs is not None else None
        crs_name = (
            f"EPSG:{crs_epsg}"
            if crs_epsg is not None
            else (crs.to_string()[:64] if crs is not None else "Unknown CRS")
        )
        is_custom_crs = crs is not None and crs_epsg is None
        needs_reprojection = crs is not None and crs_epsg != 3857

        bounds_wgs84: list[float] | None = None
        if crs is not None:
            west, south, east, north = transform_bounds(
                crs, "EPSG:4326", *src.bounds, densify_pts=21
            )
            bounds_wgs84 = [float(west), float(south), float(east), float(north)]

        min_zoom, max_zoom = _compute_zoom_range(bounds_wgs84, width, height)
        nodata_val: float | str | None = src.nodata

        complexity_tier, raster_kind, sub_kind = _classify_baseline(
            data_bands=data_bands,
            dtype=dtype,
            has_colormap=has_colormap,
            nodata=nodata_val,
            crs_wkt=crs_wkt,
        )

        band_stats: list[BandStats] = []
        for idx in data_bands:
            interp = colorinterp[idx - 1].name
            desc = src.descriptions[idx - 1]
            band_stats.append(
                BandStats(
                    band_index=idx,
                    description=desc,
                    color_interp=interp,
                    min=0.0,
                    max=255.0 if dtype == "uint8" else 1.0,
                    mean=0.0,
                    std=0.0,
                    p2=0.0,
                    p98=255.0 if dtype == "uint8" else 1.0,
                    valid_percent=100.0,
                    histogram_counts=[],
                    histogram_bins=[],
                )
            )

        default_render = RenderParams(
            bidx=data_bands[:3] if len(data_bands) >= 3 else [data_bands[0]],
            expression=None,
            rescale=None,
            colormap="terrain" if raster_kind == "dem_elevation" else None,
            hillshade=raster_kind == "dem_elevation",
            resampling="nearest" if raster_kind == "categorical" else "bilinear",
            nodata=float(nodata_val) if isinstance(nodata_val, int | float) else None,
        )

        flags = ProcessingFlags(
            is_bigtiff=is_bigtiff,
            is_cog_native=is_zero_copy,
            is_zero_copy=is_zero_copy,
            needs_cog_conversion=not is_zero_copy,
            needs_reprojection=needs_reprojection,
            is_custom_crs=is_custom_crs,
            has_alpha=alpha_band is not None,
            has_nodata=nodata_val is not None,
            has_colormap=has_colormap,
        )

    elapsed_ms = round((time.perf_counter() - started) * 1000.0, 2)
    return LayerDetail(
        id=layer_id,
        name=display_name,
        relative_path=relative_path,
        source=source,
        status="ready",
        status_message="Zero-Copy ready" if is_zero_copy else "Header indexed (COG stub)",
        progress=100,
        complexity_tier=complexity_tier,
        raster_kind=raster_kind,
        sub_kind=sub_kind,
        bounds_wgs84=bounds_wgs84,
        width=width,
        height=height,
        band_count=band_count,
        dtype=dtype,
        crs_name=crs_name,
        file_size_bytes=file_size,
        processing_time_ms=elapsed_ms,
        created_at=datetime.now(UTC),
        tile_url_template=f"/tiles/{layer_id}/{{z}}/{{x}}/{{y}}.png",
        preview_url=f"/api/layers/{layer_id}/preview.png",
        min_zoom=min_zoom,
        max_zoom=max_zoom,
        gsd_meters=None,
        crs_epsg=crs_epsg,
        crs_wkt=crs_wkt,
        cog_size_bytes=None,
        data_bands=data_bands,
        alpha_band=alpha_band,
        nodata=nodata_val,
        processing_flags=flags,
        bands_stats=band_stats,
        categories=None,
        spectral_presets=[],
        default_render_params=default_render,
    )
