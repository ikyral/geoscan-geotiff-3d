"""GeoTIFF header inspection, decimated overview statistics, and taxonomy classification."""

from __future__ import annotations

import math
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import numpy as np
import rasterio
from pyproj import CRS as PyprojCRS
from rasterio.crs import CRS as RasterioCRS
from rasterio.enums import ColorInterp, MaskFlags, Resampling
from rasterio.warp import transform_bounds
from rasterio.windows import Window

from app.schemas import (
    BandStats,
    ClassificationStep,
    LayerDetail,
    LayerSource,
    ProcessingFlags,
)
from app.services.classifier import classify_raster
from app.services.datum import resolve_datum

TIFF_MAGIC_HEADERS = (b"II*\x00", b"MM\x00*", b"II+\x00", b"MM\x00+")
_SAMPLE_MAX_DIM = 512
_HISTOGRAM_BINS = 32


def is_tiff_magic(header: bytes) -> bool:
    """Validate TIFF / BigTIFF 4-byte file signature."""
    return len(header) >= 4 and header[:4] in TIFF_MAGIC_HEADERS


def _validate_wgs84_bounds(west: float, south: float, east: float, north: float) -> list[float]:
    """Validate and clamp reprojected WGS84 bounds against corrupt CRS/georeferencing."""
    if not all(math.isfinite(v) for v in (west, south, east, north)):
        raise ValueError("Raster georeferenced bounds contain non-finite coordinates.")
    if west < -180.001 or east > 180.001 or south < -90.001 or north > 90.001:
        raise ValueError("Raster georeferenced bounds fall outside valid WGS84 range.")
    clamped_w = max(-180.0, min(180.0, float(west)))
    clamped_s = max(-90.0, min(90.0, float(south)))
    clamped_e = max(-180.0, min(180.0, float(east)))
    clamped_n = max(-90.0, min(90.0, float(north)))
    if clamped_s >= clamped_n:
        raise ValueError("Invalid raster latitude bounds (south >= north).")
    if clamped_w == clamped_e:
        raise ValueError("Invalid raster longitude bounds (west == east).")
    return [clamped_w, clamped_s, clamped_e, clamped_n]


def _check_not_truncated(src: rasterio.io.DatasetReader, file_size: int) -> None:
    """Reject a TIFF whose last full-resolution block lies past the end of the file.

    A cut COG keeps its header and overviews (they come first), so it opens and samples
    fine while every full-resolution tile read fails later. GDAL writes blocks in order,
    so the bottom-right block of each band is the last one in the file.
    """
    if src.driver != "GTiff":
        return
    block_h, block_w = src.block_shapes[0]
    last_x = math.ceil(src.width / block_w) - 1
    last_y = math.ceil(src.height / block_h) - 1
    for bidx in range(1, int(src.count) + 1):
        offset = src.get_tag_item(f"BLOCK_OFFSET_{last_x}_{last_y}", "TIFF", bidx=bidx)
        size = src.get_tag_item(f"BLOCK_SIZE_{last_x}_{last_y}", "TIFF", bidx=bidx)
        if not offset or not size:
            continue  # sparse block or a layout GDAL does not report
        if int(offset) + int(size) > file_size:
            raise ValueError("GeoTIFF file is truncated: pixel data ends past the end of the file.")


def _compute_zoom_range(
    bounds_wgs84: list[float] | None, width: int, height: int
) -> tuple[int, int]:
    """Estimate sensible min/max WebMercator zoom levels from WGS84 bounds and dimensions."""
    if not bounds_wgs84 or width <= 0 or height <= 0:
        return 0, 18
    west, south, east, north = bounds_wgs84
    lon_span = (east - west) if west <= east else (360.0 - west + east)
    lon_span = max(lon_span, 1e-6)
    lat_mid = 0.5 * (south + north)
    cos_lat = max(math.cos(math.radians(lat_mid)), 0.05)
    merc_lat_span = max(abs(north - south), 1e-6) / cos_lat
    merc_deg_per_px = min(lon_span / width, merc_lat_span / height)
    zoom_exact = math.log2(360.0 / (256.0 * merc_deg_per_px))
    max_zoom = max(12, min(24, int(math.ceil(zoom_exact)) + 1))
    min_zoom_fit = int(math.floor(math.log2(360.0 / max(lon_span, merc_lat_span))))
    min_zoom = max(0, min(max_zoom - 2, min_zoom_fit))
    return min_zoom, max_zoom


def _compute_sample_shape(
    width: int, height: int, max_dim: int = _SAMPLE_MAX_DIM
) -> tuple[int, int]:
    """Compute decimated overview read shape strictly <= max_dim x max_dim."""
    if width <= max_dim and height <= max_dim:
        return max(1, height), max(1, width)
    scale = min(max_dim / float(width), max_dim / float(height))
    out_w = max(1, min(max_dim, int(round(width * scale))))
    out_h = max(1, min(max_dim, int(round(height * scale))))
    # Keep thin strips (e.g. 16547x82) at a usable vertical sample up to min(height, 64)
    if height <= max_dim and out_h < min(height, 64):
        out_h = min(height, 64)
    if width <= max_dim and out_w < min(width, 64):
        out_w = min(width, 64)
    return out_h, out_w


def _normalize_nodata(raw: Any) -> float | str | None:
    """Normalize raw raster nodata value, mapping NaN to 'NaN' for JSON safety."""
    if raw is None:
        return None
    if isinstance(raw, int | float):
        val = float(raw)
        if math.isnan(val):
            return "NaN"
        if math.isfinite(val):
            return val
        return str(raw)
    if isinstance(raw, str):
        stripped = raw.strip()
        if not stripped:
            return None
        if stripped.lower() == "nan":
            return "NaN"
        try:
            parsed = float(stripped)
        except ValueError:
            return stripped
        if math.isnan(parsed):
            return "NaN"
        if math.isfinite(parsed):
            return parsed
        return stripped
    return str(raw)


def _resolve_crs_metadata(
    crs: rasterio.crs.CRS | None,
) -> tuple[int | None, str | None, str, bool, bool]:
    """Extract EPSG code, full WKT, readable name, custom-CRS flag, and reprojection flag."""
    if crs is None:
        return None, None, "Unknown CRS", False, False

    crs_epsg = crs.to_epsg()
    crs_wkt = crs.to_wkt()
    crs_name: str | None = None
    try:
        pyproj_crs = PyprojCRS.from_wkt(crs_wkt)
        if pyproj_crs.name:
            crs_name = str(pyproj_crs.name)
        if crs_epsg is None:
            base_crs = (
                pyproj_crs.source_crs
                if pyproj_crs.is_bound and pyproj_crs.source_crs is not None
                else pyproj_crs
            )
            crs_epsg = base_crs.to_epsg()
            if crs_epsg is None:
                ident = base_crs.to_json_dict().get("id")
                if (
                    isinstance(ident, dict)
                    and ident.get("authority") == "EPSG"
                    and ident.get("code") is not None
                ):
                    crs_epsg = int(ident["code"])
    except Exception:
        crs_name = None

    if not crs_name:
        crs_name = f"EPSG:{crs_epsg}" if crs_epsg is not None else crs.to_string()[:64]

    is_custom_crs = crs_epsg is None
    needs_reprojection = crs_epsg != 3857
    return crs_epsg, crs_wkt, crs_name, is_custom_crs, needs_reprojection


def _estimate_gsd_meters(
    src: rasterio.io.DatasetReader,
    bounds_wgs84: list[float] | None,
) -> float | None:
    """Estimate ground sample distance in meters for projected and geographic CRS."""
    crs = src.crs
    if crs is None:
        return None
    tr = src.transform
    res_x = math.hypot(float(tr.a), float(tr.d))
    res_y = math.hypot(float(tr.b), float(tr.e))
    if res_x == 0.0 or res_y == 0.0:
        return None

    if crs.is_geographic:
        lat_mid = 0.0
        if bounds_wgs84 is not None:
            lat_mid = 0.5 * (bounds_wgs84[1] + bounds_wgs84[3])
        cos_lat = max(math.cos(math.radians(lat_mid)), 1e-4)
        dx_m = res_x * 111_320.0 * cos_lat
        dy_m = res_y * 111_320.0
        gsd = math.sqrt(dx_m * dy_m)
    else:
        try:
            unit_factor = float(crs.linear_units_factor[1])
        except Exception:
            unit_factor = 1.0
        gsd = math.sqrt(res_x * res_y) * unit_factor

    if not math.isfinite(gsd) or gsd <= 0.0:
        return None
    return round(gsd, 4)


def _detect_bands(
    src: rasterio.io.DatasetReader,
    sample_all: np.ndarray,
) -> tuple[list[int], int | None]:
    """Separate data_bands and alpha_band strictly by ColorInterp.alpha (+ shifted-alpha guard)."""
    band_count = int(src.count)
    colorinterp = list(src.colorinterp)

    alpha_indices = [
        idx for idx, interp in enumerate(colorinterp, start=1) if interp == ColorInterp.alpha
    ]
    alpha_band: int | None = alpha_indices[-1] if alpha_indices else None

    # Shifted ExtraSamples guard for real-world files (e.g. Micasence_REDEDGE.tif)
    # where GDAL tags band 2 as alpha while band 2 holds spectral reflectance
    # and the final undefined band is a binary {0, maxval} transparency mask.
    if (
        alpha_band is not None
        and alpha_band < band_count
        and band_count >= 4
        and colorinterp[-1] == ColorInterp.undefined
    ):
        cand_alpha = sample_all[alpha_band - 1]
        last_band = sample_all[band_count - 1]
        cand_uniq = np.unique(cand_alpha)
        last_uniq = set(np.unique(last_band).tolist())
        if (
            cand_uniq.size > 16
            and float(cand_alpha.min()) > 0.0
            and 1 <= len(last_uniq) <= 2
            and last_uniq.issubset({0, 1, 255, 65535})
        ):
            alpha_band = band_count

    data_bands = [idx for idx in range(1, band_count + 1) if idx != alpha_band]
    if not data_bands:
        data_bands = list(range(1, band_count + 1))
        alpha_band = None
    return data_bands, alpha_band


def _affine_window_bounds(
    transform: rasterio.Affine,
    col_off: float,
    row_off: float,
    width: float,
    height: float,
) -> tuple[float, float, float, float]:
    """Compute exact 4-corner bounding box of a pixel window (rotation/shear-safe)."""
    c0, c1 = col_off, col_off + width
    r0, r1 = row_off, row_off + height
    corners = [
        transform @ (c0, r0),
        transform @ (c1, r0),
        transform @ (c0, r1),
        transform @ (c1, r1),
    ]
    xs = [float(pt[0]) for pt in corners]
    ys = [float(pt[1]) for pt in corners]
    return min(xs), min(ys), max(xs), max(ys)


def _compute_effective_bounds(
    src: rasterio.io.DatasetReader,
    valid_mask: np.ndarray | None,
    out_w: int,
    out_h: int,
    pad_px: int = 2,
    area_threshold: float = 0.75,
) -> tuple[tuple[float, float, float, float], float, float, Window | None, float]:
    """Compute tight source bounds/window around sparse valid pixels or full raster bounds."""
    full_bounds = _affine_window_bounds(
        src.transform, 0.0, 0.0, float(src.width), float(src.height)
    )
    if valid_mask is None or out_w <= 0 or out_h <= 0 or not np.any(valid_mask):
        return full_bounds, float(src.width), float(src.height), None, 1.0

    ys, xs = np.nonzero(valid_mask)
    r0, r1 = int(ys.min()), int(ys.max()) + 1
    c0, c1 = int(xs.min()), int(xs.max()) + 1
    bbox_area_ratio = ((r1 - r0) * (c1 - c0)) / float(out_h * out_w)
    if bbox_area_ratio >= area_threshold:
        return full_bounds, float(src.width), float(src.height), None, bbox_area_ratio

    r0_p = max(0, r0 - pad_px)
    r1_p = min(out_h, r1 + pad_px)
    c0_p = max(0, c0 - pad_px)
    c1_p = min(out_w, c1 + pad_px)

    scale_x = float(src.width) / float(out_w)
    scale_y = float(src.height) / float(out_h)
    col_off = c0_p * scale_x
    row_off = r0_p * scale_y
    win_w = (c1_p - c0_p) * scale_x
    win_h = (r1_p - r0_p) * scale_y

    win = Window(col_off=col_off, row_off=row_off, width=win_w, height=win_h)
    wb = _affine_window_bounds(src.transform, col_off, row_off, win_w, win_h)

    left = max(full_bounds[0], wb[0])
    right = min(full_bounds[2], wb[2])
    bottom = max(full_bounds[1], wb[1])
    top = min(full_bounds[3], wb[3])

    if left >= right or bottom >= top:
        return full_bounds, float(src.width), float(src.height), None, bbox_area_ratio
    return (left, bottom, right, top), max(1.0, win_w), max(1.0, win_h), win, bbox_area_ratio


def _build_band_stats(
    band_index: int,
    raw_band: np.ndarray,
    alpha_arr: np.ndarray | None,
    nodata_val: float | str | None,
    dataset_mask: np.ndarray | None,
    description: str | None,
    color_interp: str,
    transparent_values: set[int] | None = None,
) -> tuple[BandStats, np.ndarray, np.ndarray]:
    """Compute descriptive stats and 32-bin histogram for one decimated band."""
    arr = raw_band.astype(np.float64, copy=False)
    valid_mask = np.isfinite(arr)

    if alpha_arr is not None:
        valid_mask &= alpha_arr > 0
    if dataset_mask is not None:
        valid_mask &= dataset_mask > 0
    if isinstance(nodata_val, int | float) and math.isfinite(float(nodata_val)):
        nd_f = float(nodata_val)
        if raw_band.dtype.kind == "f":
            nd_native = np.asarray(nd_f, dtype=raw_band.dtype).item()
            if math.isfinite(float(nd_native)):
                valid_mask &= raw_band != nd_native
        elif raw_band.dtype.kind in ("i", "u"):
            if nd_f == math.trunc(nd_f):
                iinfo = np.iinfo(raw_band.dtype)
                if iinfo.min <= int(nd_f) <= iinfo.max:
                    valid_mask &= raw_band != raw_band.dtype.type(int(nd_f))
        else:
            valid_mask &= arr != nd_f
    if transparent_values:
        safe_int = np.rint(np.where(valid_mask, arr, 0.0)).astype(np.int64)
        valid_mask &= ~np.isin(safe_int, list(transparent_values))

    total_px = int(arr.size)
    valid_vals = arr[valid_mask]
    if valid_vals.size == 0 or total_px == 0:
        return (
            BandStats(
                band_index=band_index,
                description=description,
                color_interp=color_interp,
                min=0.0,
                max=0.0,
                mean=0.0,
                std=0.0,
                p2=0.0,
                p98=0.0,
                valid_percent=0.0,
                histogram_counts=[],
                histogram_bins=[],
            ),
            valid_vals,
            valid_mask,
        )

    vmin = float(np.min(valid_vals))
    vmax = float(np.max(valid_vals))
    vmean = float(np.mean(valid_vals))
    vstd = float(np.std(valid_vals))
    p2, p98 = (float(x) for x in np.percentile(valid_vals, [2.0, 98.0]))
    valid_pct = round((float(valid_vals.size) / float(total_px)) * 100.0, 2)

    hist_hi = vmax if vmax > vmin else vmin + 1.0
    counts, bin_edges = np.histogram(valid_vals, bins=_HISTOGRAM_BINS, range=(vmin, hist_hi))

    stats = BandStats(
        band_index=band_index,
        description=description,
        color_interp=color_interp,
        min=round(vmin, 6),
        max=round(vmax, 6),
        mean=round(vmean, 6),
        std=round(vstd, 6),
        p2=round(p2, 6),
        p98=round(p98, 6),
        valid_percent=valid_pct,
        histogram_counts=[int(c) for c in counts.tolist()],
        histogram_bins=[round(float(b), 6) for b in bin_edges.tolist()],
    )
    return stats, valid_vals, valid_mask


def inspect_geotiff_header(
    path: Path,
    layer_id: str,
    display_name: str,
    relative_path: str,
    source: LayerSource,
    max_pixels: int,
) -> LayerDetail:
    """Open a GeoTIFF safely, sample <=512x512 overview, compute stats, and classify."""
    started = time.perf_counter()
    file_size = path.stat().st_size

    with path.open("rb") as fh:
        magic = fh.read(4)
    if not is_tiff_magic(magic):
        raise ValueError("File does not have a valid TIFF/BigTIFF signature.")
    is_bigtiff = magic in (b"II+\x00", b"MM\x00+")

    with rasterio.open(path) as src:
        crs = src.crs
        if crs is None:
            if src.gcps[0]:
                raise ValueError(
                    "Привязка только по наземным точкам (GCP) не поддерживается. Сначала "
                    "перепроецируйте файл, например: gdalwarp -t_srs EPSG:4326 in.tif out.tif"
                )
            raise ValueError("GeoTIFF is missing a coordinate reference system (CRS).")

        band_count = int(src.count)
        if band_count < 1:
            raise ValueError("GeoTIFF must contain at least 1 band.")

        width = int(src.width)
        height = int(src.height)
        if width * height > max_pixels:
            raise ValueError(
                f"Raster dimensions {width}x{height} exceed MAX_RASTER_PIXELS ({max_pixels})."
            )
        _check_not_truncated(src, file_size)

        dtype = str(src.dtypes[0])
        colorinterp = list(src.colorinterp)
        descriptions = list(src.descriptions)
        tags: dict[str, str] = dict(src.tags())

        out_h, out_w = _compute_sample_shape(width, height)
        sample_all = src.read(
            indexes=list(range(1, band_count + 1)),
            out_shape=(band_count, out_h, out_w),
            resampling=Resampling.nearest,
        )

        data_bands, alpha_band = _detect_bands(src, sample_all)
        alpha_arr = sample_all[alpha_band - 1] if alpha_band is not None else None

        dataset_mask: np.ndarray | None = None
        if alpha_band is None:
            mask_flags = src.mask_flag_enums[data_bands[0] - 1]
            if MaskFlags.per_dataset in mask_flags and MaskFlags.alpha not in mask_flags:
                dataset_mask = src.read_masks(
                    data_bands[0],
                    out_shape=(out_h, out_w),
                    resampling=Resampling.nearest,
                )

        embedded_colormap: dict[int, tuple[int, int, int, int]] | None = None
        try:
            cmap_raw: dict[int, Any] = src.colormap(data_bands[0])
            if cmap_raw:
                embedded_colormap = {
                    int(k): (int(v[0]), int(v[1]), int(v[2]), int(v[3]) if len(v) > 3 else 255)
                    for k, v in cmap_raw.items()
                }
        except ValueError:
            embedded_colormap = None

        transparent_palette_values: set[int] = (
            {k for k, rgba in embedded_colormap.items() if rgba[3] == 0}
            if embedded_colormap
            else set()
        )

        has_colormap = (ColorInterp.palette in colorinterp) or bool(embedded_colormap)
        block_shapes = src.block_shapes
        blocks_reasonable = all(bh <= 1024 and bw <= 1024 for bh, bw in block_shapes)
        overviews_sufficient = all(
            len(src.overviews(b)) > 0 and (max(width, height) / max(src.overviews(b))) <= 1024
            for b in range(1, band_count + 1)
        )
        is_tiled = bool(src.profile.get("tiled", False))
        is_zero_copy = (
            is_tiled and blocks_reasonable and (overviews_sufficient or max(width, height) <= 512)
        )

        crs_epsg, crs_wkt, crs_name, is_custom_crs, needs_reprojection = _resolve_crs_metadata(crs)

        nodata_val = _normalize_nodata(src.nodata)

        bands_stats: list[BandStats] = []
        primary_band_sample: np.ndarray | None = None
        overall_valid_mask: np.ndarray | None = None
        common_valid_mask: np.ndarray | None = None
        nodatavals = src.nodatavals
        for idx in data_bands:
            raw_band_nodata = (
                nodatavals[idx - 1]
                if idx - 1 < len(nodatavals) and nodatavals[idx - 1] is not None
                else None
            )
            band_nodata = (
                _normalize_nodata(raw_band_nodata) if raw_band_nodata is not None else nodata_val
            )
            stat, valid_vals, band_valid_mask = _build_band_stats(
                band_index=idx,
                raw_band=sample_all[idx - 1],
                alpha_arr=alpha_arr,
                nodata_val=band_nodata,
                dataset_mask=dataset_mask,
                description=descriptions[idx - 1] if idx - 1 < len(descriptions) else None,
                color_interp=colorinterp[idx - 1].name,
                transparent_values=(transparent_palette_values if idx == data_bands[0] else None),
            )
            bands_stats.append(stat)
            overall_valid_mask = (
                band_valid_mask
                if overall_valid_mask is None
                else (overall_valid_mask | band_valid_mask)
            )
            common_valid_mask = (
                band_valid_mask
                if common_valid_mask is None
                else (common_valid_mask & band_valid_mask)
            )
            if idx == data_bands[0]:
                primary_band_sample = valid_vals

        eff_bounds, eff_px_w, eff_px_h, tight_window, bbox_area_ratio = _compute_effective_bounds(
            src=src,
            valid_mask=overall_valid_mask,
            out_w=out_w,
            out_h=out_h,
        )

        # For sparse large rasters (e.g. valid footprint < 25% of canvas), re-sample <=512x512
        # inside the tight valid window so p2/p98 and histograms reflect actual data contrast.
        if (
            tight_window is not None
            and bbox_area_ratio < 0.25
            and (width > _SAMPLE_MAX_DIM or height > _SAMPLE_MAX_DIM)
        ):
            tight_h, tight_w = _compute_sample_shape(
                max(1, int(round(tight_window.width))),
                max(1, int(round(tight_window.height))),
            )
            tight_sample = src.read(
                indexes=list(range(1, band_count + 1)),
                window=tight_window,
                out_shape=(band_count, tight_h, tight_w),
                resampling=Resampling.nearest,
            )
            tight_alpha = tight_sample[alpha_band - 1] if alpha_band is not None else None
            tight_dataset_mask: np.ndarray | None = None
            if dataset_mask is not None:
                tight_dataset_mask = src.read_masks(
                    data_bands[0],
                    window=tight_window,
                    out_shape=(tight_h, tight_w),
                    resampling=Resampling.nearest,
                )

            refined_stats: list[BandStats] = []
            tight_common_mask: np.ndarray | None = None
            for pos, idx in enumerate(data_bands):
                raw_band_nodata = (
                    nodatavals[idx - 1]
                    if idx - 1 < len(nodatavals) and nodatavals[idx - 1] is not None
                    else None
                )
                band_nodata = (
                    _normalize_nodata(raw_band_nodata)
                    if raw_band_nodata is not None
                    else nodata_val
                )
                tight_stat, tight_vals, tight_valid_mask = _build_band_stats(
                    band_index=idx,
                    raw_band=tight_sample[idx - 1],
                    alpha_arr=tight_alpha,
                    nodata_val=band_nodata,
                    dataset_mask=tight_dataset_mask,
                    description=descriptions[idx - 1] if idx - 1 < len(descriptions) else None,
                    color_interp=colorinterp[idx - 1].name,
                    transparent_values=(
                        transparent_palette_values if idx == data_bands[0] else None
                    ),
                )
                tight_common_mask = (
                    tight_valid_mask
                    if tight_common_mask is None
                    else (tight_common_mask & tight_valid_mask)
                )
                full_stat = bands_stats[pos]
                if tight_stat.valid_percent > 0.0:
                    refined_stats.append(
                        tight_stat.model_copy(update={"valid_percent": full_stat.valid_percent})
                    )
                    if idx == data_bands[0]:
                        primary_band_sample = tight_vals
                else:
                    refined_stats.append(full_stat)
            bands_stats = refined_stats
            # Spectral checks and index ranges must see the same finer sample as the stats:
            # the whole-canvas sample of a sparse raster comes from a coarse, averaged overview
            # where an index like NDVI spans a far narrower range than on screen.
            if tight_common_mask is not None and bool(tight_common_mask.any()):
                sample_all = tight_sample
                common_valid_mask = tight_common_mask

        datum = resolve_datum(
            crs_wkt or crs.to_wkt(),
            is_custom_crs=is_custom_crs,
            center=(0.5 * (eff_bounds[0] + eff_bounds[2]), 0.5 * (eff_bounds[1] + eff_bounds[3])),
        )
        georef_crs = RasterioCRS.from_wkt(datum.crs_wkt)
        west, south, east, north = transform_bounds(
            georef_crs, "EPSG:4326", *eff_bounds, densify_pts=21
        )
        bounds_wgs84: list[float] | None = _validate_wgs84_bounds(west, south, east, north)

        min_zoom, max_zoom = _compute_zoom_range(
            bounds_wgs84,
            max(1, int(round(eff_px_w))),
            max(1, int(round(eff_px_h))),
        )
        gsd_meters = _estimate_gsd_meters(src, bounds_wgs84)

    # Co-located valid pixels of every data band: lets the classifier read spectral signatures.
    band_samples: np.ndarray | None = None
    if common_valid_mask is not None and len(data_bands) >= 2 and bool(common_valid_mask.any()):
        band_samples = np.stack([sample_all[idx - 1][common_valid_mask] for idx in data_bands])

    classification = classify_raster(
        data_bands=data_bands,
        dtype=dtype,
        has_colormap=has_colormap,
        embedded_colormap=embedded_colormap,
        nodata=nodata_val,
        crs_wkt=crs_wkt,
        tags=tags,
        display_name=display_name,
        descriptions=descriptions,
        bands_stats=bands_stats,
        primary_band_sample=primary_band_sample,
        band_samples=band_samples,
    )

    trace = list(classification.trace)
    if alpha_band is not None:
        trace.append(
            ClassificationStep(
                id="alpha_mask",
                question="Есть канал прозрачности?",
                passed=True,
                evidence=(
                    f"канал {alpha_band} служит маской: не попадает ни в данные, ни в статистику"
                ),
            )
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
        status="ready" if is_zero_copy else "converting",
        status_message="Zero-Copy COG ready" if is_zero_copy else "Queued for COG conversion",
        progress=100 if is_zero_copy else 5,
        complexity_tier=classification.complexity_tier,
        raster_kind=classification.raster_kind,
        sub_kind=classification.sub_kind,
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
        gsd_meters=gsd_meters,
        crs_epsg=crs_epsg,
        crs_wkt=datum.crs_wkt,
        cog_size_bytes=None,
        data_bands=data_bands,
        alpha_band=alpha_band,
        nodata=nodata_val,
        processing_flags=flags,
        bands_stats=bands_stats,
        categories=classification.categories,
        spectral_presets=classification.spectral_presets,
        default_render_params=classification.default_render_params,
        datum_shift=datum.shift,
        classification_trace=trace,
    )


inspect_geotiff = inspect_geotiff_header
