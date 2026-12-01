"""Dynamic XYZ tile rendering, strict expression evaluation, hillshade, preview, and point query."""

from __future__ import annotations

import ast
import contextlib
import io
import math
import os
import re
import struct
import threading
import warnings
import weakref
import zlib
from collections import OrderedDict
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from functools import lru_cache
from pathlib import Path
from typing import Any, Literal, cast

import morecantile
import numexpr
import numpy as np
import rasterio
from cachetools import LRUCache
from PIL import Image
from pyproj import Transformer
from rasterio import windows
from rasterio.crs import CRS
from rasterio.dtypes import dtype_ranges
from rasterio.enums import ColorInterp, MaskFlags, Resampling
from rasterio.errors import (
    NotGeoreferencedWarning,
    RasterioError,
    RasterioIOError,
    WarpOperationError,
)
from rasterio.fill import fillnodata
from rasterio.io import DatasetReader
from rasterio.transform import Affine, from_bounds
from rasterio.vrt import WarpedVRT
from rasterio.warp import calculate_default_transform, reproject, transform_bounds
from rio_tiler.colormap import cmap as rio_cmap

from app.db import StoredLayerRecord
from app.schemas import CategoryItem, LayerDetail, PointQueryResponse, ResamplingMethod
from app.services.classifier import CVD_SAFE_PALETTE
from app.services.datum import reprojection_override_wkt

TILE_SIZE = 256
TileFormat = Literal["png", "webp"]
HILLSHADE_BUFFER = 2
MAX_EXPRESSION_LENGTH = 128
DEFAULT_TERRAIN_SIZE = 65
MIN_TERRAIN_SIZE = 17
MAX_TERRAIN_SIZE = 129
_TERRAIN_MAX_ZOOM = 24
_WEB_MERCATOR_CRS = CRS.from_epsg(3857)
_WGS84_CRS = CRS.from_epsg(4326)
_OVERVIEW_RATIO_TOLERANCE = 1.15
_MAX_THREAD_TRANSFORMERS = 64
_PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
_PNG_IEND = b"\x00\x00\x00\x00IEND\xaeB`\x82"
_FAST_EXPR_DTYPES = frozenset(
    {
        np.dtype("uint8"),
        np.dtype("int8"),
        np.dtype("uint16"),
        np.dtype("int16"),
        np.dtype("float32"),
    }
)
_PIL_RESAMPLE_MAP: dict[ResamplingMethod, Image.Resampling] = {
    "nearest": Image.Resampling.NEAREST,
    "bilinear": Image.Resampling.BILINEAR,
    "cubic": Image.Resampling.BICUBIC,
}

_TOKEN_RE = re.compile(r"\s*(?:(b[1-9][0-9]*)|(\d+(?:\.\d*)?|\.\d+)|([+\-*/()]))\s*")
_BAND_NAME_RE = re.compile(r"^b([1-9][0-9]*)$")
_ALLOWED_AST_NODES = (
    ast.Expression,
    ast.BinOp,
    ast.UnaryOp,
    ast.Name,
    ast.Load,
    ast.Constant,
    ast.Add,
    ast.Sub,
    ast.Mult,
    ast.Div,
    ast.UAdd,
    ast.USub,
)


@lru_cache(maxsize=256)
def _validate_expression_cached(expression: str, max_bands: int) -> tuple[str, tuple[int, ...]]:
    """Validate an arithmetic band expression using strict token and AST whitelists."""
    cleaned = expression.strip()
    if not cleaned:
        raise ValueError("Expression must not be empty.")
    if len(cleaned) > MAX_EXPRESSION_LENGTH:
        raise ValueError(
            f"Expression exceeds maximum length of {MAX_EXPRESSION_LENGTH} characters."
        )
    if "**" in cleaned or "//" in cleaned:
        raise ValueError("Exponentiation and floor-division operators are not allowed.")

    pos = 0
    while pos < len(cleaned):
        match = _TOKEN_RE.match(cleaned, pos)
        if match is None or match.end() == pos:
            raise ValueError(f"Disallowed token in expression near '{cleaned[pos : pos + 12]}'.")
        pos = match.end()

    try:
        tree = ast.parse(cleaned, mode="eval")
    except SyntaxError as exc:
        raise ValueError(f"Invalid arithmetic expression syntax: {exc.msg}.") from exc

    referenced_bands: set[int] = set()
    for node in ast.walk(tree):
        if not isinstance(node, _ALLOWED_AST_NODES):
            raise ValueError(f"Disallowed expression construct: {type(node).__name__}.")
        if isinstance(node, ast.Name):
            band_match = _BAND_NAME_RE.match(node.id)
            if band_match is None:
                raise ValueError(f"Invalid identifier '{node.id}'; only b1..b{max_bands} allowed.")
            band_idx = int(band_match.group(1))
            if band_idx < 1 or band_idx > max_bands:
                raise ValueError(
                    f"Band index b{band_idx} is out of range for {max_bands}-band raster."
                )
            referenced_bands.add(band_idx)
        elif isinstance(node, ast.Constant):
            if isinstance(node.value, bool) or not isinstance(node.value, int | float):
                raise ValueError("Only numeric constants are permitted in expressions.")
            if not math.isfinite(float(node.value)):
                raise ValueError("Non-finite numeric constants are not permitted.")

    if not referenced_bands:
        raise ValueError("Expression must reference at least one band (e.g. b1).")

    return cleaned, tuple(sorted(referenced_bands))


def validate_expression(expression: str, max_bands: int) -> tuple[str, list[int]]:
    """Validate an arithmetic band expression using strict token and AST whitelists."""
    cleaned, bands = _validate_expression_cached(expression, max_bands)
    return cleaned, list(bands)


def evaluate_expression(expression: str, band_arrays: dict[int, np.ndarray]) -> np.ndarray:
    """Evaluate a pre-validated band expression safely with numexpr."""
    eval_dtype = (
        np.float32
        if band_arrays and all(arr.dtype in _FAST_EXPR_DTYPES for arr in band_arrays.values())
        else np.float64
    )
    local_dict: dict[str, np.ndarray] = {
        f"b{idx}": np.asarray(arr, dtype=eval_dtype) for idx, arr in band_arrays.items()
    }
    try:
        with np.errstate(divide="ignore", invalid="ignore"):
            result = numexpr.evaluate(expression, local_dict=local_dict, global_dict={})
    except ZeroDivisionError:
        first_arr = next(iter(band_arrays.values()))
        return np.full(first_arr.shape, np.nan, dtype=np.float32)
    except (NotImplementedError, RuntimeError) as exc:
        raise ValueError("Expression is too complex to evaluate.") from exc
    return np.asarray(result, dtype=np.float32)


@lru_cache(maxsize=256)
def _parse_bidx_cached(bidx_str: str, max_bands: int) -> tuple[int, ...]:
    """Parse comma-separated 1-based band indices (1 or 3 bands)."""
    parts = [p.strip() for p in bidx_str.split(",") if p.strip()]
    if len(parts) not in (1, 3):
        raise ValueError("bidx must specify either 1 band or 3 comma-separated bands.")
    result: list[int] = []
    for part in parts:
        try:
            idx = int(part)
        except ValueError as exc:
            raise ValueError(f"Invalid band index '{part}'.") from exc
        if idx < 1 or idx > max_bands:
            raise ValueError(f"Band index {idx} is out of range (1..{max_bands}).")
        result.append(idx)
    return tuple(result)


def parse_bidx(bidx_str: str, max_bands: int) -> list[int]:
    """Parse comma-separated 1-based band indices (1 or 3 bands)."""
    return list(_parse_bidx_cached(bidx_str, max_bands))


@lru_cache(maxsize=256)
def _parse_rescale_cached(rescale_str: str, expected_bands: int) -> tuple[tuple[float, float], ...]:
    """Parse semicolon-separated 'min,max' rescale pairs."""
    groups = [g.strip() for g in rescale_str.split(";") if g.strip()]
    if not groups:
        raise ValueError("Empty rescale parameter.")
    pairs: list[tuple[float, float]] = []
    for group in groups:
        bounds = [b.strip() for b in group.split(",")]
        if len(bounds) != 2:
            raise ValueError(f"Invalid rescale pair '{group}'; expected 'min,max'.")
        try:
            lo = float(bounds[0])
            hi = float(bounds[1])
        except ValueError as exc:
            raise ValueError(f"Non-numeric rescale pair '{group}'.") from exc
        if not (math.isfinite(lo) and math.isfinite(hi)):
            raise ValueError(f"Non-finite rescale bounds in '{group}'.")
        pairs.append((lo, hi))

    if len(pairs) == 1 and expected_bands > 1:
        return tuple(pairs * expected_bands)
    if len(pairs) != expected_bands:
        raise ValueError(
            f"Rescale expected {expected_bands} pair(s) (or 1 shared pair), got {len(pairs)}."
        )
    return tuple(pairs)


def parse_rescale(rescale_str: str, expected_bands: int) -> list[tuple[float, float]]:
    """Parse semicolon-separated 'min,max' rescale pairs."""
    return list(_parse_rescale_cached(rescale_str, expected_bands))


@lru_cache(maxsize=32)
def get_colormap_lut(colormap_name: str) -> np.ndarray:
    """Return a (256, 4) uint8 RGBA lookup table for a named rio-tiler colormap."""
    normalized = colormap_name.strip().lower()
    if normalized == "greys":
        normalized = "gray"
    try:
        cmap_data = rio_cmap.get(normalized)
    except Exception as exc:
        raise ValueError(f"Unknown colormap '{colormap_name}'.") from exc

    if not isinstance(cmap_data, dict):
        raise ValueError(f"Unsupported colormap format for '{colormap_name}'.")

    lut = np.zeros((256, 4), dtype=np.uint8)
    for idx in range(256):
        rgba = cmap_data.get(idx, (0, 0, 0, 255))
        lut[idx] = (int(rgba[0]), int(rgba[1]), int(rgba[2]), int(rgba[3]))
    return lut


@lru_cache(maxsize=32)
def get_hillshade_colormap_lut(colormap_name: str) -> np.ndarray:
    """Return a read-only (256, 256, 4) uint8 LUT indexed by [color_idx, shade_u8]."""
    lut = get_colormap_lut(colormap_name)
    shade_steps = np.arange(256, dtype=np.float32) / np.float32(255.0)
    shade_factors = (np.float32(0.35) + np.float32(0.90) * shade_steps)[None, :, None]
    lut_2d = np.empty((256, 256, 4), dtype=np.uint8)
    lit_rgb = np.clip(lut[:, None, :3].astype(np.float32) * shade_factors, 0.0, 255.0)
    lut_2d[..., :3] = lit_rgb.astype(np.uint8)
    lut_2d[..., 3] = lut[:, None, 3]
    lut_2d.flags.writeable = False
    return lut_2d


@lru_cache(maxsize=1)
def transparent_tile_png() -> bytes:
    """Generate and cache a 256x256 fully transparent RGBA PNG tile."""
    return _encode_rgba_png(np.zeros((TILE_SIZE, TILE_SIZE, 4), dtype=np.uint8), compress_level=1)


@lru_cache(maxsize=1)
def transparent_tile_webp() -> bytes:
    """Generate and cache a 256x256 fully transparent RGBA WebP tile."""
    return _encode_rgba_webp(np.zeros((TILE_SIZE, TILE_SIZE, 4), dtype=np.uint8), quality=82)


def _transparent_tile(tile_format: TileFormat) -> bytes:
    return transparent_tile_webp() if tile_format == "webp" else transparent_tile_png()


def _hex_to_rgba(hex_color: str) -> tuple[int, int, int, int]:
    cleaned = hex_color.strip().lstrip("#")
    if len(cleaned) == 6:
        return (
            int(cleaned[0:2], 16),
            int(cleaned[2:4], 16),
            int(cleaned[4:6], 16),
            255,
        )
    return (128, 128, 128, 255)


_CVD_PALETTE_RGBA: np.ndarray = np.array(
    [_hex_to_rgba(c) for c in CVD_SAFE_PALETTE], dtype=np.uint8
)


@lru_cache(maxsize=64)
def _build_category_lut_256(cat_items: tuple[tuple[int, str], ...]) -> np.ndarray:
    lut = _CVD_PALETTE_RGBA[np.arange(256) % len(_CVD_PALETTE_RGBA)].copy()
    for val, color_hex in cat_items:
        if 0 <= val < 256:
            lut[val] = _hex_to_rgba(color_hex)
    lut.flags.writeable = False
    return lut


def _png_chunk(tag: bytes, data: bytes) -> bytes:
    crc = zlib.crc32(tag + data) & 0xFFFFFFFF
    return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", crc)


def _encode_rgba_png(rgba: np.ndarray, compress_level: int = 1) -> bytes:
    """Encode an (H, W, 4) uint8 RGBA array as a PNG using vectorized filtering and zlib."""
    arr = np.ascontiguousarray(rgba, dtype=np.uint8)
    h, w, _ = arr.shape
    raw = arr.reshape(h, w * 4)
    buf = np.empty((h, w * 4 + 1), dtype=np.uint8)
    if compress_level <= 0:
        buf[:, 0] = 0
        buf[:, 1:] = raw
        compressed = zlib.compress(memoryview(buf), 0)
    else:
        buf[:, 0] = 2  # PNG Up filter
        buf[0, 1:] = raw[0]
        if h > 1:
            np.subtract(raw[1:], raw[:-1], out=buf[1:, 1:])
        strategy = zlib.Z_RLE if compress_level == 1 else zlib.Z_DEFAULT_STRATEGY
        compressor = zlib.compressobj(
            level=compress_level,
            method=zlib.DEFLATED,
            wbits=15,
            memLevel=9,
            strategy=strategy,
        )
        compressed = compressor.compress(memoryview(buf)) + compressor.flush()
    ihdr = struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0)
    return _PNG_SIGNATURE + _png_chunk(b"IHDR", ihdr) + _png_chunk(b"IDAT", compressed) + _PNG_IEND


def _encode_rgba_webp(rgba: np.ndarray, quality: int = 82) -> bytes:
    """Encode an (H, W, 4) uint8 RGBA array as WebP."""
    arr = np.ascontiguousarray(rgba, dtype=np.uint8)
    buf = io.BytesIO()
    Image.fromarray(arr, mode="RGBA").save(buf, format="WEBP", quality=quality, method=0)
    return buf.getvalue()


def _rescale_channel_to_u8(
    arr: np.ndarray,
    lo: float,
    hi: float,
) -> np.ndarray:
    span = hi - lo
    if abs(span) < 1e-12:
        return np.where(arr > lo, np.uint8(255), np.uint8(0))
    scaled = arr.astype(np.float32, copy=True)
    scaled -= np.float32(lo)
    scaled *= np.float32(255.0 / span)
    np.rint(scaled, out=scaled)
    np.clip(scaled, np.float32(0.0), np.float32(255.0), out=scaled)
    return scaled.astype(np.uint8)


def _default_single_rescale(detail: LayerDetail, band_idx: int) -> tuple[float, float]:
    for stat in detail.bands_stats:
        if stat.band_index == band_idx and stat.valid_percent > 0.0:
            lo, hi = stat.p2, stat.p98
            if hi <= lo:
                lo, hi = stat.min, stat.max
            if hi <= lo:
                hi = lo + 1.0
            return (lo, hi)
    return (0.0, 255.0 if detail.dtype == "uint8" else 1.0)


def _default_rgb_rescale(detail: LayerDetail, bidx: list[int]) -> list[tuple[float, float]]:
    stats_map = {s.band_index: s for s in detail.bands_stats}
    pairs: list[tuple[float, float]] = []
    for idx in bidx:
        stat = stats_map.get(idx)
        if stat is not None and stat.valid_percent > 0.0:
            lo, hi = stat.p2, stat.p98
            if hi <= lo:
                lo, hi = stat.min, stat.max
            if hi <= lo:
                hi = lo + 1.0
            pairs.append((lo, hi))
        else:
            pairs.append((0.0, 255.0 if detail.dtype == "uint8" else 65535.0))
    return pairs


def _compute_horn_hillshade_grid(
    elev_buf: np.ndarray,
    valid_buf: np.ndarray,
    buf: int,
    out_h: int,
    out_w: int,
    dx_m: float,
    dy_m: float,
    azimuth: float,
    altitude: float,
    z_factor: float,
) -> np.ndarray:
    """Compute metric Horn hillshade intensity in [0.0, 1.0] for an interior grid."""
    h_end = buf + out_h
    w_end = buf + out_w
    elev_f32 = elev_buf.astype(np.float32, copy=False)

    if bool(np.all(valid_buf)):
        a_px = elev_f32[buf - 1 : h_end - 1, buf - 1 : w_end - 1]
        b_px = elev_f32[buf - 1 : h_end - 1, buf:w_end]
        c_px = elev_f32[buf - 1 : h_end - 1, buf + 1 : w_end + 1]
        d_px = elev_f32[buf:h_end, buf - 1 : w_end - 1]
        f_px = elev_f32[buf:h_end, buf + 1 : w_end + 1]
        g_px = elev_f32[buf + 1 : h_end + 1, buf - 1 : w_end - 1]
        h_px = elev_f32[buf + 1 : h_end + 1, buf:w_end]
        i_px = elev_f32[buf + 1 : h_end + 1, buf + 1 : w_end + 1]
    else:
        elev = np.where(valid_buf, elev_f32, np.float32(0.0))
        center = elev[buf:h_end, buf:w_end]

        def _nbr(dy: int, dx: int) -> np.ndarray:
            ys = slice(buf + dy, h_end + dy)
            xs = slice(buf + dx, w_end + dx)
            return np.where(valid_buf[ys, xs], elev[ys, xs], center)

        a_px = _nbr(-1, -1)
        b_px = _nbr(-1, 0)
        c_px = _nbr(-1, 1)
        d_px = _nbr(0, -1)
        f_px = _nbr(0, 1)
        g_px = _nbr(1, -1)
        h_px = _nbr(1, 0)
        i_px = _nbr(1, 1)

    two = np.float32(2.0)
    inv_8dx = np.float32(z_factor / (8.0 * dx_m))
    inv_8dy = np.float32(z_factor / (8.0 * dy_m))
    dz_dx = ((c_px + two * f_px + i_px) - (a_px + two * d_px + g_px)) * inv_8dx
    dz_dy = ((g_px + two * h_px + i_px) - (a_px + two * b_px + c_px)) * inv_8dy

    az_rad = math.radians(azimuth)
    alt_rad = math.radians(altitude)
    cos_alt = math.cos(alt_rad)
    sx = np.float32(math.sin(az_rad) * cos_alt)
    sy = np.float32(math.cos(az_rad) * cos_alt)
    sz = np.float32(math.sin(alt_rad))

    norm = np.sqrt(dz_dx * dz_dx + dz_dy * dz_dy + np.float32(1.0))
    shade = (-dz_dx * sx + dz_dy * sy + sz) / norm
    np.clip(shade, np.float32(0.0), np.float32(1.0), out=shade)
    return shade


def _apply_hillshade_lighting(
    rgba: np.ndarray,
    shade: np.ndarray,
    valid_mask: np.ndarray,
) -> np.ndarray:
    """Modulate RGBA RGB channels with Horn hillshade intensity and preserve transparency."""
    lit = rgba[..., :3].astype(np.float32) * (0.35 + 0.90 * shade[..., None])
    rgba[..., :3] = np.clip(lit, 0.0, 255.0).astype(np.uint8)
    rgba[~valid_mask, 3] = 0
    return rgba


def compute_horn_hillshade(
    elev_buf: np.ndarray,
    valid_buf: np.ndarray,
    tile_x: int,
    tile_y: int,
    tile_z: int,
    azimuth: float,
    altitude: float,
    z_factor: float,
    tms: morecantile.TileMatrixSet,
) -> np.ndarray:
    """Compute metric Horn hillshade intensity in [0.0, 1.0] for interior 256x256 tile."""
    tile_obj = morecantile.Tile(x=tile_x, y=tile_y, z=tile_z)
    xy = tms.xy_bounds(tile_obj)
    ll = tms.bounds(tile_obj)
    lat_mid = 0.5 * (ll.bottom + ll.top)
    cos_lat = max(math.cos(math.radians(lat_mid)), 0.05)

    dx_m = max(((xy.right - xy.left) / float(TILE_SIZE)) * cos_lat, 1e-3)
    dy_m = max(((xy.top - xy.bottom) / float(TILE_SIZE)) * cos_lat, 1e-3)

    return _compute_horn_hillshade_grid(
        elev_buf=elev_buf,
        valid_buf=valid_buf,
        buf=HILLSHADE_BUFFER,
        out_h=TILE_SIZE,
        out_w=TILE_SIZE,
        dx_m=dx_m,
        dy_m=dy_m,
        azimuth=azimuth,
        altitude=altitude,
        z_factor=z_factor,
    )


def _apply_categories_rgba(
    band_arr: np.ndarray,
    valid_mask: np.ndarray,
    categories: list[CategoryItem] | None,
) -> np.ndarray:
    h, w = band_arr.shape
    if not np.any(valid_mask):
        return np.zeros((h, w, 4), dtype=np.uint8)
    if not categories:
        rgba = np.zeros((h, w, 4), dtype=np.uint8)
        valid_vals_f = band_arr[valid_mask]
        if valid_vals_f.dtype.kind == "f":
            valid_vals_f = valid_vals_f[np.isfinite(valid_vals_f)]
        if valid_vals_f.size == 0:
            return rgba
        vmin = float(np.min(valid_vals_f))
        vmax = float(np.max(valid_vals_f))
        safe_band = np.where(valid_mask, band_arr, vmin)
        u8 = _rescale_channel_to_u8(safe_band, vmin, vmax)
        rgba[..., 0] = u8
        rgba[..., 1] = u8
        rgba[..., 2] = u8
        rgba[..., 3] = np.where(valid_mask, 255, 0).astype(np.uint8)
        return rgba

    int_arr = np.rint(np.where(valid_mask, band_arr, 0.0)).astype(np.int64)
    valid_vals = int_arr[valid_mask]
    min_v = int(valid_vals.min())
    max_v = int(valid_vals.max())

    if min_v >= 0 and max_v < 256:
        lut = _build_category_lut_256(tuple((cat.value, cat.color_hex) for cat in categories))
        rgba = lut[np.where(valid_mask, int_arr, 0)]
        rgba[~valid_mask] = 0
        return rgba

    if min_v >= 0 and max_v < 65536:
        size = max_v + 1
        lut = _CVD_PALETTE_RGBA[np.arange(size) % len(_CVD_PALETTE_RGBA)].copy()
        for cat in categories:
            if 0 <= cat.value < size:
                lut[cat.value] = _hex_to_rgba(cat.color_hex)
        rgba = lut[np.where(valid_mask, int_arr, 0)]
        rgba[~valid_mask] = 0
        return rgba

    rgba = np.zeros((h, w, 4), dtype=np.uint8)
    assigned = np.zeros((h, w), dtype=bool)
    for cat in categories:
        mask = valid_mask & (int_arr == cat.value)
        if np.any(mask):
            rgba[mask] = _hex_to_rgba(cat.color_hex)
            assigned |= mask

    unassigned = valid_mask & (~assigned)
    if np.any(unassigned):
        for raw_val in np.unique(int_arr[unassigned]).tolist():
            val_int = int(raw_val)
            fallback_hex = CVD_SAFE_PALETTE[val_int % len(CVD_SAFE_PALETTE)]
            rgba[unassigned & (int_arr == val_int)] = _hex_to_rgba(fallback_hex)
    return rgba


def _split_lon_intervals(west: float, east: float) -> list[tuple[float, float]]:
    if west <= east:
        return [(west, east)]
    return [(west, 180.0), (-180.0, east)]


def _bounds_intersect(a: list[float], b: tuple[float, float, float, float]) -> bool:
    if a[3] <= b[1] or a[1] >= b[3]:
        return False
    for aw, ae in _split_lon_intervals(a[0], a[2]):
        for bw, be in _split_lon_intervals(b[0], b[2]):
            if not (ae <= bw or aw >= be):
                return True
    return False


def _crs_override(detail: LayerDetail) -> str | None:
    return reprojection_override_wkt(detail.datum_shift, detail.crs_wkt)


_PreviewKey = tuple[str, str, int, tuple[float, ...] | None]


def _georef_key(detail: LayerDetail) -> tuple[float, ...] | None:
    """Datum part of every render cache key.

    A request that read the layer row before a rescan re-inspected the file can finish after the
    generation bump; keying on the shift keeps its old-datum output from being served under the
    new datum.
    """
    shift = detail.datum_shift
    return tuple(shift.towgs84) if shift is not None and shift.towgs84 is not None else None


def _geographic_tile_bounds(z: int, x: int, y: int) -> tuple[float, float, float, float]:
    """Compute (west, south, east, north) WGS84 bounds for a GeographicTilingScheme tile."""
    if z < 0 or z > _TERRAIN_MAX_ZOOM:
        raise ValueError(f"Invalid terrain zoom level z={z}; expected 0..{_TERRAIN_MAX_ZOOM}.")
    x_tiles = 2 << z
    y_tiles = 1 << z
    if x < 0 or x >= x_tiles or y < 0 or y >= y_tiles:
        raise ValueError(f"Invalid terrain tile coordinates z={z}, x={x}, y={y}.")
    tile_w = 360.0 / x_tiles
    tile_h = 180.0 / y_tiles
    west = -180.0 + x * tile_w
    east = -180.0 + (x + 1) * tile_w
    north = 90.0 - y * tile_h
    south = 90.0 - (y + 1) * tile_h
    return (west, south, east, north)


def _dem_floor(detail: LayerDetail) -> float:
    """Lowest valid DEM height: the fallback that keeps edges and holes from dropping to 0."""
    stats = detail.bands_stats[0] if detail.bands_stats else None
    if stats is not None and stats.valid_percent > 0 and math.isfinite(stats.min):
        return float(stats.min)
    return 0.0


TERRAIN_FEATHER_M = 40.0


def _fill_terrain_gaps(
    raw: np.ndarray, valid: np.ndarray, floor: float, pixel_m: float
) -> np.ndarray:
    """Heights without nodata and without walls.

    Every vertex without data (a hole, the nodata collar of a rotated or ragged DEM, or a point
    outside it) takes the nearest valid height and slopes down to the DEM floor over
    ``TERRAIN_FEATHER_M``, so the relief meets the flat floor tiles around it without a step.
    """
    size = raw.shape[0]
    base = np.where(valid, raw, np.float32(floor)).astype("float32")
    if not valid.any():
        return np.full(raw.shape, np.float32(floor), dtype="<f4")
    nearest = fillnodata(base.copy(), mask=valid.astype("uint8"), max_search_distance=2 * size)
    steps = max(2, int(round(TERRAIN_FEATHER_M / max(pixel_m, 1e-6))))
    dist = np.full(raw.shape, np.inf, dtype="float32")
    dist[valid] = 0.0
    reached = valid.copy()
    front = valid.copy()
    for k in range(1, steps + 1):
        grown = front.copy()
        grown[1:, :] |= front[:-1, :]
        grown[:-1, :] |= front[1:, :]
        grown[:, 1:] |= front[:, :-1]
        grown[:, :-1] |= front[:, 1:]
        new = grown & ~reached
        if not new.any():
            break
        dist[new] = k
        reached |= new
        front = new
    weight = np.clip(1.0 - dist / steps, 0.0, 1.0)
    weight[~np.isfinite(dist)] = 0.0
    heights = np.where(valid, raw, floor + (nearest - floor) * weight)
    heights[~np.isfinite(heights)] = np.float32(floor)
    return heights.astype("<f4")


@lru_cache(maxsize=32)
def _flat_terrain_bytes(size: int, fill: float) -> bytes:
    """Generate and cache a flat (size, size) little-endian float32 heightmap."""
    return np.full((size, size), fill, dtype="<f4").tobytes()


def _active_path(record: StoredLayerRecord) -> Path:
    if record.cog_path is not None and record.cog_path.exists():
        return record.cog_path
    if record.source_path.exists():
        return record.source_path
    raise FileNotFoundError(f"Raster file not found for layer {record.detail.id}.")


def _read_transparent_palette_values(ds: DatasetReader, band_idx: int) -> frozenset[int]:
    try:
        cmap_raw = ds.colormap(band_idx)
    except ValueError:
        return frozenset()
    if not cmap_raw:
        return frozenset()
    return frozenset(int(k) for k, rgba in cmap_raw.items() if len(rgba) > 3 and int(rgba[3]) == 0)


def _apply_transparent_palette_mask(
    band_arr: np.ndarray,
    valid_mask: np.ndarray,
    transparent_vals: frozenset[int],
) -> np.ndarray:
    if not transparent_vals or not np.any(valid_mask):
        return valid_mask
    safe_int = np.rint(np.where(valid_mask, band_arr, 0.0)).astype(np.int64)
    return valid_mask & (~np.isin(safe_int, list(transparent_vals)))


def _extract_array_and_valid(
    masked_arr: np.ma.MaskedArray,
    shifted_alpha_present: bool,
    resampling: ResamplingMethod = "bilinear",
) -> tuple[np.ndarray, np.ndarray]:
    """Extract raw ndarray data and a combined 2D boolean validity mask."""
    raw = np.asarray(masked_arr.data)
    if shifted_alpha_present:
        data = raw[:-1]
        alpha_band = raw[-1]
        if resampling == "nearest":
            alpha_valid = alpha_band > 0
        elif alpha_band.dtype == np.uint16:
            alpha_valid = alpha_band >= 65535
        elif alpha_band.dtype == np.uint8:
            alpha_valid = alpha_band >= 255
        elif alpha_band.dtype == np.int16:
            alpha_valid = alpha_band >= 32767
        else:
            alpha_valid = alpha_band > 0
        valid = alpha_valid & np.all(np.isfinite(data), axis=0)
        return data, valid

    mask_arr = np.ma.getmaskarray(masked_arr)
    valid = (~np.any(mask_arr, axis=0)) & np.all(np.isfinite(raw), axis=0)
    return raw, valid


def _select_overview_level(
    overviews: tuple[int, ...],
    ratio: float,
    tolerance: float = _OVERVIEW_RATIO_TOLERANCE,
) -> int:
    """Select the coarsest overview index whose decimation factor <= ratio * tolerance."""
    if not overviews or ratio <= 1.0:
        return -1
    limit = ratio * tolerance
    chosen = -1
    for idx, factor in enumerate(overviews):
        if factor <= limit:
            chosen = idx
        else:
            break
    return chosen


def _fit_max_size(height: float, width: float, max_size: int) -> tuple[int, int]:
    """Match rio-tiler output_size aspect-preserving scaling."""
    out_h = max(1, int(round(height)))
    out_w = max(1, int(round(width)))
    if max(out_h, out_w) > max_size:
        if out_h >= out_w:
            out_w = max(1, int(round(out_w * (max_size / float(out_h)))))
            out_h = max_size
        else:
            out_h = max(1, int(round(out_h * (max_size / float(out_w)))))
            out_w = max_size
    return out_h, out_w


def _matches_nodata(arr: np.ndarray, nodata: float) -> np.ndarray:
    """Return a boolean mask where elements match nodata (with float32 tolerance)."""
    if arr.dtype == np.float32:
        return np.asarray(
            np.isclose(arr, np.float32(nodata), rtol=1e-6, atol=1e-5),
            dtype=bool,
        )
    return np.asarray(arr == nodata, dtype=bool)


def _normalize_nodata_for_dtype(nodata: float | None, dtype_str: str) -> float | None:
    """Ignore out-of-range or fractional nodata sentinels on integer rasters and round float32."""
    if nodata is None:
        return None
    dt = np.dtype(dtype_str)
    if dt.kind in ("i", "u"):
        if not math.isfinite(nodata) or nodata != math.trunc(nodata):
            return None
        iinfo = np.iinfo(dt)
        if not (iinfo.min <= int(nodata) <= iinfo.max):
            return None
    elif dt == np.dtype("float32") and math.isfinite(nodata):
        with np.errstate(over="ignore"):
            nd_f32 = float(np.asarray(nodata, dtype=np.float32).item())
        return nd_f32 if math.isfinite(nd_f32) else None
    return nodata


@dataclass
class _ThreadDatasetState:
    """Per-thread GDAL dataset cache with lease counter for safe cross-thread close."""

    lock: threading.Lock = field(default_factory=threading.Lock)
    datasets: OrderedDict[tuple[int, str, str, int, int], DatasetReader] = field(
        default_factory=OrderedDict
    )
    in_use: int = 0


@dataclass(frozen=True)
class _DatasetMeta:
    """Thread-safe immutable raster metadata cached per active file path."""

    crs: CRS | None
    crs_wkt: str
    is_web_mercator: bool
    width: int
    height: int
    transform: Affine
    bounds: tuple[float, float, float, float]
    overviews: tuple[int, ...]
    native_res_3857: float
    colorinterp: tuple[ColorInterp, ...]
    dtypes: tuple[str, ...]
    nodata: float | None
    nodatavals: tuple[float | None, ...]
    has_per_dataset_mask: bool
    has_internal_mask: bool
    transparent_palette_values: dict[int, frozenset[int]]


@dataclass(frozen=True)
class _PreparedTileRequest:
    """Validated and resolved parameters for tile cache lookup or rendering."""

    record: StoredLayerRecord
    detail: LayerDetail
    z: int
    x: int
    y: int
    eff_bidx: list[int]
    eff_expr: str | None
    expr_bands: list[int]
    eff_rescale: list[tuple[float, float]] | None
    eff_colormap: str | None
    eff_hillshade: bool
    azimuth: float
    altitude: float
    z_factor: float
    eff_resampling: ResamplingMethod
    eff_nodata: float | None
    culled_transparent: bool
    cache_key: tuple[Any, ...]
    tile_format: TileFormat = "png"


@dataclass(frozen=True)
class _PreparedTerrainRequest:
    """Validated and resolved parameters for terrain heightmap cache lookup or rendering."""

    record: StoredLayerRecord
    detail: LayerDetail
    z: int
    x: int
    y: int
    west: float
    south: float
    east: float
    north: float
    dx: float
    dy: float
    size: int
    resampling: ResamplingMethod
    nodata: float | None
    fill: float
    floor: float
    explicit_fill: bool
    oob_flat: bool
    cache_key: tuple[Any, ...]


class TileService:
    """Thread-safe dynamic tile, preview, and point inspection service."""

    def __init__(
        self,
        cache_size: int = 512,
        raw_cache_size: int | None = None,
        png_compress_level: int = 1,
        max_open_datasets: int = 12,
        max_workers: int | None = None,
        tile_cache_max_bytes: int | None = None,
        raw_cache_max_bytes: int | None = None,
        terrain_cache_max_bytes: int | None = None,
    ) -> None:
        self._tms = morecantile.tms.get("WebMercatorQuad")
        if tile_cache_max_bytes is not None:
            self._cache: LRUCache[tuple[Any, ...], bytes] = LRUCache(
                maxsize=max(tile_cache_max_bytes, 0),
                getsizeof=len,
            )
        else:
            self._cache = LRUCache(maxsize=max(cache_size, 1))

        eff_raw_size = (
            raw_cache_size if raw_cache_size is not None else min(max(cache_size // 2, 32), 256)
        )
        if raw_cache_max_bytes is not None:
            self._raw_cache: LRUCache[tuple[Any, ...], tuple[np.ndarray, np.ndarray]] = LRUCache(
                maxsize=max(raw_cache_max_bytes, 0),
                getsizeof=lambda v: int(v[0].nbytes + v[1].nbytes),
            )
        else:
            self._raw_cache = LRUCache(maxsize=max(eff_raw_size, 1))

        self._preview_cache: LRUCache[_PreviewKey, bytes] = LRUCache(maxsize=128)
        if terrain_cache_max_bytes is not None:
            self._terrain_cache: LRUCache[tuple[Any, ...], tuple[bytes, bool]] = LRUCache(
                maxsize=max(terrain_cache_max_bytes, 0),
                getsizeof=lambda v: len(v[0]) + 64,
            )
        else:
            self._terrain_cache = LRUCache(maxsize=max(cache_size, 1))

        self._meta_cache: LRUCache[tuple[int, str, str, int, str | None], _DatasetMeta] = LRUCache(
            maxsize=256
        )
        self._cache_enabled = cache_size > 0
        self._tile_cache_enabled = self._cache_enabled and (
            tile_cache_max_bytes is None or tile_cache_max_bytes > 0
        )
        self._raw_cache_enabled = self._cache_enabled and (
            raw_cache_max_bytes is None or raw_cache_max_bytes > 0
        )
        self._terrain_cache_enabled = self._cache_enabled and (
            terrain_cache_max_bytes is None or terrain_cache_max_bytes > 0
        )
        self._png_compress_level = png_compress_level
        self._max_open_datasets = max(max_open_datasets, 4)
        eff_workers = max(1, max_workers or min(8, max(2, os.cpu_count() or 4)))
        self._executor = ThreadPoolExecutor(
            max_workers=eff_workers,
            thread_name_prefix="tile-worker",
        )
        self._lock = threading.Lock()
        self._layer_generations: dict[str, int] = {}
        self._inflight_tiles: dict[tuple[Any, ...], threading.Event] = {}
        self._inflight_previews: dict[_PreviewKey, threading.Event] = {}
        self._inflight_terrain: dict[tuple[Any, ...], threading.Event] = {}
        self._close_epoch = 0
        self._thread_states: list[_ThreadDatasetState] = []
        self._local = threading.local()

    @property
    def executor(self) -> ThreadPoolExecutor:
        """Return the dedicated bounded thread pool executor for blocking raster operations."""
        return self._executor

    @staticmethod
    def _cache_put(cache: LRUCache[Any, Any], key: Any, value: Any) -> None:
        """Insert into an LRUCache only when the item fits within maxsize."""
        if cache.getsizeof(value) <= cache.maxsize:
            cache[key] = value

    def _retire_thread_state(self, state: _ThreadDatasetState) -> None:
        with self._lock, contextlib.suppress(ValueError):
            self._thread_states.remove(state)
        to_close: list[DatasetReader] = []
        with state.lock:
            if state.datasets:
                to_close = list(state.datasets.values())
                state.datasets.clear()
        for ds in to_close:
            with contextlib.suppress(Exception):
                ds.close()

    def _thread_state(self) -> _ThreadDatasetState:
        state = getattr(self._local, "dataset_state", None)
        if state is None:
            state = _ThreadDatasetState()
            self._local.dataset_state = state
            self._local.datasets = state.datasets
            with self._lock:
                self._thread_states.append(state)
            weakref.finalize(threading.current_thread(), self._retire_thread_state, state)
        return cast(_ThreadDatasetState, state)

    def _thread_datasets(self) -> OrderedDict[tuple[int, str, str, int, int], DatasetReader]:
        return self._thread_state().datasets

    @contextlib.contextmanager
    def _dataset_lease(self) -> Iterator[None]:
        state = self._thread_state()
        with state.lock:
            state.in_use += 1
        try:
            yield
        finally:
            with state.lock:
                state.in_use -= 1
                should_purge = state.in_use == 0 and bool(state.datasets)
            if should_purge:
                self._purge_stale_for_state(state)

    def _thread_transformers(self) -> OrderedDict[str, Transformer]:
        transformers = getattr(self._local, "transformers", None)
        if transformers is None:
            transformers = OrderedDict()
            self._local.transformers = transformers
        return cast(OrderedDict[str, Transformer], transformers)

    def _thread_3857_transformers(self) -> OrderedDict[str, Transformer]:
        transformers = getattr(self._local, "transformers_3857", None)
        if transformers is None:
            transformers = OrderedDict()
            self._local.transformers_3857 = transformers
        return cast(OrderedDict[str, Transformer], transformers)

    def _get_transformer(self, crs_wkt: str) -> Transformer:
        transformers = self._thread_transformers()
        cached = transformers.get(crs_wkt)
        if cached is not None:
            transformers.move_to_end(crs_wkt)
            return cached
        tr = Transformer.from_crs(_WGS84_CRS, CRS.from_wkt(crs_wkt), always_xy=True)
        transformers[crs_wkt] = tr
        if len(transformers) > _MAX_THREAD_TRANSFORMERS:
            transformers.popitem(last=False)
        return tr

    def _get_3857_to_src_transformer(self, crs_wkt: str) -> Transformer:
        transformers = self._thread_3857_transformers()
        cached = transformers.get(crs_wkt)
        if cached is not None:
            transformers.move_to_end(crs_wkt)
            return cached
        tr = Transformer.from_crs(_WEB_MERCATOR_CRS, CRS.from_wkt(crs_wkt), always_xy=True)
        transformers[crs_wkt] = tr
        if len(transformers) > _MAX_THREAD_TRANSFORMERS:
            transformers.popitem(last=False)
        return tr

    def _current_generation_and_epoch(self, layer_id: str) -> tuple[int, int]:
        with self._lock:
            return self._layer_generations.get(layer_id, 0), self._close_epoch

    def _purge_stale_for_state(self, state: _ThreadDatasetState) -> None:
        with self._lock:
            epoch = self._close_epoch
            generations = dict(self._layer_generations)
        to_close: list[DatasetReader] = []
        with state.lock:
            if state.in_use > 0 or not state.datasets:
                return
            stale_keys = [
                k for k in state.datasets if k[0] != epoch or k[4] != generations.get(k[1], 0)
            ]
            for key in stale_keys:
                ds = state.datasets.pop(key, None)
                if ds is not None:
                    to_close.append(ds)
        for ds in to_close:
            with contextlib.suppress(Exception):
                ds.close()

    def _purge_stale_thread_datasets(self) -> None:
        state = getattr(self._local, "dataset_state", None)
        if state is not None:
            self._purge_stale_for_state(cast(_ThreadDatasetState, state))

    def _get_dataset(
        self,
        layer_id: str,
        path: Path,
        overview_level: int,
        generation: int,
        epoch: int,
    ) -> DatasetReader:
        state = self._thread_state()
        if state.in_use == 0:
            self._purge_stale_for_state(state)
        key = (epoch, layer_id, str(path), overview_level, generation)
        with state.lock:
            cached = state.datasets.get(key)
            if cached is not None and not cached.closed:
                state.datasets.move_to_end(key)
                return cached
            if cached is not None:
                state.datasets.pop(key, None)

        if overview_level >= 0:
            ds = rasterio.open(path, overview_level=overview_level)
        else:
            ds = rasterio.open(path)

        evicted_list: list[DatasetReader] = []
        with state.lock:
            state.datasets[key] = ds
            while len(state.datasets) > self._max_open_datasets:
                _, evicted = state.datasets.popitem(last=False)
                evicted_list.append(evicted)
        for evicted in evicted_list:
            with contextlib.suppress(Exception):
                evicted.close()
        return ds

    def _load_dataset_meta(
        self,
        layer_id: str,
        path: Path,
        generation: int,
        epoch: int,
        crs_override_wkt: str | None = None,
    ) -> _DatasetMeta:
        meta_key = (epoch, layer_id, str(path), generation, crs_override_wkt)
        with self._lock:
            cached = self._meta_cache.get(meta_key)
        if cached is not None:
            return cached

        ds = self._get_dataset(layer_id, path, -1, generation, epoch)
        # A datum shift chosen outside the file (Pulkovo defaults, or manual TOWGS84 kept in
        # older rows) replaces the file CRS for every reprojection: tiles, previews and point
        # queries.
        crs = CRS.from_wkt(crs_override_wkt) if crs_override_wkt else ds.crs
        crs_wkt = crs.to_wkt() if crs is not None else ""
        tr = ds.transform
        is_web_mercator = (
            crs is not None
            and crs == _WEB_MERCATOR_CRS
            and tr.b == 0.0
            and tr.d == 0.0
            and tr.a > 0.0
            and tr.e < 0.0
        )
        bounds = (
            float(ds.bounds.left),
            float(ds.bounds.bottom),
            float(ds.bounds.right),
            float(ds.bounds.top),
        )
        overviews = tuple(int(f) for f in ds.overviews(1)) if ds.count >= 1 else ()
        if is_web_mercator:
            tr = ds.transform
            native_res_3857 = max(math.hypot(tr.a, tr.b), math.hypot(tr.d, tr.e), 1e-9)
        elif crs is not None:
            try:
                tr3857, _, _ = calculate_default_transform(
                    crs, _WEB_MERCATOR_CRS, ds.width, ds.height, *bounds
                )
                native_res_3857 = max(abs(float(tr3857.a)), abs(float(tr3857.e)), 1e-9)
            except RasterioError:
                try:
                    w84, s84, e84, n84 = transform_bounds(crs, _WGS84_CRS, *bounds, densify_pts=21)
                    s84_c = max(-85.05, min(85.05, s84))
                    n84_c = max(-85.05, min(85.05, n84))
                    if s84_c < n84_c and w84 < e84:
                        tr3857, _, _ = calculate_default_transform(
                            _WGS84_CRS,
                            _WEB_MERCATOR_CRS,
                            ds.width,
                            ds.height,
                            w84,
                            s84_c,
                            e84,
                            n84_c,
                        )
                        native_res_3857 = max(abs(float(tr3857.a)), abs(float(tr3857.e)), 1e-9)
                    else:
                        native_res_3857 = 1.0
                except RasterioError:
                    native_res_3857 = 1.0
        else:
            native_res_3857 = 1.0

        has_per_dataset_mask = any(MaskFlags.per_dataset in flags for flags in ds.mask_flag_enums)
        has_internal_mask = any(
            MaskFlags.per_dataset in flags
            and MaskFlags.alpha not in flags
            and MaskFlags.nodata not in flags
            for flags in ds.mask_flag_enums
        )
        transparent_palette_values: dict[int, frozenset[int]] = {}
        if ds.count >= 1:
            tvals = _read_transparent_palette_values(ds, 1)
            if tvals:
                transparent_palette_values[1] = tvals

        meta = _DatasetMeta(
            crs=crs,
            crs_wkt=crs_wkt,
            is_web_mercator=is_web_mercator,
            width=int(ds.width),
            height=int(ds.height),
            transform=ds.transform,
            bounds=bounds,
            overviews=overviews,
            native_res_3857=native_res_3857,
            colorinterp=tuple(ds.colorinterp),
            dtypes=tuple(str(dt) for dt in ds.dtypes),
            nodata=float(ds.nodata) if ds.nodata is not None else None,
            nodatavals=tuple(float(v) if v is not None else None for v in ds.nodatavals),
            has_per_dataset_mask=has_per_dataset_mask,
            has_internal_mask=has_internal_mask,
            transparent_palette_values=transparent_palette_values,
        )
        with self._lock:
            self._meta_cache[meta_key] = meta
        return meta

    def invalidate_layer(self, layer_id: str) -> None:
        """Evict all cached tiles, previews, metadata, and bump generation for a layer."""
        with self._lock:
            self._layer_generations[layer_id] = self._layer_generations.get(layer_id, 0) + 1
            for cache in (
                self._cache,
                self._raw_cache,
                self._preview_cache,
                self._terrain_cache,
            ):
                keys = [k for k in cache if k[0] == layer_id]
                for key in keys:
                    cache.pop(key, None)
            meta_keys = [k for k in self._meta_cache if k[1] == layer_id]
            for key in meta_keys:
                self._meta_cache.pop(key, None)
            states = list(self._thread_states)

        for state in states:
            to_close: list[DatasetReader] = []
            with state.lock:
                if state.in_use == 0 and state.datasets:
                    stale_keys = [k for k in state.datasets if k[1] == layer_id]
                    for key in stale_keys:
                        ds = state.datasets.pop(key, None)
                        if ds is not None:
                            to_close.append(ds)
            for ds in to_close:
                with contextlib.suppress(Exception):
                    ds.close()

    def close(self) -> None:
        """Shut down worker pool, clear shared caches, and close cached GDAL dataset handles."""
        self._executor.shutdown(wait=True, cancel_futures=True)
        with self._lock:
            self._close_epoch += 1
            self._cache.clear()
            self._raw_cache.clear()
            self._preview_cache.clear()
            self._terrain_cache.clear()
            self._meta_cache.clear()
            states = list(self._thread_states)

        for state in states:
            to_close: list[DatasetReader] = []
            with state.lock:
                if state.in_use == 0 and state.datasets:
                    to_close = list(state.datasets.values())
                    state.datasets.clear()
            for ds in to_close:
                with contextlib.suppress(Exception):
                    ds.close()
        transformers = getattr(self._local, "transformers", None)
        if transformers:
            transformers.clear()
        transformers_3857 = getattr(self._local, "transformers_3857", None)
        if transformers_3857:
            transformers_3857.clear()

    def _render_single_band_rgba(
        self,
        band_data: np.ndarray,
        valid_mask: np.ndarray,
        rescale_pair: tuple[float, float],
        colormap_name: str | None,
    ) -> np.ndarray:
        h, w = band_data.shape
        all_valid = bool(valid_mask.all())
        if not all_valid and not np.any(valid_mask):
            return np.zeros((h, w, 4), dtype=np.uint8)

        safe_data = band_data if all_valid else np.where(valid_mask, band_data, rescale_pair[0])
        u8 = _rescale_channel_to_u8(safe_data, rescale_pair[0], rescale_pair[1])
        if colormap_name is not None:
            lut = get_colormap_lut(colormap_name)
            rgba = cast(np.ndarray, lut[u8])
        else:
            rgba = np.empty((h, w, 4), dtype=np.uint8)
            rgba[..., 0] = u8
            rgba[..., 1] = u8
            rgba[..., 2] = u8
            rgba[..., 3] = 255
        if not all_valid:
            rgba[~valid_mask, 3] = 0
        return rgba

    def _render_hillshade_rgba(
        self,
        band_data: np.ndarray,
        valid_mask: np.ndarray,
        shade: np.ndarray,
        rescale_pair: tuple[float, float],
        colormap_name: str,
    ) -> np.ndarray:
        h, w = band_data.shape
        all_valid = bool(valid_mask.all())
        if not all_valid and not np.any(valid_mask):
            return np.zeros((h, w, 4), dtype=np.uint8)

        safe_data = band_data if all_valid else np.where(valid_mask, band_data, rescale_pair[0])
        u8 = _rescale_channel_to_u8(safe_data, rescale_pair[0], rescale_pair[1])
        shade_u8 = np.rint(shade * np.float32(255.0)).astype(np.uint8)
        rgba = cast(np.ndarray, get_hillshade_colormap_lut(colormap_name)[u8, shade_u8])
        if not all_valid:
            rgba[~valid_mask, 3] = 0
        return rgba

    def _render_rgb_rgba(
        self,
        rgb_data: np.ndarray,
        valid_mask: np.ndarray,
        dtype: str,
        rescale_pairs: list[tuple[float, float]] | None,
    ) -> np.ndarray:
        _, h, w = rgb_data.shape
        all_valid = bool(valid_mask.all())
        if not all_valid and not np.any(valid_mask):
            return np.zeros((h, w, 4), dtype=np.uint8)

        rgba = np.empty((h, w, 4), dtype=np.uint8)
        if dtype == "uint8" and rescale_pairs is None:
            if rgb_data.dtype == np.uint8:
                rgba[..., :3] = np.transpose(rgb_data, (1, 2, 0))
            else:
                for ch in range(3):
                    rgba[..., ch] = np.clip(rgb_data[ch], 0, 255).astype(np.uint8)
        else:
            effective_pairs = rescale_pairs or [(0.0, 255.0)] * 3
            for ch in range(3):
                lo, hi = effective_pairs[ch]
                safe_ch = rgb_data[ch] if all_valid else np.where(valid_mask, rgb_data[ch], lo)
                rgba[..., ch] = _rescale_channel_to_u8(safe_ch, lo, hi)
        if all_valid:
            rgba[..., 3] = 255
        else:
            rgba[..., 3] = np.where(valid_mask, np.uint8(255), np.uint8(0))
        return rgba

    def prepare_tile_request(
        self,
        *,
        record: StoredLayerRecord,
        z: int,
        x: int,
        y: int,
        bidx: str | None = None,
        expression: str | None = None,
        rescale: str | None = None,
        colormap: str | None = None,
        hillshade: bool | None = None,
        azimuth: float = 315.0,
        altitude: float = 45.0,
        z_factor: float = 1.0,
        resampling: ResamplingMethod | None = None,
        nodata: float | None = None,
        tile_format: TileFormat = "png",
    ) -> _PreparedTileRequest:
        """Validate and resolve tile rendering parameters once per request."""
        detail = record.detail
        defaults = detail.default_render_params
        eff_expr: str | None = None
        expr_bands: list[int] = []
        eff_bidx: list[int] = []

        if expression is not None and expression.strip():
            eff_expr, expr_bands = validate_expression(expression, detail.band_count)
        elif bidx is not None and bidx.strip():
            eff_bidx = parse_bidx(bidx, detail.band_count)
        elif defaults.expression:
            eff_expr, expr_bands = validate_expression(defaults.expression, detail.band_count)
        elif defaults.bidx:
            eff_bidx = list(defaults.bidx)
        else:
            eff_bidx = (
                detail.data_bands[:3] if len(detail.data_bands) >= 3 else [detail.data_bands[0]]
            )

        is_single_output = eff_expr is not None or len(eff_bidx) == 1
        expected_rescale_count = 1 if is_single_output else 3

        eff_rescale: list[tuple[float, float]] | None = None
        if rescale is not None and rescale.strip():
            eff_rescale = parse_rescale(rescale, expected_rescale_count)
        elif defaults.rescale and defaults.rescale.strip():
            same_expr_mode = (
                eff_expr is not None
                and defaults.expression is not None
                and eff_expr == defaults.expression.strip()
            )
            same_bidx_mode = (
                eff_expr is None
                and not (defaults.expression and defaults.expression.strip())
                and defaults.bidx is not None
                and eff_bidx == list(defaults.bidx)
            )
            default_groups = [g.strip() for g in defaults.rescale.split(";") if g.strip()]
            rescale_compatible = len(default_groups) in (1, expected_rescale_count)
            if (same_expr_mode or same_bidx_mode) and rescale_compatible:
                eff_rescale = parse_rescale(defaults.rescale, expected_rescale_count)

        eff_colormap = (
            colormap.strip().lower() if (colormap and colormap.strip()) else defaults.colormap
        )
        if eff_expr is not None and eff_colormap is None:
            eff_colormap = "rdylgn"
        if eff_colormap is not None:
            get_colormap_lut(eff_colormap)

        eff_hillshade = defaults.hillshade if hillshade is None else hillshade
        if not is_single_output:
            eff_hillshade = False

        eff_resampling: ResamplingMethod = resampling or defaults.resampling
        eff_nodata = nodata if nodata is not None else defaults.nodata

        culled = False
        if z < 0 or z > 28 or x < 0 or y < 0 or x >= (1 << z) or y >= (1 << z):
            culled = True
        elif detail.bounds_wgs84 is not None:
            tile_ll = self._tms.bounds(morecantile.Tile(x=x, y=y, z=z))
            if not _bounds_intersect(
                detail.bounds_wgs84,
                (tile_ll.left, tile_ll.bottom, tile_ll.right, tile_ll.top),
            ):
                culled = True
            else:
                west, south, east, north = detail.bounds_wgs84
                layer_lon_span = (east - west) if west <= east else (360.0 - west + east)
                layer_lat_span = max(north - south, 0.0)
                tile_lon_span = max(tile_ll.right - tile_ll.left, 1e-9)
                tile_lat_span = max(tile_ll.top - tile_ll.bottom, 1e-9)
                px_w = TILE_SIZE * (layer_lon_span / tile_lon_span)
                px_h = TILE_SIZE * (layer_lat_span / tile_lat_span)
                if max(px_w, px_h) < 0.5:
                    culled = True

        path_key = str(record.cog_path if record.cog_path is not None else record.source_path)
        cache_key = (
            detail.id,
            path_key,
            z,
            x,
            y,
            tuple(eff_bidx),
            eff_expr,
            tuple(eff_rescale) if eff_rescale else None,
            eff_colormap,
            eff_hillshade,
            round(azimuth, 2),
            round(altitude, 2),
            round(z_factor, 4),
            eff_resampling,
            eff_nodata,
            _georef_key(detail),
            tile_format,
        )
        return _PreparedTileRequest(
            record=record,
            detail=detail,
            z=z,
            x=x,
            y=y,
            eff_bidx=eff_bidx,
            eff_expr=eff_expr,
            expr_bands=expr_bands,
            eff_rescale=eff_rescale,
            eff_colormap=eff_colormap,
            eff_hillshade=eff_hillshade,
            azimuth=azimuth,
            altitude=altitude,
            z_factor=z_factor,
            eff_resampling=eff_resampling,
            eff_nodata=eff_nodata,
            culled_transparent=culled,
            cache_key=cache_key,
            tile_format=tile_format,
        )

    _prepare_tile_request = prepare_tile_request

    def get_cached_tile_prepared(self, prep: _PreparedTileRequest) -> bytes | None:
        """Fast O(1) tile cache lookup from a pre-validated request."""
        if prep.culled_transparent:
            return _transparent_tile(prep.tile_format)
        if not self._tile_cache_enabled:
            return None
        with self._lock:
            return self._cache.get(prep.cache_key)

    def get_cached_tile(
        self,
        *,
        record: StoredLayerRecord,
        z: int,
        x: int,
        y: int,
        bidx: str | None = None,
        expression: str | None = None,
        rescale: str | None = None,
        colormap: str | None = None,
        hillshade: bool | None = None,
        azimuth: float = 315.0,
        altitude: float = 45.0,
        z_factor: float = 1.0,
        resampling: ResamplingMethod | None = None,
        nodata: float | None = None,
        tile_format: TileFormat = "png",
    ) -> bytes | None:
        """Fast O(1) validation + tile cache lookup without touching the filesystem."""
        prep = self.prepare_tile_request(
            record=record,
            z=z,
            x=x,
            y=y,
            bidx=bidx,
            expression=expression,
            rescale=rescale,
            colormap=colormap,
            hillshade=hillshade,
            azimuth=azimuth,
            altitude=altitude,
            z_factor=z_factor,
            resampling=resampling,
            nodata=nodata,
            tile_format=tile_format,
        )
        return self.get_cached_tile_prepared(prep)

    def _read_from_target(
        self,
        target_ds: DatasetReader | WarpedVRT,
        meta: _DatasetMeta,
        detail: LayerDetail,
        base_bands: list[int],
        shifted_alpha: bool,
        eff_ds_nodata: float | None,
        resampling: ResamplingMethod,
        window: windows.Window | None,
        out_h: int,
        out_w: int,
        boundless: bool,
    ) -> tuple[np.ndarray, np.ndarray]:
        """Read raster bands + validity mask from a DatasetReader or WarpedVRT."""
        io_resampling = Resampling[resampling]

        if shifted_alpha and detail.alpha_band is not None:
            read_indexes = list(base_bands) + [detail.alpha_band]
            masked_arr = target_ds.read(
                indexes=read_indexes,
                window=window,
                out_shape=(len(read_indexes), out_h, out_w),
                resampling=io_resampling,
                boundless=boundless,
                masked=False,
            )
            data, valid = _extract_array_and_valid(
                np.ma.MaskedArray(masked_arr),
                shifted_alpha_present=True,
                resampling=resampling,
            )
            if eff_ds_nodata is not None:
                if math.isnan(eff_ds_nodata):
                    valid &= ~np.any(np.isnan(data), axis=0)
                else:
                    valid &= ~np.any(_matches_nodata(data, eff_ds_nodata), axis=0)
            return data, valid

        target_ci = target_ds.colorinterp
        if ColorInterp.alpha in target_ci:
            alpha_idx = target_ci.index(ColorInterp.alpha) + 1
            src_has_alpha = ColorInterp.alpha in meta.colorinterp
            if target_ds.dtypes[alpha_idx - 1] != target_ds.dtypes[base_bands[0] - 1]:
                values = np.asarray(
                    target_ds.read(
                        indexes=base_bands,
                        window=window,
                        out_shape=(len(base_bands), out_h, out_w),
                        resampling=io_resampling,
                        boundless=boundless,
                    )
                )
                alpha_mask = np.asarray(
                    target_ds.read(
                        indexes=alpha_idx,
                        window=window,
                        out_shape=(out_h, out_w),
                        resampling=io_resampling,
                        boundless=boundless,
                    )
                )
            else:
                idx_tuple = tuple(base_bands) + (alpha_idx,)
                combined = np.asarray(
                    target_ds.read(
                        indexes=idx_tuple,
                        window=window,
                        out_shape=(len(idx_tuple), out_h, out_w),
                        resampling=io_resampling,
                        boundless=boundless,
                    )
                )
                values, alpha_mask = combined[:-1], combined[-1]

            if src_has_alpha and alpha_mask.dtype.kind == "f":
                valid = (
                    np.isfinite(alpha_mask) & (alpha_mask > 0) & np.all(np.isfinite(values), axis=0)
                )
            else:
                _, opaque = dtype_ranges[str(alpha_mask.dtype)]
                if not src_has_alpha and (
                    alpha_mask.dtype.kind == "f"
                    or (alpha_mask.size > 0 and float(alpha_mask.max()) == 255.0)
                ):
                    opaque = 255
                valid = (alpha_mask == opaque) & np.all(np.isfinite(values), axis=0)

            if eff_ds_nodata is not None:
                if math.isnan(eff_ds_nodata):
                    valid &= ~np.any(np.isnan(values), axis=0)
                else:
                    valid &= ~np.any(_matches_nodata(values, eff_ds_nodata), axis=0)
            return values, valid

        if eff_ds_nodata is not None:
            use_masked = meta.has_per_dataset_mask and not boundless
            raw_res = target_ds.read(
                indexes=base_bands,
                window=window,
                out_shape=(len(base_bands), out_h, out_w),
                resampling=io_resampling,
                boundless=boundless,
                masked=use_masked,
                fill_value=eff_ds_nodata if (boundless or use_masked) else None,
            )
            if use_masked:
                values = np.asarray(raw_res.data)
                valid = (~np.any(np.ma.getmaskarray(raw_res), axis=0)) & np.all(
                    np.isfinite(values), axis=0
                )
                if not math.isnan(eff_ds_nodata):
                    valid &= ~np.any(_matches_nodata(values, eff_ds_nodata), axis=0)
            else:
                values = np.asarray(raw_res)
                if math.isnan(eff_ds_nodata):
                    valid = np.all(np.isfinite(values), axis=0)
                else:
                    valid = (~np.any(_matches_nodata(values, eff_ds_nodata), axis=0)) & np.all(
                        np.isfinite(values), axis=0
                    )
                if boundless and meta.has_per_dataset_mask:
                    mask_2d = target_ds.read_masks(
                        indexes=base_bands[0],
                        window=window,
                        out_shape=(out_h, out_w),
                        resampling=Resampling.nearest,
                        boundless=True,
                    )
                    valid &= np.asarray(mask_2d) > 0
            return values, valid

        masked_direct = target_ds.read(
            indexes=base_bands,
            window=window,
            out_shape=(len(base_bands), out_h, out_w),
            resampling=io_resampling,
            boundless=boundless,
            masked=True,
        )
        return _extract_array_and_valid(
            masked_direct,
            shifted_alpha_present=False,
            resampling=resampling,
        )

    def _try_read_tile_fast(
        self,
        *,
        ds: DatasetReader,
        meta: _DatasetMeta,
        detail: LayerDetail,
        base_bands: list[int],
        shifted_alpha: bool,
        eff_ds_nodata: float | None,
        eff_resampling: ResamplingMethod,
        bx0: float,
        by0: float,
        bx1: float,
        by1: float,
        out_dim: int,
    ) -> tuple[np.ndarray, np.ndarray] | None:
        """Fast direct-read + C/SIMD affine warp or multi-band reproject for non-3857 rasters."""
        if meta.crs is None or meta.has_internal_mask:
            return None

        tr = self._get_3857_to_src_transformer(meta.crs_wkt)
        mx = 0.5 * (bx0 + bx1)
        my = 0.5 * (by0 + by1)
        xs, ys = tr.transform([bx0, bx1, bx0, bx1, mx], [by1, by1, by0, by0, my])
        if not (
            all(math.isfinite(float(v)) for v in xs) and all(math.isfinite(float(v)) for v in ys)
        ):
            return None

        inv_tr = ~ds.transform
        cs, rs = inv_tr @ (np.asarray(xs, dtype=np.float64), np.asarray(ys, dtype=np.float64))
        c00, c10, c01, c11, cm = (float(v) for v in cs)
        r00, r10, r01, r11, rm = (float(v) for v in rs)
        min_c = min(c00, c10, c01, c11)
        max_c = max(c00, c10, c01, c11)
        min_r = min(r00, r10, r01, r11)
        max_r = max(r00, r10, r01, r11)

        err = max(
            abs((c10 + c01 - c00) - c11),
            abs((r10 + r01 - r00) - r11),
            abs(0.5 * (c00 + c11) - cm),
            abs(0.5 * (r00 + r11) - rm),
        )
        if err > 0.125:
            return None

        dtype_str = meta.dtypes[0]
        if max_c <= 0.0 or min_c >= ds.width or max_r <= 0.0 or min_r >= ds.height:
            return (
                np.zeros((len(base_bands), out_dim, out_dim), dtype=dtype_str),
                np.zeros((out_dim, out_dim), dtype=bool),
            )

        pad = 2
        c0 = max(0, int(math.floor(min_c)) - pad)
        r0 = max(0, int(math.floor(min_r)) - pad)
        c1 = min(ds.width, int(math.ceil(max_c)) + pad)
        r1 = min(ds.height, int(math.ceil(max_r)) + pad)
        win_w = c1 - c0
        win_h = r1 - r0
        if (
            win_w <= 0
            or win_h <= 0
            or win_w > 2048
            or win_h > 2048
            or dtype_str not in ("uint8", "uint16", "int16", "float32")
        ):
            return None

        has_ci_alpha = ColorInterp.alpha in meta.colorinterp
        alpha_idx: int | None = None
        if shifted_alpha and detail.alpha_band is not None:
            alpha_idx = detail.alpha_band
        elif has_ci_alpha:
            alpha_idx = meta.colorinterp.index(ColorInterp.alpha) + 1

        read_bands = list(base_bands) + ([alpha_idx] if alpha_idx is not None else [])
        if len({meta.dtypes[b - 1] for b in read_bands}) != 1:
            return None

        cwin = windows.Window(c0, r0, win_w, win_h)
        arr = np.asarray(ds.read(indexes=read_bands, window=cwin))

        if alpha_idx is not None:
            a_raw = arr[-1]
            if a_raw.dtype.kind == "f":
                a_valid = np.isfinite(a_raw) & (a_raw > 0)
                if not bool(a_valid.any()):
                    return (
                        np.zeros((len(base_bands), out_dim, out_dim), dtype=arr.dtype),
                        np.zeros((out_dim, out_dim), dtype=bool),
                    )
                all_valid = bool(a_valid.all())
            else:
                if int(a_raw.max()) == 0:
                    return (
                        np.zeros((len(base_bands), out_dim, out_dim), dtype=arr.dtype),
                        np.zeros((out_dim, out_dim), dtype=bool),
                    )
                if a_raw.dtype == np.uint16:
                    opaque = 65535
                elif a_raw.dtype == np.uint8:
                    opaque = 255
                elif a_raw.dtype == np.int16:
                    opaque = 32767
                else:
                    opaque = 1
                all_valid = int(a_raw.min()) >= opaque
            if all_valid and arr.dtype.kind == "f":
                all_valid = bool(np.isfinite(arr[:-1]).all())
            if all_valid and eff_ds_nodata is not None:
                if math.isnan(eff_ds_nodata):
                    all_valid = not bool(np.isnan(arr[:-1]).any())
                else:
                    all_valid = not bool(np.any(_matches_nodata(arr[:-1], eff_ds_nodata)))
        else:
            if arr.dtype.kind == "f":
                bad = ~np.isfinite(arr)
                if eff_ds_nodata is not None and not math.isnan(eff_ds_nodata):
                    bad |= _matches_nodata(arr, eff_ds_nodata)
                if bool(bad.all()):
                    return (
                        np.zeros((len(base_bands), out_dim, out_dim), dtype=arr.dtype),
                        np.zeros((out_dim, out_dim), dtype=bool),
                    )
                all_valid = not bool(bad.any())
            elif eff_ds_nodata is not None and not math.isnan(eff_ds_nodata):
                bad = _matches_nodata(arr, eff_ds_nodata)
                if bool(bad.all()):
                    return (
                        np.zeros((len(base_bands), out_dim, out_dim), dtype=arr.dtype),
                        np.zeros((out_dim, out_dim), dtype=bool),
                    )
                all_valid = not bool(bad.any())
            else:
                all_valid = True

        fully_inside = (
            (min_c - c0 >= 0.5)
            and (max_c - c0 <= win_w - 0.5)
            and (min_r - r0 >= 0.5)
            and (max_r - r0 <= win_h - 0.5)
        )
        if all_valid and fully_inside:
            aff = (
                (c10 - c00) / float(out_dim),
                (c01 - c00) / float(out_dim),
                c00 - c0,
                (r10 - r00) / float(out_dim),
                (r01 - r00) / float(out_dim),
                r00 - r0,
            )
            pil_res = _PIL_RESAMPLE_MAP[eff_resampling]
            n_data = len(base_bands)
            data_src = arr[:n_data]
            if data_src.dtype == np.uint8 and n_data == 3:
                hwc = np.ascontiguousarray(np.transpose(data_src, (1, 2, 0)))
                warped_hwc = np.asarray(
                    Image.fromarray(hwc, mode="RGB").transform(
                        (out_dim, out_dim), Image.Transform.AFFINE, aff, resample=pil_res
                    )
                )
                data_out = np.ascontiguousarray(np.transpose(warped_hwc, (2, 0, 1)))
            elif data_src.dtype == np.uint8 and n_data == 1:
                warped_2d = np.asarray(
                    Image.fromarray(np.ascontiguousarray(data_src[0]), mode="L").transform(
                        (out_dim, out_dim), Image.Transform.AFFINE, aff, resample=pil_res
                    )
                )
                data_out = np.ascontiguousarray(warped_2d[None, ...])
            else:
                src_f = data_src.astype(np.float32, copy=False)
                warped_f = np.empty((n_data, out_dim, out_dim), dtype=np.float32)
                for i in range(n_data):
                    warped_f[i] = np.asarray(
                        Image.fromarray(src_f[i], mode="F").transform(
                            (out_dim, out_dim), Image.Transform.AFFINE, aff, resample=pil_res
                        )
                    )
                if data_src.dtype == np.float32:
                    data_out = warped_f
                else:
                    iinfo = np.iinfo(data_src.dtype)
                    data_out = np.clip(np.rint(warped_f), iinfo.min, iinfo.max).astype(
                        data_src.dtype
                    )
            return data_out, np.ones((out_dim, out_dim), dtype=bool)

        if shifted_alpha and alpha_idx is not None:
            dst_tr = from_bounds(bx0, by0, bx1, by1, out_dim, out_dim)
            dst_arr = np.zeros((len(read_bands), out_dim, out_dim), dtype=arr.dtype)
            reproj_kwargs: dict[str, Any] = {}
            if eff_ds_nodata is not None and not math.isnan(eff_ds_nodata):
                reproj_kwargs["src_nodata"] = eff_ds_nodata
                reproj_kwargs["dst_nodata"] = eff_ds_nodata
            with warnings.catch_warnings():
                warnings.simplefilter("ignore", NotGeoreferencedWarning)
                reproject(
                    source=arr,
                    destination=dst_arr,
                    src_transform=windows.transform(cwin, ds.transform),
                    src_crs=meta.crs,
                    dst_transform=dst_tr,
                    dst_crs=_WEB_MERCATOR_CRS,
                    resampling=Resampling[eff_resampling],
                    num_threads=1,
                    **reproj_kwargs,
                )
            data_out, valid_out = _extract_array_and_valid(
                np.ma.MaskedArray(dst_arr),
                shifted_alpha_present=True,
                resampling=eff_resampling,
            )
            if eff_ds_nodata is not None:
                if math.isnan(eff_ds_nodata):
                    valid_out &= ~np.any(np.isnan(data_out), axis=0)
                else:
                    valid_out &= ~np.any(_matches_nodata(data_out, eff_ds_nodata), axis=0)
            return data_out, valid_out

        aff = (
            (c10 - c00) / float(out_dim),
            (c01 - c00) / float(out_dim),
            c00 - c0,
            (r10 - r00) / float(out_dim),
            (r01 - r00) / float(out_dim),
            r00 - r0,
        )
        n_data = len(base_bands)
        data_src = arr[:n_data]

        if eff_resampling in ("nearest", "bilinear") and data_src.dtype != np.float32:
            valid_src = np.ones((win_h, win_w), dtype=bool)
            a_raw_band: np.ndarray | None = None
            if alpha_idx is not None:
                a_raw_band = arr[-1]
                if a_raw_band.dtype.kind == "f":
                    valid_src &= np.isfinite(a_raw_band) & (a_raw_band > 0)
                else:
                    valid_src &= a_raw_band > 0
            if data_src.dtype.kind == "f":
                valid_src &= np.all(np.isfinite(data_src), axis=0)
            if eff_ds_nodata is not None:
                if math.isnan(eff_ds_nodata):
                    valid_src &= ~np.any(np.isnan(data_src), axis=0)
                else:
                    valid_src &= ~np.any(_matches_nodata(data_src, eff_ds_nodata), axis=0)

            pil_res = _PIL_RESAMPLE_MAP[eff_resampling]
            valid_f = valid_src.astype(np.float32)
            w_mask = np.asarray(
                Image.fromarray(valid_f, mode="F").transform(
                    (out_dim, out_dim), Image.Transform.AFFINE, aff, resample=pil_res
                )
            )
            if eff_resampling == "nearest":
                valid_out = w_mask > 0.5
            elif a_raw_band is not None and a_raw_band.dtype == np.uint8:
                valid_out = w_mask > (0.5 / 255.0)
            else:
                valid_out = w_mask >= 0.5

            if not bool(valid_out.any()):
                return (
                    np.zeros((n_data, out_dim, out_dim), dtype=data_src.dtype),
                    valid_out,
                )

            warped_f = np.empty((n_data, out_dim, out_dim), dtype=np.float32)
            for i in range(n_data):
                masked_band = np.where(
                    valid_src,
                    data_src[i].astype(np.float32, copy=False),
                    np.float32(0.0),
                )
                w_d = np.asarray(
                    Image.fromarray(masked_band, mode="F").transform(
                        (out_dim, out_dim), Image.Transform.AFFINE, aff, resample=pil_res
                    )
                )
                if eff_resampling == "bilinear":
                    band_out = np.zeros((out_dim, out_dim), dtype=np.float32)
                    band_out[valid_out] = w_d[valid_out] / w_mask[valid_out]
                    warped_f[i] = band_out
                else:
                    warped_f[i] = np.where(valid_out, w_d, np.float32(0.0))

            if data_src.dtype == np.float32:
                data_out = warped_f
            else:
                iinfo = np.iinfo(data_src.dtype)
                data_out = np.clip(np.rint(warped_f), iinfo.min, iinfo.max).astype(data_src.dtype)
            return data_out, valid_out

        # Cubic or float32 partial/edge: warp in-memory via rasterio.warp.reproject
        src_tr = windows.transform(cwin, ds.transform)
        dst_tr = from_bounds(bx0, by0, bx1, by1, out_dim, out_dim)
        io_resampling = Resampling[eff_resampling]
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", NotGeoreferencedWarning)
            if alpha_idx is not None:
                a_raw_band = arr[-1]
                if eff_ds_nodata is None:
                    dst_arr = np.zeros((len(read_bands), out_dim, out_dim), dtype=arr.dtype)
                    reproject(
                        source=arr,
                        destination=dst_arr,
                        src_transform=src_tr,
                        src_crs=meta.crs,
                        dst_transform=dst_tr,
                        dst_crs=_WEB_MERCATOR_CRS,
                        resampling=io_resampling,
                        num_threads=1,
                    )
                    return _extract_array_and_valid(
                        np.ma.MaskedArray(dst_arr),
                        shifted_alpha_present=True,
                        resampling=eff_resampling,
                    )
                fill_nd = float("nan") if math.isnan(eff_ds_nodata) else eff_ds_nodata
                dst_data = np.full((n_data, out_dim, out_dim), fill_nd, dtype=arr.dtype)
                reproject(
                    source=data_src,
                    destination=dst_data,
                    src_transform=src_tr,
                    src_crs=meta.crs,
                    dst_transform=dst_tr,
                    dst_crs=_WEB_MERCATOR_CRS,
                    resampling=io_resampling,
                    src_nodata=fill_nd,
                    dst_nodata=fill_nd,
                    num_threads=1,
                )
                dst_alpha = np.zeros((1, out_dim, out_dim), dtype=a_raw_band.dtype)
                reproject(
                    source=a_raw_band[None, ...],
                    destination=dst_alpha,
                    src_transform=src_tr,
                    src_crs=meta.crs,
                    dst_transform=dst_tr,
                    dst_crs=_WEB_MERCATOR_CRS,
                    resampling=io_resampling,
                    num_threads=1,
                )
                data_out, valid_out = _extract_array_and_valid(
                    np.ma.MaskedArray(np.concatenate([dst_data, dst_alpha], axis=0)),
                    shifted_alpha_present=True,
                    resampling=eff_resampling,
                )
                if math.isnan(eff_ds_nodata):
                    valid_out &= ~np.any(np.isnan(data_out), axis=0)
                else:
                    valid_out &= ~np.any(_matches_nodata(data_out, eff_ds_nodata), axis=0)
                return data_out, valid_out

            if eff_ds_nodata is not None:
                fill_nd = float("nan") if math.isnan(eff_ds_nodata) else eff_ds_nodata
                dst_arr = np.full((n_data, out_dim, out_dim), fill_nd, dtype=arr.dtype)
                reproject(
                    source=data_src,
                    destination=dst_arr,
                    src_transform=src_tr,
                    src_crs=meta.crs,
                    dst_transform=dst_tr,
                    dst_crs=_WEB_MERCATOR_CRS,
                    resampling=io_resampling,
                    src_nodata=fill_nd,
                    dst_nodata=fill_nd,
                    num_threads=1,
                )
                if math.isnan(eff_ds_nodata):
                    valid_out = np.all(np.isfinite(dst_arr), axis=0)
                else:
                    valid_out = ~np.any(_matches_nodata(dst_arr, eff_ds_nodata), axis=0)
                    if dst_arr.dtype.kind == "f":
                        valid_out &= np.all(np.isfinite(dst_arr), axis=0)
                return dst_arr, valid_out

            if arr.dtype == np.float32:
                dst_arr = np.full((n_data, out_dim, out_dim), np.nan, dtype=np.float32)
                reproject(
                    source=data_src,
                    destination=dst_arr,
                    src_transform=src_tr,
                    src_crs=meta.crs,
                    dst_transform=dst_tr,
                    dst_crs=_WEB_MERCATOR_CRS,
                    resampling=io_resampling,
                    src_nodata=float("nan"),
                    dst_nodata=float("nan"),
                    num_threads=1,
                )
                return dst_arr, np.all(np.isfinite(dst_arr), axis=0)

            opaque_val = (
                255 if arr.dtype == np.uint8 else (65535 if arr.dtype == np.uint16 else 32767)
            )
            mask_band = np.full((1, win_h, win_w), opaque_val, dtype=arr.dtype)
            src_with_mask = np.concatenate([data_src, mask_band], axis=0)
            dst_arr = np.zeros((n_data + 1, out_dim, out_dim), dtype=arr.dtype)
            reproject(
                source=src_with_mask,
                destination=dst_arr,
                src_transform=src_tr,
                src_crs=meta.crs,
                dst_transform=dst_tr,
                dst_crs=_WEB_MERCATOR_CRS,
                resampling=io_resampling,
                num_threads=1,
            )
            return _extract_array_and_valid(
                np.ma.MaskedArray(dst_arr),
                shifted_alpha_present=True,
                resampling=eff_resampling,
            )

    def _read_tile_raw(
        self,
        *,
        detail: LayerDetail,
        active_path: Path,
        z: int,
        x: int,
        y: int,
        base_bands: list[int],
        tile_buffer: int,
        eff_resampling: ResamplingMethod,
        eff_nodata: float | None,
        is_buffered_single: bool,
    ) -> tuple[np.ndarray, np.ndarray]:
        """Read tile band arrays and validity mask using overview-aware thread-local datasets."""
        xy = self._tms.xy_bounds(morecantile.Tile(x=x, y=y, z=z))
        out_dim = TILE_SIZE + 2 * tile_buffer
        if tile_buffer > 0:
            step_x = (xy.right - xy.left) / float(TILE_SIZE)
            step_y = (xy.top - xy.bottom) / float(TILE_SIZE)
            bounds = (
                xy.left - tile_buffer * step_x,
                xy.bottom - tile_buffer * step_y,
                xy.right + tile_buffer * step_x,
                xy.top + tile_buffer * step_y,
            )
        else:
            bounds = (xy.left, xy.bottom, xy.right, xy.top)
        return self._read_bounds_raw(
            detail=detail,
            active_path=active_path,
            bounds=bounds,
            out_dim=out_dim,
            base_bands=base_bands,
            eff_resampling=eff_resampling,
            eff_nodata=eff_nodata,
            is_buffered_single=is_buffered_single,
        )

    def _read_bounds_raw(
        self,
        *,
        detail: LayerDetail,
        active_path: Path,
        bounds: tuple[float, float, float, float],
        out_dim: int,
        base_bands: list[int],
        eff_resampling: ResamplingMethod,
        eff_nodata: float | None,
        is_buffered_single: bool,
    ) -> tuple[np.ndarray, np.ndarray]:
        """Read bands + validity for an EPSG:3857 box resampled to out_dim x out_dim pixels."""
        bx0, by0, bx1, by1 = bounds
        with self._dataset_lease():
            generation, epoch = self._current_generation_and_epoch(detail.id)
            meta = self._load_dataset_meta(
                detail.id, active_path, generation, epoch, _crs_override(detail)
            )

            tile_res = (bx1 - bx0) / float(out_dim)
            ovr_idx = _select_overview_level(meta.overviews, tile_res / meta.native_res_3857)
            ds = self._get_dataset(detail.id, active_path, ovr_idx, generation, epoch)

            shifted_alpha = (
                detail.alpha_band is not None
                and meta.colorinterp[detail.alpha_band - 1] != ColorInterp.alpha
            )
            primary_band_idx = base_bands[0]
            primary_dtype = (
                meta.dtypes[primary_band_idx - 1]
                if primary_band_idx - 1 < len(meta.dtypes)
                else meta.dtypes[0]
            )
            fallback_nodata = (
                meta.nodatavals[primary_band_idx - 1]
                if primary_band_idx - 1 < len(meta.nodatavals)
                and meta.nodatavals[primary_band_idx - 1] is not None
                else meta.nodata
            )
            eff_ds_nodata = _normalize_nodata_for_dtype(
                eff_nodata if eff_nodata is not None else fallback_nodata,
                primary_dtype,
            )
            has_alpha = ColorInterp.alpha in meta.colorinterp

            if meta.is_web_mercator:
                if (
                    bx1 <= meta.bounds[0]
                    or bx0 >= meta.bounds[2]
                    or by1 <= meta.bounds[1]
                    or by0 >= meta.bounds[3]
                ):
                    return (
                        np.zeros((len(base_bands), out_dim, out_dim), dtype=meta.dtypes[0]),
                        np.zeros((out_dim, out_dim), dtype=bool),
                    )
                win = windows.from_bounds(bx0, by0, bx1, by1, transform=ds.transform)
                data, valid_mask = self._read_from_target(
                    target_ds=ds,
                    meta=meta,
                    detail=detail,
                    base_bands=base_bands,
                    shifted_alpha=shifted_alpha,
                    eff_ds_nodata=eff_ds_nodata,
                    resampling=eff_resampling,
                    window=win,
                    out_h=out_dim,
                    out_w=out_dim,
                    boundless=True,
                )
            else:
                fast_result = self._try_read_tile_fast(
                    ds=ds,
                    meta=meta,
                    detail=detail,
                    base_bands=base_bands,
                    shifted_alpha=shifted_alpha,
                    eff_ds_nodata=eff_ds_nodata,
                    eff_resampling=eff_resampling,
                    bx0=bx0,
                    by0=by0,
                    bx1=bx1,
                    by1=by1,
                    out_dim=out_dim,
                )
                if fast_result is not None:
                    data, valid_mask = fast_result
                else:
                    tile_tr = from_bounds(bx0, by0, bx1, by1, out_dim, out_dim)
                    vrt_params: dict[str, Any] = {
                        "src_crs": meta.crs,
                        "crs": _WEB_MERCATOR_CRS,
                        "transform": tile_tr,
                        "width": out_dim,
                        "height": out_dim,
                        "resampling": Resampling[eff_resampling],
                        "dtype": meta.dtypes[0],
                        "NUM_THREADS": "1",
                    }
                    if eff_ds_nodata is not None:
                        vrt_params.update(
                            {
                                "nodata": eff_ds_nodata,
                                "src_nodata": eff_ds_nodata,
                                "add_alpha": False,
                            }
                        )
                    elif has_alpha:
                        vrt_params["add_alpha"] = False
                    else:
                        vrt_params["add_alpha"] = True

                    with WarpedVRT(ds, **vrt_params) as vrt:
                        data, valid_mask = self._read_from_target(
                            target_ds=vrt,
                            meta=meta,
                            detail=detail,
                            base_bands=base_bands,
                            shifted_alpha=shifted_alpha,
                            eff_ds_nodata=eff_ds_nodata,
                            resampling=eff_resampling,
                            window=None,
                            out_h=out_dim,
                            out_w=out_dim,
                            boundless=False,
                        )

            if detail.processing_flags.has_colormap and is_buffered_single:
                transparent_vals = meta.transparent_palette_values.get(base_bands[0], frozenset())
                valid_mask = _apply_transparent_palette_mask(data[0], valid_mask, transparent_vals)
            return data, valid_mask

    def render_tile_prepared(self, prep: _PreparedTileRequest) -> bytes:
        """Render a 256x256 WebMercatorQuad tile from a pre-validated request."""
        if prep.culled_transparent:
            return _transparent_tile(prep.tile_format)

        record = prep.record
        detail = prep.detail
        z, x, y = prep.z, prep.x, prep.y
        event: threading.Event | None = None
        is_leader = False
        if self._tile_cache_enabled:
            wait_event: threading.Event | None = None
            with self._lock:
                cached = self._cache.get(prep.cache_key)
                if cached is not None:
                    return cached
                existing_event = self._inflight_tiles.get(prep.cache_key)
                if existing_event is None:
                    event = threading.Event()
                    self._inflight_tiles[prep.cache_key] = event
                    is_leader = True
                else:
                    wait_event = existing_event
            if wait_event is not None:
                wait_event.wait(timeout=30.0)
                with self._lock:
                    cached = self._cache.get(prep.cache_key)
                if cached is not None:
                    return cached

        try:
            start_gen, start_epoch = self._current_generation_and_epoch(detail.id)
            active_path = _active_path(record)
            base_bands = prep.expr_bands if prep.eff_expr is not None else prep.eff_bidx
            is_buffered_single = prep.eff_expr is None and len(prep.eff_bidx) == 1
            tile_buffer = HILLSHADE_BUFFER if is_buffered_single else 0

            raw_cache_key = (
                detail.id,
                str(active_path),
                z,
                x,
                y,
                tuple(base_bands),
                tile_buffer,
                prep.eff_resampling,
                prep.eff_nodata,
                _georef_key(detail),
            )
            raw_entry: tuple[np.ndarray, np.ndarray] | None = None
            if self._raw_cache_enabled:
                with self._lock:
                    raw_entry = self._raw_cache.get(raw_cache_key)

            if raw_entry is not None:
                data, valid_mask = raw_entry
            else:
                data, valid_mask = self._read_tile_raw(
                    detail=detail,
                    active_path=active_path,
                    z=z,
                    x=x,
                    y=y,
                    base_bands=base_bands,
                    tile_buffer=tile_buffer,
                    eff_resampling=prep.eff_resampling,
                    eff_nodata=prep.eff_nodata,
                    is_buffered_single=is_buffered_single,
                )
                if self._raw_cache_enabled:
                    data_ro = (
                        data
                        if (data.flags.owndata and data.flags.writeable)
                        else np.array(data, copy=True)
                    )
                    data_ro.flags.writeable = False
                    valid_ro = (
                        valid_mask
                        if (valid_mask.flags.owndata and valid_mask.flags.writeable)
                        else np.array(valid_mask, copy=True)
                    )
                    valid_ro.flags.writeable = False
                    with self._lock:
                        if (
                            self._close_epoch == start_epoch
                            and self._layer_generations.get(detail.id, 0) == start_gen
                        ):
                            self._cache_put(self._raw_cache, raw_cache_key, (data_ro, valid_ro))
                    data, valid_mask = data_ro, valid_ro

            if prep.eff_expr is not None:
                band_arrays = {band_idx: data[pos] for pos, band_idx in enumerate(prep.expr_bands)}
                expr_arr = evaluate_expression(prep.eff_expr, band_arrays)
                eff_valid = valid_mask & np.isfinite(expr_arr)
                if not np.any(eff_valid):
                    tile_bytes = _transparent_tile(prep.tile_format)
                    if self._tile_cache_enabled:
                        with self._lock:
                            if (
                                self._close_epoch == start_epoch
                                and self._layer_generations.get(detail.id, 0) == start_gen
                            ):
                                self._cache_put(self._cache, prep.cache_key, tile_bytes)
                    return tile_bytes
                rescale_pair = prep.eff_rescale[0] if prep.eff_rescale else (-1.0, 1.0)
                rgba = self._render_single_band_rgba(
                    expr_arr, eff_valid, rescale_pair, prep.eff_colormap
                )
            elif len(prep.eff_bidx) == 1:
                b = tile_buffer
                band_interior = data[0, b : b + TILE_SIZE, b : b + TILE_SIZE]
                valid_interior = valid_mask[b : b + TILE_SIZE, b : b + TILE_SIZE]
                if not np.any(valid_interior):
                    tile_bytes = _transparent_tile(prep.tile_format)
                    if self._tile_cache_enabled:
                        with self._lock:
                            if (
                                self._close_epoch == start_epoch
                                and self._layer_generations.get(detail.id, 0) == start_gen
                            ):
                                self._cache_put(self._cache, prep.cache_key, tile_bytes)
                    return tile_bytes

                if prep.eff_hillshade and tile_buffer > 0:
                    rescale_pair = (
                        prep.eff_rescale[0]
                        if prep.eff_rescale
                        else _default_single_rescale(detail, prep.eff_bidx[0])
                    )
                    cmap_name = prep.eff_colormap or "terrain"
                    shade = compute_horn_hillshade(
                        elev_buf=data[0],
                        valid_buf=valid_mask,
                        tile_x=x,
                        tile_y=y,
                        tile_z=z,
                        azimuth=prep.azimuth,
                        altitude=prep.altitude,
                        z_factor=prep.z_factor,
                        tms=self._tms,
                    )
                    rgba = self._render_hillshade_rgba(
                        band_interior, valid_interior, shade, rescale_pair, cmap_name
                    )
                elif (
                    detail.raster_kind == "categorical"
                    and prep.eff_colormap is None
                    and prep.eff_rescale is None
                ):
                    rgba = _apply_categories_rgba(band_interior, valid_interior, detail.categories)
                else:
                    rescale_pair = (
                        prep.eff_rescale[0]
                        if prep.eff_rescale
                        else _default_single_rescale(detail, prep.eff_bidx[0])
                    )
                    rgba = self._render_single_band_rgba(
                        band_interior, valid_interior, rescale_pair, prep.eff_colormap
                    )
            else:
                if not np.any(valid_mask):
                    tile_bytes = _transparent_tile(prep.tile_format)
                    if self._tile_cache_enabled:
                        with self._lock:
                            if (
                                self._close_epoch == start_epoch
                                and self._layer_generations.get(detail.id, 0) == start_gen
                            ):
                                self._cache_put(self._cache, prep.cache_key, tile_bytes)
                    return tile_bytes
                rgb_rescale = prep.eff_rescale
                if rgb_rescale is None and detail.dtype != "uint8":
                    rgb_rescale = _default_rgb_rescale(detail, prep.eff_bidx)
                rgba = self._render_rgb_rgba(data[:3], valid_mask, detail.dtype, rgb_rescale)

            tile_bytes = (
                _encode_rgba_webp(rgba)
                if prep.tile_format == "webp"
                else _encode_rgba_png(rgba, self._png_compress_level)
            )
            if self._tile_cache_enabled:
                with self._lock:
                    if (
                        self._close_epoch == start_epoch
                        and self._layer_generations.get(detail.id, 0) == start_gen
                    ):
                        self._cache_put(self._cache, prep.cache_key, tile_bytes)
            return tile_bytes
        finally:
            if is_leader and event is not None:
                with self._lock:
                    if self._inflight_tiles.get(prep.cache_key) is event:
                        self._inflight_tiles.pop(prep.cache_key, None)
                event.set()

    def render_tile(
        self,
        *,
        record: StoredLayerRecord,
        z: int,
        x: int,
        y: int,
        bidx: str | None = None,
        expression: str | None = None,
        rescale: str | None = None,
        colormap: str | None = None,
        hillshade: bool | None = None,
        azimuth: float = 315.0,
        altitude: float = 45.0,
        z_factor: float = 1.0,
        resampling: ResamplingMethod | None = None,
        nodata: float | None = None,
        tile_format: TileFormat = "png",
    ) -> bytes:
        """Render a 256x256 WebMercatorQuad tile for the requested layer."""
        prep = self.prepare_tile_request(
            record=record,
            z=z,
            x=x,
            y=y,
            bidx=bidx,
            expression=expression,
            rescale=rescale,
            colormap=colormap,
            hillshade=hillshade,
            azimuth=azimuth,
            altitude=altitude,
            z_factor=z_factor,
            resampling=resampling,
            nodata=nodata,
            tile_format=tile_format,
        )
        return self.render_tile_prepared(prep)

    def prepare_terrain_request(
        self,
        *,
        record: StoredLayerRecord,
        z: int,
        x: int,
        y: int,
        size: int = DEFAULT_TERRAIN_SIZE,
        resampling: ResamplingMethod = "bilinear",
        nodata: float | None = None,
        fill: float | None = None,
    ) -> _PreparedTerrainRequest:
        """Validate terrain tile parameters and check OOB fast-path without touching disk."""
        detail = record.detail
        if (
            detail.raster_kind not in ("dem_elevation", "single_band_continuous")
            or not detail.data_bands
        ):
            raise ValueError(
                "3D terrain tiles are only supported for single-band elevation rasters."
            )
        if size < MIN_TERRAIN_SIZE or size > MAX_TERRAIN_SIZE:
            raise ValueError(
                f"Terrain tile size must be between {MIN_TERRAIN_SIZE} and {MAX_TERRAIN_SIZE}."
            )
        if resampling not in ("nearest", "bilinear", "cubic"):
            raise ValueError(f"Unsupported resampling method '{resampling}'.")
        if fill is not None and (
            not math.isfinite(fill) or abs(fill) > float(np.finfo(np.float32).max)
        ):
            raise ValueError("Terrain fill value must be a finite float32.")
        # Without an explicit fill the DEM floor is used outside the DEM, so its edge has no wall.
        floor = _dem_floor(detail)
        explicit_fill = fill is not None
        fill = floor if fill is None else fill
        if nodata is not None and not math.isfinite(nodata):
            raise ValueError("Terrain nodata value must be finite.")

        west, south, east, north = _geographic_tile_bounds(z, x, y)
        dx = (east - west) / float(size - 1)
        dy = (north - south) / float(size - 1)

        oob_flat = detail.bounds_wgs84 is None or not _bounds_intersect(
            detail.bounds_wgs84,
            (west - dx, south - dy, east + dx, north + dy),
        )
        if not oob_flat and detail.bounds_wgs84 is not None:
            lw, ls, le, ln = detail.bounds_wgs84
            layer_lon_span = max((le - lw) if lw <= le else ((180.0 - lw) + (le + 180.0)), 0.0)
            layer_lat_span = max(ln - ls, 0.0)
            if max(layer_lon_span / dx, layer_lat_span / dy) < 0.5:
                oob_flat = True
        path_key = str(record.cog_path if record.cog_path is not None else record.source_path)
        cache_key = (
            detail.id,
            path_key,
            z,
            x,
            y,
            size,
            resampling,
            nodata,
            fill,
            _georef_key(detail),
        )
        return _PreparedTerrainRequest(
            record=record,
            detail=detail,
            z=z,
            x=x,
            y=y,
            west=west,
            south=south,
            east=east,
            north=north,
            dx=dx,
            dy=dy,
            size=size,
            resampling=resampling,
            nodata=nodata,
            fill=fill,
            floor=floor,
            explicit_fill=explicit_fill,
            oob_flat=oob_flat,
            cache_key=cache_key,
        )

    _prepare_terrain_request = prepare_terrain_request

    def get_cached_terrain_tile_prepared(
        self, prep: _PreparedTerrainRequest
    ) -> tuple[bytes, bool] | None:
        """Fast O(1) terrain heightmap cache lookup from a pre-validated request."""
        if prep.oob_flat:
            return (_flat_terrain_bytes(prep.size, prep.fill), False)
        if not self._terrain_cache_enabled:
            return None
        with self._lock:
            return self._terrain_cache.get(prep.cache_key)

    def get_cached_terrain_tile(
        self,
        *,
        record: StoredLayerRecord,
        z: int,
        x: int,
        y: int,
        size: int = DEFAULT_TERRAIN_SIZE,
        resampling: ResamplingMethod = "bilinear",
        nodata: float | None = None,
        fill: float | None = None,
    ) -> tuple[bytes, bool] | None:
        """Fast O(1) validation + terrain heightmap cache lookup without touching disk."""
        prep = self.prepare_terrain_request(
            record=record,
            z=z,
            x=x,
            y=y,
            size=size,
            resampling=resampling,
            nodata=nodata,
            fill=fill,
        )
        return self.get_cached_terrain_tile_prepared(prep)

    def _try_read_terrain_tile_fast(
        self,
        *,
        ds: DatasetReader,
        meta: _DatasetMeta,
        prep: _PreparedTerrainRequest,
        band_idx: int,
        band_dtype: str,
        eff_ds_nodata: float | None,
        shifted_alpha: bool,
    ) -> tuple[np.ndarray, np.ndarray] | None:
        """Fast direct-read + PIL affine warp for eligible terrain tiles."""
        if meta.crs is None or meta.has_internal_mask:
            return None
        if prep.resampling not in ("nearest", "bilinear", "cubic"):
            return None
        if band_dtype not in (
            "uint8",
            "uint16",
            "int16",
            "uint32",
            "int32",
            "float32",
            "float64",
        ):
            return None

        size = prep.size
        x0 = prep.west - 0.5 * prep.dx
        x1 = prep.east + 0.5 * prep.dx
        y1 = prep.north + 0.5 * prep.dy
        y0 = prep.south - 0.5 * prep.dy
        mx = 0.5 * (x0 + x1)
        my = 0.5 * (y0 + y1)

        if meta.crs == _WGS84_CRS:
            xs = [x0, x1, x0, x1, mx, prep.west, prep.east, prep.west]
            ys = [y1, y1, y0, y0, my, prep.north, prep.north, prep.south]
        else:
            tr = self._get_transformer(meta.crs_wkt)
            xs, ys = tr.transform(
                [x0, x1, x0, x1, mx, prep.west, prep.east, prep.west],
                [y1, y1, y0, y0, my, prep.north, prep.north, prep.south],
            )
            if not (
                all(math.isfinite(float(v)) for v in xs)
                and all(math.isfinite(float(v)) for v in ys)
            ):
                return None

        inv_tr = ~ds.transform
        cs, rs = inv_tr @ (np.asarray(xs, dtype=np.float64), np.asarray(ys, dtype=np.float64))
        c00, c10, c01, c11, cm, cw0, ce0, cw1 = (float(v) for v in cs)
        r00, r10, r01, r11, rm, rn0, rn1, rs0 = (float(v) for v in rs)
        if not all(
            math.isfinite(v)
            for v in (c00, c10, c01, c11, cm, cw0, ce0, cw1, r00, r10, r01, r11, rm, rn0, rn1, rs0)
        ):
            return None

        min_c = min(c00, c10, c01, c11)
        max_c = max(c00, c10, c01, c11)
        min_r = min(r00, r10, r01, r11)
        max_r = max(r00, r10, r01, r11)

        err = max(
            abs((c10 + c01 - c00) - c11),
            abs((r10 + r01 - r00) - r11),
            abs(0.5 * (c00 + c11) - cm),
            abs(0.5 * (r00 + r11) - rm),
        )
        if err > 0.125:
            return None

        if max_c <= 0.0 or min_c >= ds.width or max_r <= 0.0 or min_r >= ds.height:
            return (
                np.empty((size, size), dtype=np.float32),
                np.zeros((size, size), dtype=bool),
            )

        c0 = max(0, math.floor(min_c) - 2)
        r0 = max(0, math.floor(min_r) - 2)
        c1 = min(ds.width, math.ceil(max_c) + 2)
        r1 = min(ds.height, math.ceil(max_r) + 2)
        win_w = c1 - c0
        win_h = r1 - r0
        if win_w <= 0 or win_h <= 0 or win_w > 2048 or win_h > 2048:
            return None

        detail = prep.detail
        if shifted_alpha and detail.alpha_band is not None:
            alpha_idx: int | None = detail.alpha_band
        elif ColorInterp.alpha in meta.colorinterp:
            alpha_idx = meta.colorinterp.index(ColorInterp.alpha) + 1
        else:
            alpha_idx = None

        cwin = windows.Window(c0, r0, win_w, win_h)
        alpha_raw: np.ndarray | None = None
        if alpha_idx is not None:
            alpha_dtype = (
                meta.dtypes[alpha_idx - 1] if alpha_idx - 1 < len(meta.dtypes) else band_dtype
            )
            if alpha_dtype == band_dtype:
                arr = np.asarray(ds.read(indexes=[band_idx, alpha_idx], window=cwin))
                elev_raw = arr[0]
                alpha_raw = arr[1]
            else:
                elev_raw = np.asarray(ds.read(band_idx, window=cwin))
                alpha_raw = np.asarray(ds.read(alpha_idx, window=cwin))
        else:
            elev_raw = np.asarray(ds.read(band_idx, window=cwin))

        elev_src = np.asarray(elev_raw, dtype=np.float32)
        valid_src = np.isfinite(elev_src)
        if eff_ds_nodata is not None and math.isfinite(eff_ds_nodata):
            if abs(eff_ds_nodata) <= float(np.finfo(np.float32).max):
                valid_src &= ~np.isclose(elev_src, np.float32(eff_ds_nodata), rtol=1e-6, atol=1e-5)
            else:
                valid_src &= ~np.isclose(elev_raw, eff_ds_nodata, rtol=1e-6, atol=1e-5)

        if alpha_raw is not None:
            valid_src &= np.isfinite(alpha_raw)
            if prep.resampling == "nearest":
                valid_src &= alpha_raw > 0
            elif shifted_alpha:
                if alpha_raw.dtype == np.uint16:
                    valid_src &= alpha_raw >= 65534.5
                elif alpha_raw.dtype == np.uint8:
                    valid_src &= alpha_raw >= 254.5
                elif alpha_raw.dtype == np.int16:
                    valid_src &= alpha_raw >= 32766.5
                else:
                    valid_src &= alpha_raw > 0
            else:
                if alpha_raw.dtype == np.uint8:
                    valid_src &= alpha_raw >= 127.5
                elif alpha_raw.dtype == np.uint16:
                    valid_src &= alpha_raw >= 32767.5
                elif alpha_raw.dtype == np.int16:
                    valid_src &= alpha_raw >= 16383.5
                else:
                    valid_src &= alpha_raw >= 0.5

        if not bool(valid_src.any()):
            return (
                np.empty((size, size), dtype=np.float32),
                np.zeros((size, size), dtype=bool),
            )

        all_valid = bool(valid_src.all())
        fully_inside = (
            (min_c - c0 >= 0.5)
            and (max_c - c0 <= win_w - 0.5)
            and (min_r - r0 >= 0.5)
            and (max_r - r0 <= win_h - 0.5)
        )
        span = float(size - 1)
        aff_a = (ce0 - cw0) / span
        aff_b = (cw1 - cw0) / span
        aff_d = (rn1 - rn0) / span
        aff_e = (rs0 - rn0) / span
        aff = (
            aff_a,
            aff_b,
            cw0 - 0.5 * aff_a - 0.5 * aff_b - c0,
            aff_d,
            aff_e,
            rn0 - 0.5 * aff_d - 0.5 * aff_e - r0,
        )
        pil_res = _PIL_RESAMPLE_MAP[prep.resampling]

        if all_valid and fully_inside:
            warped = Image.fromarray(np.ascontiguousarray(elev_src), mode="F").transform(
                (size, size), Image.Transform.AFFINE, aff, resample=pil_res
            )
            return (
                np.asarray(warped, dtype=np.float32),
                np.ones((size, size), dtype=bool),
            )

        if prep.resampling in ("nearest", "bilinear") and not shifted_alpha:
            w_mask = np.asarray(
                Image.fromarray(valid_src.astype(np.float32), mode="F").transform(
                    (size, size), Image.Transform.AFFINE, aff, resample=pil_res
                ),
                dtype=np.float32,
            )
            valid_out = w_mask > 0.5 if prep.resampling == "nearest" else w_mask >= 0.5
            if not bool(valid_out.any()):
                return (
                    np.empty((size, size), dtype=np.float32),
                    valid_out,
                )
            masked_elev = np.ascontiguousarray(
                np.where(valid_src, elev_src, np.float32(0.0)), dtype=np.float32
            )
            w_d = np.asarray(
                Image.fromarray(masked_elev, mode="F").transform(
                    (size, size), Image.Transform.AFFINE, aff, resample=pil_res
                ),
                dtype=np.float32,
            )
            if prep.resampling == "bilinear":
                raw = np.zeros((size, size), dtype=np.float32)
                raw[valid_out] = w_d[valid_out] / w_mask[valid_out]
            else:
                raw = w_d
            return (raw, valid_out)

        return None

    def render_terrain_tile_prepared(self, prep: _PreparedTerrainRequest) -> tuple[bytes, bool]:
        """Render a vertex-aligned GeographicTilingScheme float32 heightmap tile."""
        if prep.oob_flat:
            return (_flat_terrain_bytes(prep.size, prep.fill), False)

        record = prep.record
        detail = prep.detail
        event: threading.Event | None = None
        is_leader = False
        if self._terrain_cache_enabled:
            wait_event: threading.Event | None = None
            with self._lock:
                cached = self._terrain_cache.get(prep.cache_key)
                if cached is not None:
                    return cached
                existing_event = self._inflight_terrain.get(prep.cache_key)
                if existing_event is None:
                    event = threading.Event()
                    self._inflight_terrain[prep.cache_key] = event
                    is_leader = True
                else:
                    wait_event = existing_event
            if wait_event is not None:
                wait_event.wait(timeout=30.0)
                with self._lock:
                    cached = self._terrain_cache.get(prep.cache_key)
                if cached is not None:
                    return cached

        try:
            start_gen, start_epoch = self._current_generation_and_epoch(detail.id)
            active_path = _active_path(record)
            dst_transform = Affine(
                prep.dx,
                0.0,
                prep.west - prep.dx * 0.5,
                0.0,
                -prep.dy,
                prep.north + prep.dy * 0.5,
            )

            with self._dataset_lease():
                generation, epoch = self._current_generation_and_epoch(detail.id)
                meta = self._load_dataset_meta(
                    detail.id, active_path, generation, epoch, _crs_override(detail)
                )
                if meta.crs is not None and meta.crs.is_geographic:
                    px_w = max(math.hypot(meta.transform.a, meta.transform.b), 1e-12)
                    px_h = max(math.hypot(meta.transform.d, meta.transform.e), 1e-12)
                    res_ratio = min(prep.dx / px_w, prep.dy / px_h)
                else:
                    lat_mid = 0.5 * (prep.south + prep.north)
                    cos_lat = max(0.05, math.cos(math.radians(lat_mid)))
                    tile_res_3857 = prep.dx * (20037508.342789244 / 180.0)
                    if abs(lat_mid) > 85.05:
                        tile_res_3857 *= cos_lat / math.cos(math.radians(85.05))
                    res_ratio = tile_res_3857 / meta.native_res_3857
                ovr_idx = _select_overview_level(meta.overviews, res_ratio)
                ds = self._get_dataset(detail.id, active_path, ovr_idx, generation, epoch)

                band_idx = detail.data_bands[0]
                band_dtype = (
                    meta.dtypes[band_idx - 1] if band_idx <= len(meta.dtypes) else meta.dtypes[0]
                )
                raw_nodata = prep.nodata
                if raw_nodata is None:
                    raw_nodata = detail.default_render_params.nodata
                if raw_nodata is None:
                    raw_nodata = (
                        meta.nodatavals[band_idx - 1]
                        if band_idx - 1 < len(meta.nodatavals)
                        else meta.nodata
                    )
                eff_ds_nodata = _normalize_nodata_for_dtype(raw_nodata, band_dtype)
                has_alpha = detail.alpha_band is not None or ColorInterp.alpha in meta.colorinterp
                shifted_alpha = (
                    detail.alpha_band is not None
                    and len(meta.colorinterp) >= detail.alpha_band
                    and meta.colorinterp[detail.alpha_band - 1] != ColorInterp.alpha
                )

                has_data = False
                raw = np.empty((prep.size, prep.size), dtype=np.float32)
                valid = np.zeros((prep.size, prep.size), dtype=bool)
                fast_res = self._try_read_terrain_tile_fast(
                    ds=ds,
                    meta=meta,
                    prep=prep,
                    band_idx=band_idx,
                    band_dtype=band_dtype,
                    eff_ds_nodata=eff_ds_nodata,
                    shifted_alpha=shifted_alpha,
                )
                if fast_res is not None:
                    raw, valid = fast_res
                    has_data = bool(np.any(valid))
                else:
                    vrt_params: dict[str, Any] = {
                        "src_crs": meta.crs,
                        "crs": _WGS84_CRS,
                        "transform": dst_transform,
                        "width": prep.size,
                        "height": prep.size,
                        "resampling": Resampling[prep.resampling],
                        "dtype": "float32",
                        "NUM_THREADS": "1",
                    }
                    if eff_ds_nodata is not None and not (has_alpha and eff_ds_nodata > 0):
                        vrt_params["nodata"] = float("nan")
                        vrt_params["src_nodata"] = eff_ds_nodata
                        vrt_params["add_alpha"] = False
                    else:
                        vrt_params["add_alpha"] = not has_alpha

                    try:
                        with WarpedVRT(ds, **vrt_params) as vrt:
                            alpha_idx_to_read: int | None = None
                            alpha_mode: str | None = None
                            if ColorInterp.alpha in vrt.colorinterp:
                                alpha_idx_to_read = vrt.colorinterp.index(ColorInterp.alpha) + 1
                                alpha_mode = "ci"
                            elif (
                                detail.alpha_band is not None
                                and len(meta.colorinterp) >= detail.alpha_band
                                and shifted_alpha
                            ):
                                alpha_idx_to_read = detail.alpha_band
                                alpha_mode = "shifted"

                            alpha_band_arr: np.ndarray | None = None
                            if alpha_idx_to_read is not None:
                                masked_both = vrt.read([band_idx, alpha_idx_to_read], masked=True)
                                raw = np.asarray(masked_both.data[0], dtype=np.float32)
                                valid = (~np.ma.getmaskarray(masked_both)[0]) & np.isfinite(raw)
                                alpha_band_arr = np.asarray(masked_both.data[1])
                            else:
                                masked = vrt.read(band_idx, masked=True)
                                raw = np.asarray(masked.data, dtype=np.float32)
                                valid = (~np.ma.getmaskarray(masked)) & np.isfinite(raw)

                            if eff_ds_nodata is not None and math.isfinite(eff_ds_nodata):
                                valid &= ~np.isclose(
                                    raw, np.float32(eff_ds_nodata), rtol=1e-6, atol=1e-5
                                )

                            if alpha_band_arr is not None:
                                valid &= np.isfinite(alpha_band_arr)
                                if prep.resampling == "nearest":
                                    valid &= alpha_band_arr > 0
                                elif alpha_mode == "ci":
                                    if vrt_params.get("add_alpha"):
                                        alpha_dtype = "uint8"
                                    elif ColorInterp.alpha in meta.colorinterp:
                                        alpha_dtype = meta.dtypes[
                                            meta.colorinterp.index(ColorInterp.alpha)
                                        ]
                                    elif (
                                        detail.alpha_band is not None
                                        and detail.alpha_band - 1 < len(meta.dtypes)
                                    ):
                                        alpha_dtype = meta.dtypes[detail.alpha_band - 1]
                                    else:
                                        alpha_dtype = "float32"

                                    if alpha_dtype == "uint8":
                                        valid &= alpha_band_arr >= 127.5
                                    elif alpha_dtype == "uint16":
                                        valid &= alpha_band_arr >= 32767.5
                                    elif alpha_dtype == "int16":
                                        valid &= alpha_band_arr >= 16383.5
                                    else:
                                        valid &= alpha_band_arr > 0.5
                                else:
                                    alpha_dtype = (
                                        meta.dtypes[detail.alpha_band - 1]
                                        if detail.alpha_band is not None
                                        and detail.alpha_band - 1 < len(meta.dtypes)
                                        else "float32"
                                    )
                                    if alpha_dtype == "uint16":
                                        valid &= alpha_band_arr >= 65534.5
                                    elif alpha_dtype == "uint8":
                                        valid &= alpha_band_arr >= 254.5
                                    elif alpha_dtype == "int16":
                                        valid &= alpha_band_arr >= 32766.5
                                    else:
                                        valid &= alpha_band_arr > 0
                        has_data = bool(np.any(valid))
                    except RasterioIOError:
                        raise
                    except (WarpOperationError, RasterioError):
                        has_data = False

            if has_data:
                if prep.explicit_fill:
                    # The global relief mode marks gaps itself and blends them in the browser.
                    heights = np.full((prep.size, prep.size), prep.fill, dtype="<f4")
                    heights[valid] = raw[valid]
                else:
                    pixel_m = (
                        prep.dx
                        * 111_320.0
                        * math.cos(math.radians(0.5 * (prep.south + prep.north)))
                    )
                    heights = _fill_terrain_gaps(raw, valid, prep.floor, pixel_m)
                payload = heights.tobytes()
            else:
                payload = _flat_terrain_bytes(prep.size, prep.fill)

            result = (payload, has_data)
            if self._terrain_cache_enabled:
                with self._lock:
                    if (
                        self._close_epoch == start_epoch
                        and self._layer_generations.get(detail.id, 0) == start_gen
                    ):
                        self._cache_put(self._terrain_cache, prep.cache_key, result)
            return result
        finally:
            if is_leader and event is not None:
                with self._lock:
                    if self._inflight_terrain.get(prep.cache_key) is event:
                        self._inflight_terrain.pop(prep.cache_key, None)
                event.set()

    def render_terrain_tile(
        self,
        *,
        record: StoredLayerRecord,
        z: int,
        x: int,
        y: int,
        size: int = DEFAULT_TERRAIN_SIZE,
        resampling: ResamplingMethod = "bilinear",
        nodata: float | None = None,
        fill: float | None = None,
    ) -> tuple[bytes, bool]:
        """Render a vertex-aligned GeographicTilingScheme float32 heightmap tile."""
        prep = self.prepare_terrain_request(
            record=record,
            z=z,
            x=x,
            y=y,
            size=size,
            resampling=resampling,
            nodata=nodata,
            fill=fill,
        )
        return self.render_terrain_tile_prepared(prep)

    def get_cached_preview(self, record: StoredLayerRecord, max_size: int = 256) -> bytes | None:
        """Fast O(1) preview PNG cache lookup without touching the filesystem."""
        if not self._cache_enabled:
            return None
        path_key = str(record.cog_path if record.cog_path is not None else record.source_path)
        preview_key = (record.detail.id, path_key, max_size, _georef_key(record.detail))
        with self._lock:
            return self._preview_cache.get(preview_key)

    def render_preview(self, record: StoredLayerRecord, max_size: int = 256) -> bytes:
        """Render a PNG thumbnail preview using the layer's default render configuration."""
        detail = record.detail
        start_gen, start_epoch = self._current_generation_and_epoch(detail.id)
        active_path = _active_path(record)
        preview_key = (detail.id, str(active_path), max_size, _georef_key(detail))
        event: threading.Event | None = None
        is_leader = False
        if self._cache_enabled:
            wait_event: threading.Event | None = None
            with self._lock:
                cached_preview = self._preview_cache.get(preview_key)
                if cached_preview is not None:
                    return cached_preview
                existing_event = self._inflight_previews.get(preview_key)
                if existing_event is None:
                    event = threading.Event()
                    self._inflight_previews[preview_key] = event
                    is_leader = True
                else:
                    wait_event = existing_event
            if wait_event is not None:
                wait_event.wait(timeout=30.0)
                with self._lock:
                    cached_preview = self._preview_cache.get(preview_key)
                if cached_preview is not None:
                    return cached_preview

        try:
            defaults = detail.default_render_params
            eff_expr: str | None = None
            expr_bands: list[int] = []
            eff_bidx: list[int] = []
            if defaults.expression and defaults.expression.strip():
                eff_expr, expr_bands = validate_expression(defaults.expression, detail.band_count)
            else:
                fallback_bidx = (
                    detail.data_bands[:3] if len(detail.data_bands) >= 3 else [detail.data_bands[0]]
                )
                eff_bidx = list(defaults.bidx) if defaults.bidx else fallback_bidx

            base_bands = expr_bands if eff_expr is not None else eff_bidx
            with self._dataset_lease():
                generation, epoch = self._current_generation_and_epoch(detail.id)
                meta = self._load_dataset_meta(
                    detail.id, active_path, generation, epoch, _crs_override(detail)
                )

                shifted_alpha = (
                    detail.alpha_band is not None
                    and meta.colorinterp[detail.alpha_band - 1] != ColorInterp.alpha
                )
                primary_band_idx = base_bands[0]
                primary_dtype = (
                    meta.dtypes[primary_band_idx - 1]
                    if primary_band_idx - 1 < len(meta.dtypes)
                    else meta.dtypes[0]
                )
                fallback_nodata = (
                    meta.nodatavals[primary_band_idx - 1]
                    if primary_band_idx - 1 < len(meta.nodatavals)
                    and meta.nodatavals[primary_band_idx - 1] is not None
                    else meta.nodata
                )
                eff_ds_nodata = _normalize_nodata_for_dtype(
                    defaults.nodata if defaults.nodata is not None else fallback_nodata,
                    primary_dtype,
                )
                preview_resampling: ResamplingMethod = (
                    "nearest" if not meta.overviews else defaults.resampling
                )

                data: np.ndarray | None = None
                valid_mask: np.ndarray | None = None

                if (
                    detail.bounds_wgs84 is not None
                    and detail.bounds_wgs84[0] < detail.bounds_wgs84[2]
                    and meta.crs is not None
                ):
                    bw, bs, be, bn = detail.bounds_wgs84
                    try:
                        if meta.crs == _WGS84_CRS:
                            sx0, sy0, sx1, sy1 = bw, bs, be, bn
                        else:
                            sx0, sy0, sx1, sy1 = transform_bounds(
                                _WGS84_CRS, meta.crs, bw, bs, be, bn
                            )
                        full_win = windows.from_bounds(sx0, sy0, sx1, sy1, transform=meta.transform)
                        if full_win.width > 0.0 and full_win.height > 0.0:
                            ratio = max(float(full_win.width), float(full_win.height)) / float(
                                max_size
                            )
                            ovr_idx = _select_overview_level(meta.overviews, ratio, tolerance=1.0)
                            ds = self._get_dataset(
                                detail.id, active_path, ovr_idx, generation, epoch
                            )
                            win = windows.from_bounds(sx0, sy0, sx1, sy1, transform=ds.transform)
                            if win.width > 0.0 and win.height > 0.0:
                                out_h, out_w = _fit_max_size(
                                    float(win.height), float(win.width), max_size
                                )
                                boundless = (
                                    win.col_off < 0
                                    or win.row_off < 0
                                    or (win.col_off + win.width) > ds.width
                                    or (win.row_off + win.height) > ds.height
                                )
                                data, valid_mask = self._read_from_target(
                                    target_ds=ds,
                                    meta=meta,
                                    detail=detail,
                                    base_bands=base_bands,
                                    shifted_alpha=shifted_alpha,
                                    eff_ds_nodata=eff_ds_nodata,
                                    resampling=preview_resampling,
                                    window=win,
                                    out_h=out_h,
                                    out_w=out_w,
                                    boundless=boundless,
                                )
                    except (RasterioError, ValueError):
                        data = None
                        valid_mask = None

                if data is None or valid_mask is None:
                    ratio = max(float(meta.width), float(meta.height)) / float(max_size)
                    ovr_idx = _select_overview_level(meta.overviews, ratio, tolerance=1.0)
                    ds = self._get_dataset(detail.id, active_path, ovr_idx, generation, epoch)
                    out_h, out_w = _fit_max_size(float(ds.height), float(ds.width), max_size)
                    data, valid_mask = self._read_from_target(
                        target_ds=ds,
                        meta=meta,
                        detail=detail,
                        base_bands=base_bands,
                        shifted_alpha=shifted_alpha,
                        eff_ds_nodata=eff_ds_nodata,
                        resampling=preview_resampling,
                        window=None,
                        out_h=out_h,
                        out_w=out_w,
                        boundless=False,
                    )

                if detail.processing_flags.has_colormap and eff_expr is None and len(eff_bidx) == 1:
                    transparent_vals = meta.transparent_palette_values.get(
                        base_bands[0], frozenset()
                    )
                    valid_mask = _apply_transparent_palette_mask(
                        data[0], valid_mask, transparent_vals
                    )

            _, h, w = data.shape
            if not np.any(valid_mask):
                png_bytes = _encode_rgba_png(
                    np.zeros((max(1, h), max(1, w), 4), dtype=np.uint8),
                    self._png_compress_level,
                )
            elif eff_expr is not None:
                band_arrays = {band_idx: data[pos] for pos, band_idx in enumerate(expr_bands)}
                expr_arr = evaluate_expression(eff_expr, band_arrays)
                eff_valid = valid_mask & np.isfinite(expr_arr)
                if not np.any(eff_valid):
                    png_bytes = _encode_rgba_png(
                        np.zeros((max(1, h), max(1, w), 4), dtype=np.uint8),
                        self._png_compress_level,
                    )
                else:
                    rescale_pair = (
                        parse_rescale(defaults.rescale, 1)[0]
                        if defaults.rescale and ";" not in defaults.rescale
                        else (-1.0, 1.0)
                    )
                    cmap_name = defaults.colormap or "rdylgn"
                    rgba = self._render_single_band_rgba(
                        expr_arr, eff_valid, rescale_pair, cmap_name
                    )
                    png_bytes = _encode_rgba_png(rgba, self._png_compress_level)
            elif len(eff_bidx) == 1:
                if defaults.hillshade:
                    rescale_pair = (
                        parse_rescale(defaults.rescale, 1)[0]
                        if defaults.rescale
                        else _default_single_rescale(detail, eff_bidx[0])
                    )
                    cmap_name = defaults.colormap or "terrain"
                    if detail.bounds_wgs84 is not None:
                        west, south, east, north = detail.bounds_wgs84
                        lat_mid = 0.5 * (south + north)
                        cos_lat = max(math.cos(math.radians(lat_mid)), 0.05)
                        lon_span = abs(east - west) if west <= east else (360.0 - west + east)
                        lat_span = max(abs(north - south), 1e-6)
                        dx_m = max((max(lon_span, 1e-6) * 111_320.0 * cos_lat) / max(w, 1), 1e-3)
                        dy_m = max((lat_span * 111_320.0) / max(h, 1), 1e-3)
                    else:
                        gsd = detail.gsd_meters or 1.0
                        dx_m = gsd
                        dy_m = gsd
                    elev_pad = np.pad(data[0], pad_width=1, mode="edge")
                    valid_pad = np.pad(valid_mask, pad_width=1, mode="edge")
                    shade = _compute_horn_hillshade_grid(
                        elev_buf=elev_pad,
                        valid_buf=valid_pad,
                        buf=1,
                        out_h=h,
                        out_w=w,
                        dx_m=dx_m,
                        dy_m=dy_m,
                        azimuth=defaults.azimuth,
                        altitude=defaults.altitude,
                        z_factor=defaults.z_factor,
                    )
                    rgba = self._render_hillshade_rgba(
                        data[0], valid_mask, shade, rescale_pair, cmap_name
                    )
                elif detail.raster_kind == "categorical" and defaults.colormap is None:
                    rgba = _apply_categories_rgba(data[0], valid_mask, detail.categories)
                else:
                    rescale_pair = (
                        parse_rescale(defaults.rescale, 1)[0]
                        if defaults.rescale
                        else _default_single_rescale(detail, eff_bidx[0])
                    )
                    rgba = self._render_single_band_rgba(
                        data[0], valid_mask, rescale_pair, defaults.colormap
                    )
                png_bytes = _encode_rgba_png(rgba, self._png_compress_level)
            else:
                rgb_rescale = (
                    parse_rescale(defaults.rescale, 3)
                    if defaults.rescale
                    else (
                        _default_rgb_rescale(detail, eff_bidx) if detail.dtype != "uint8" else None
                    )
                )
                rgba = self._render_rgb_rgba(data[:3], valid_mask, detail.dtype, rgb_rescale)
                png_bytes = _encode_rgba_png(rgba, self._png_compress_level)

            if self._cache_enabled:
                with self._lock:
                    if (
                        self._close_epoch == start_epoch
                        and self._layer_generations.get(detail.id, 0) == start_gen
                    ):
                        self._cache_put(self._preview_cache, preview_key, png_bytes)
            return png_bytes
        finally:
            if is_leader and event is not None:
                with self._lock:
                    if self._inflight_previews.get(preview_key) is event:
                        self._inflight_previews.pop(preview_key, None)
                event.set()

    def query_point(
        self,
        record: StoredLayerRecord,
        lon: float,
        lat: float,
        expression: str | None = None,
    ) -> PointQueryResponse:
        """Sample raw band values and optional expression / category label at WGS84 (lon, lat)."""
        detail = record.detail
        if expression is not None and expression.strip():
            cleaned_expr, expr_bands = validate_expression(expression, detail.band_count)
        else:
            cleaned_expr, expr_bands = None, []

        if detail.bounds_wgs84 is not None:
            west, south, east, north = detail.bounds_wgs84
            lon_in = (west <= lon <= east) if west <= east else (lon >= west or lon <= east)
            if not lon_in or lat < south or lat > north:
                raise LookupError("Coordinate is outside layer bounds.")

        active_path = _active_path(record)
        eff_nodata = detail.default_render_params.nodata

        sample_bands = list(detail.data_bands)
        for b in expr_bands:
            if b not in sample_bands and 1 <= b <= detail.band_count:
                sample_bands.append(b)

        with self._dataset_lease():
            generation, epoch = self._current_generation_and_epoch(detail.id)
            meta = self._load_dataset_meta(
                detail.id, active_path, generation, epoch, _crs_override(detail)
            )
            ds = self._get_dataset(detail.id, active_path, -1, generation, epoch)

            if meta.crs is None or meta.crs == _WGS84_CRS:
                x, y = lon, lat
            else:
                transformer = self._get_transformer(meta.crs_wkt)
                x, y = transformer.transform(lon, lat)

            if not (math.isfinite(x) and math.isfinite(y)):
                raise LookupError("Coordinate is outside layer bounds.")

            left, bottom, right, top = meta.bounds
            min_x, max_x = (left, right) if left <= right else (right, left)
            min_y, max_y = (bottom, top) if bottom <= top else (top, bottom)
            if not (min_x <= x <= max_x and min_y <= y <= max_y):
                raise LookupError("Coordinate is outside layer bounds.")

            row, col = ds.index(x, y)
            if row < 0 or row >= ds.height or col < 0 or col >= ds.width:
                raise LookupError("Coordinate is outside layer bounds.")

            shifted_alpha = (
                detail.alpha_band is not None
                and meta.colorinterp[detail.alpha_band - 1] != ColorInterp.alpha
            )
            read_indexes = list(sample_bands)
            alpha_pos: int | None = None
            if shifted_alpha and detail.alpha_band is not None:
                if detail.alpha_band in read_indexes:
                    alpha_pos = read_indexes.index(detail.alpha_band)
                else:
                    read_indexes.append(detail.alpha_band)
                    alpha_pos = len(read_indexes) - 1

            transparent_vals: frozenset[int] = (
                meta.transparent_palette_values.get(detail.data_bands[0], frozenset())
                if detail.processing_flags.has_colormap and detail.data_bands
                else frozenset()
            )

            sample_arr = next(ds.sample([(x, y)], indexes=read_indexes, masked=not shifted_alpha))
            raw_vals = np.asarray(
                sample_arr.data if isinstance(sample_arr, np.ma.MaskedArray) else sample_arr
            )

        if shifted_alpha and alpha_pos is not None:
            alpha_val = float(raw_vals[alpha_pos])
            alpha_ok = alpha_val > 0.0
            band_mask = np.full(len(sample_bands), not alpha_ok, dtype=bool)
        else:
            raw_mask = np.ma.getmaskarray(sample_arr)
            band_mask = np.asarray(raw_mask[: len(sample_bands)], dtype=bool)

        band_values: dict[str, float | None] = {}
        numeric_by_band: dict[int, float] = {}
        data_band_set = set(detail.data_bands)
        primary_band = detail.data_bands[0] if detail.data_bands else None
        for pos, band_idx in enumerate(sample_bands):
            val = float(raw_vals[pos])
            is_masked = bool(band_mask[pos]) or not math.isfinite(val)
            band_dtype = (
                meta.dtypes[band_idx - 1] if band_idx - 1 < len(meta.dtypes) else meta.dtypes[0]
            )
            raw_band_nodata = (
                eff_nodata
                if eff_nodata is not None
                else (
                    meta.nodatavals[band_idx - 1]
                    if band_idx - 1 < len(meta.nodatavals)
                    and meta.nodatavals[band_idx - 1] is not None
                    else meta.nodata
                )
            )
            band_nodata = _normalize_nodata_for_dtype(raw_band_nodata, band_dtype)
            if not is_masked and band_nodata is not None and math.isfinite(band_nodata):
                if band_dtype == "float32":
                    is_masked = math.isclose(
                        val, float(np.float32(band_nodata)), rel_tol=1e-6, abs_tol=1e-5
                    )
                else:
                    is_masked = val == band_nodata
            if (
                not is_masked
                and transparent_vals
                and primary_band is not None
                and band_idx == primary_band
                and int(round(val)) in transparent_vals
            ):
                is_masked = True
            if is_masked:
                if band_idx in data_band_set:
                    band_values[f"b{band_idx}"] = None
            else:
                numeric_by_band[band_idx] = val
                if band_idx in data_band_set:
                    band_values[f"b{band_idx}"] = round(val, 6)

        expression_value: float | None = None
        if cleaned_expr is not None and all(b in numeric_by_band for b in expr_bands):
            arr_map = {b: np.array([numeric_by_band[b]], dtype=np.float64) for b in expr_bands}
            eval_res = float(evaluate_expression(cleaned_expr, arr_map)[0])
            if math.isfinite(eval_res):
                expression_value = round(eval_res, 6)

        category_label: str | None = None
        if detail.raster_kind == "categorical" and detail.categories:
            primary_val = numeric_by_band.get(detail.data_bands[0])
            if primary_val is not None:
                int_val = int(round(primary_val))
                for cat in detail.categories:
                    if cat.value == int_val:
                        category_label = cat.label
                        break

        return PointQueryResponse(
            layer_id=detail.id,
            lon=lon,
            lat=lat,
            band_values=band_values,
            expression_value=expression_value,
            category_label=category_label,
        )
