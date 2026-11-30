"""Five-class GeoTIFF taxonomy classifier and default render/preset generator."""

from __future__ import annotations

import math
import re
from dataclasses import dataclass

import numpy as np

from app.schemas import (
    BandStats,
    CategoryItem,
    ComplexityTier,
    ContinuousSubKind,
    RasterKind,
    RenderParams,
    SpectralPreset,
)

# 32-color CVD-safe discrete palette (Okabe-Ito + Paul Tol vibrant/muted extensions)
CVD_SAFE_PALETTE: tuple[str, ...] = (
    "#0072B2",
    "#E69F00",
    "#009E73",
    "#CC79A7",
    "#56B4E9",
    "#D55E00",
    "#F0E442",
    "#332288",
    "#117733",
    "#88CCEE",
    "#DDCC77",
    "#CC6677",
    "#44AA99",
    "#AA4499",
    "#882255",
    "#661100",
    "#6699CC",
    "#AA4466",
    "#999933",
    "#EE7733",
    "#0077BB",
    "#33BBEE",
    "#009988",
    "#EE3377",
    "#CC3311",
    "#BBBBBB",
    "#228833",
    "#4477AA",
    "#66CCEE",
    "#AA3377",
    "#EE6677",
    "#222255",
)

_ELEVATION_RE = re.compile(
    r"(?:^|[^a-zа-яё])(dem|dtm|dsm|elev|height|relief|srtm|alos|aster|рельеф|высот)",
    re.IGNORECASE,
)
_THERMAL_RE = re.compile(
    r"(?:^|[^a-zа-яё])(therm|thermal|lwir|tir|flir|heat|temp|тепл)",
    re.IGNORECASE,
)
_INDEX_RE = re.compile(
    r"(?:^|[^a-zа-яё])(ndvi|ndre|ndwi|gndvi|evi|savi|index|индекс)",
    re.IGNORECASE,
)
_CIR_RE = re.compile(r"(?:^|[^a-zа-яё])cir(?:[^a-zа-яё]|$)", re.IGNORECASE)
_SEQUOIA_RE = re.compile(r"sequoia", re.IGNORECASE)

_INT_DTYPES = frozenset({"uint8", "int8", "uint16", "int16", "uint32", "int32"})
_FLOAT_DTYPES = frozenset({"float32", "float64"})
_ELEV_NODATA_SENTINELS = (-32767.0, -32768.0, -9999.0)


@dataclass(frozen=True)
class ClassificationResult:
    """Output of automatic raster classification and preset synthesis."""

    complexity_tier: ComplexityTier
    raster_kind: RasterKind
    sub_kind: ContinuousSubKind | None
    categories: list[CategoryItem] | None
    spectral_presets: list[SpectralPreset]
    default_render_params: RenderParams


def _as_float_nodata(nodata: float | str | None) -> float | None:
    if isinstance(nodata, int | float):
        val = float(nodata)
        return val if math.isfinite(val) else None
    if isinstance(nodata, str):
        try:
            val = float(nodata)
        except ValueError:
            return None
        return val if math.isfinite(val) else None
    return None


def _rgba_to_hex(rgba: tuple[int, int, int, int]) -> str:
    r, g, b, _ = rgba
    return f"#{r:02X}{g:02X}{b:02X}"


def _format_num(value: float) -> str:
    rounded = round(float(value), 4)
    if rounded == 0.0:
        return "0"
    if abs(rounded - round(rounded)) < 1e-6:
        return str(int(round(rounded)))
    return f"{rounded:g}"


def _format_single_rescale(stat: BandStats | None) -> str | None:
    if stat is None or stat.valid_percent <= 0.0:
        return None
    lo, hi = stat.p2, stat.p98
    if hi <= lo:
        lo, hi = stat.min, stat.max
    if hi <= lo:
        hi = lo + 1.0
    lo_s = _format_num(lo)
    hi_s = _format_num(hi)
    if lo_s == hi_s:
        lo_s, hi_s = f"{lo:.6g}", f"{hi:.6g}"
        if lo_s == hi_s:
            lo_s, hi_s = f"{lo:.10g}", f"{hi:.10g}"
    return f"{lo_s},{hi_s}"


def _format_multi_rescale(
    bidx: list[int],
    stats_by_idx: dict[int, BandStats],
    dtype: str,
) -> str:
    parts: list[str] = []
    fallback_hi = "255" if dtype == "uint8" else "65535" if dtype == "uint16" else "1"
    for idx in bidx:
        pair = _format_single_rescale(stats_by_idx.get(idx))
        parts.append(pair if pair is not None else f"0,{fallback_hi}")
    return ";".join(parts)


def _combined_text(display_name: str, descriptions: list[str | None]) -> str:
    parts = [display_name]
    for desc in descriptions:
        if desc:
            parts.append(desc)
    return " ".join(parts)


def _has_elevation_signal(
    dtype: str,
    nodata_val: float | None,
    crs_wkt: str | None,
    tags: dict[str, str],
    text: str,
) -> bool:
    if dtype not in ("float32", "float64", "int16", "uint16"):
        return False
    if (
        dtype != "uint16"
        and nodata_val is not None
        and any(abs(nodata_val - s) < 1e-6 for s in _ELEV_NODATA_SENTINELS)
    ):
        return True
    if crs_wkt is not None:
        upper_wkt = crs_wkt.upper()
        if any(token in upper_wkt for token in ("VERT_CS", "VERTCRS", "VERTICALUNITS", "VERTICAL")):
            return True
    if any("vertical" in k.lower() for k in tags):
        return True
    return bool(_ELEVATION_RE.search(text))


def _build_categories(
    embedded_colormap: dict[int, tuple[int, int, int, int]] | None,
    primary_band_sample: np.ndarray | None,
) -> list[CategoryItem]:
    transparent_vals: set[int] = (
        {k for k, rgba in embedded_colormap.items() if rgba[3] == 0} if embedded_colormap else set()
    )
    counts_by_val: dict[int, int] = {}
    total_valid = 0
    if primary_band_sample is not None and primary_band_sample.size > 0:
        int_vals = np.rint(primary_band_sample).astype(np.int64)
        uniq, counts = np.unique(int_vals, return_counts=True)
        for u, c in zip(uniq.tolist(), counts.tolist(), strict=True):
            val_int = int(u)
            if val_int in transparent_vals:
                continue
            cnt_int = int(c)
            counts_by_val[val_int] = cnt_int
            total_valid += cnt_int

    ordered_values: list[int]
    if counts_by_val:
        ordered_values = sorted(counts_by_val.keys())[:32]
    elif embedded_colormap:
        ordered_values = sorted(k for k in embedded_colormap if k not in transparent_vals)[:32]
    else:
        ordered_values = []

    categories: list[CategoryItem] = []
    for idx, val in enumerate(ordered_values):
        if embedded_colormap and val in embedded_colormap:
            color_hex = _rgba_to_hex(embedded_colormap[val])
        else:
            color_hex = CVD_SAFE_PALETTE[idx % len(CVD_SAFE_PALETTE)]
        pixel_percent: float | None = None
        if total_valid > 0 and val in counts_by_val:
            pixel_percent = round((counts_by_val[val] / total_valid) * 100.0, 2)
        categories.append(
            CategoryItem(
                value=val,
                label=f"Class {val}",
                color_hex=color_hex,
                pixel_percent=pixel_percent,
            )
        )
    return categories


def _find_band_by_keywords(
    data_bands: list[int],
    descriptions: list[str | None],
    keywords: tuple[str, ...],
) -> int | None:
    searching_rededge = any("rededge" in kw or "red edge" in kw for kw in keywords)
    searching_infrared = any("infrared" in kw for kw in keywords)
    for idx in data_bands:
        desc = descriptions[idx - 1] if idx - 1 < len(descriptions) else None
        if not desc:
            continue
        lowered = desc.lower()
        for kw in keywords:
            if kw == "red" and (
                (not searching_rededge and ("rededge" in lowered or "red edge" in lowered))
                or (not searching_infrared and "infrared" in lowered)
            ):
                continue
            if kw in lowered:
                return idx
    return None


def _build_multispectral_presets(
    data_bands: list[int],
    dtype: str,
    display_name: str,
    descriptions: list[str | None],
    stats_by_idx: dict[int, BandStats],
    nodata_val: float | None,
) -> tuple[list[SpectralPreset], RenderParams]:
    presets: list[SpectralPreset] = []
    n_bands = len(data_bands)
    text = _combined_text(display_name, descriptions)

    if n_bands >= 5:
        blue = _find_band_by_keywords(data_bands, descriptions, ("blue", "475")) or data_bands[0]
        green = _find_band_by_keywords(data_bands, descriptions, ("green", "560")) or data_bands[1]
        red = _find_band_by_keywords(data_bands, descriptions, ("red", "668")) or data_bands[2]
        re_band = (
            _find_band_by_keywords(data_bands, descriptions, ("rededge", "red edge", "717"))
            or data_bands[3]
        )
        nir = _find_band_by_keywords(data_bands, descriptions, ("nir", "840")) or data_bands[4]
        if len({blue, green, red, re_band, nir}) != 5:
            blue, green, red, re_band, nir = data_bands[:5]

        rgb_bidx = [red, green, blue]
        cir_bidx = [nir, red, green]
        rgb_rescale = _format_multi_rescale(rgb_bidx, stats_by_idx, dtype)
        cir_rescale = _format_multi_rescale(cir_bidx, stats_by_idx, dtype)

        presets.extend(
            [
                SpectralPreset(
                    id="true_color",
                    name=f"True Color (RGB: {red},{green},{blue})",
                    mode="rgb",
                    bidx=rgb_bidx,
                    expression=None,
                    rescale=rgb_rescale,
                    colormap=None,
                ),
                SpectralPreset(
                    id="cir",
                    name=f"False Color CIR ({nir},{red},{green})",
                    mode="rgb",
                    bidx=cir_bidx,
                    expression=None,
                    rescale=cir_rescale,
                    colormap=None,
                ),
                SpectralPreset(
                    id="ndvi",
                    name="NDVI ((NIR-Red)/(NIR+Red))",
                    mode="expression",
                    bidx=None,
                    expression=f"(b{nir}-b{red})/(b{nir}+b{red})",
                    rescale="-0.2,0.9",
                    colormap="rdylgn",
                ),
                SpectralPreset(
                    id="ndre",
                    name="NDRE ((NIR-RE)/(NIR+RE))",
                    mode="expression",
                    bidx=None,
                    expression=f"(b{nir}-b{re_band})/(b{nir}+b{re_band})",
                    rescale="-0.2,0.7",
                    colormap="viridis",
                ),
            ]
        )
        default_render = RenderParams(
            bidx=rgb_bidx,
            expression=None,
            rescale=rgb_rescale,
            colormap=None,
            hillshade=False,
            resampling="bilinear",
            nodata=nodata_val,
        )
        return presets, default_render

    if n_bands == 4:
        b1, b2, b3, b4 = data_bands
        if _SEQUOIA_RE.search(text):
            # Parrot Sequoia: Green, Red, RedEdge, NIR (no Blue band)
            cir_bidx = [b4, b2, b1]
            re_bidx = [b3, b2, b1]
            cir_rescale = _format_multi_rescale(cir_bidx, stats_by_idx, dtype)
            re_rescale = _format_multi_rescale(re_bidx, stats_by_idx, dtype)
            presets.extend(
                [
                    SpectralPreset(
                        id="cir",
                        name=f"False Color CIR ({b4},{b2},{b1})",
                        mode="rgb",
                        bidx=cir_bidx,
                        expression=None,
                        rescale=cir_rescale,
                        colormap=None,
                    ),
                    SpectralPreset(
                        id="rededge",
                        name=f"RedEdge Composite ({b3},{b2},{b1})",
                        mode="rgb",
                        bidx=re_bidx,
                        expression=None,
                        rescale=re_rescale,
                        colormap=None,
                    ),
                    SpectralPreset(
                        id="ndvi",
                        name="NDVI ((NIR-Red)/(NIR+Red))",
                        mode="expression",
                        bidx=None,
                        expression=f"(b{b4}-b{b2})/(b{b4}+b{b2})",
                        rescale="-0.2,0.9",
                        colormap="rdylgn",
                    ),
                    SpectralPreset(
                        id="ndre",
                        name="NDRE ((NIR-RE)/(NIR+RE))",
                        mode="expression",
                        bidx=None,
                        expression=f"(b{b4}-b{b3})/(b{b4}+b{b3})",
                        rescale="-0.2,0.7",
                        colormap="viridis",
                    ),
                ]
            )
            default_render = RenderParams(
                bidx=cir_bidx,
                expression=None,
                rescale=cir_rescale,
                colormap=None,
                hillshade=False,
                resampling="bilinear",
                nodata=nodata_val,
            )
            return presets, default_render

        kw_blue = _find_band_by_keywords(
            data_bands, descriptions, ("blue", "b02", "b2", "475", "490")
        )
        kw_green = _find_band_by_keywords(data_bands, descriptions, ("green", "b03", "b3", "560"))
        kw_red = _find_band_by_keywords(
            data_bands, descriptions, ("red", "b04", "b4", "665", "668")
        )
        kw_re = _find_band_by_keywords(
            data_bands, descriptions, ("rededge", "red edge", "717", "705")
        )
        kw_nir = _find_band_by_keywords(
            data_bands, descriptions, ("nir", "near infrared", "b08", "b8", "840", "842")
        )

        if (
            kw_blue is None
            and kw_green is not None
            and kw_red is not None
            and kw_re is not None
            and kw_nir is not None
            and len({kw_green, kw_red, kw_re, kw_nir}) == 4
        ):
            cir_bidx = [kw_nir, kw_red, kw_green]
            re_bidx = [kw_re, kw_red, kw_green]
            cir_rescale = _format_multi_rescale(cir_bidx, stats_by_idx, dtype)
            re_rescale = _format_multi_rescale(re_bidx, stats_by_idx, dtype)
            presets.extend(
                [
                    SpectralPreset(
                        id="cir",
                        name=f"False Color CIR ({kw_nir},{kw_red},{kw_green})",
                        mode="rgb",
                        bidx=cir_bidx,
                        expression=None,
                        rescale=cir_rescale,
                        colormap=None,
                    ),
                    SpectralPreset(
                        id="rededge",
                        name=f"RedEdge Composite ({kw_re},{kw_red},{kw_green})",
                        mode="rgb",
                        bidx=re_bidx,
                        expression=None,
                        rescale=re_rescale,
                        colormap=None,
                    ),
                    SpectralPreset(
                        id="ndvi",
                        name="NDVI ((NIR-Red)/(NIR+Red))",
                        mode="expression",
                        bidx=None,
                        expression=f"(b{kw_nir}-b{kw_red})/(b{kw_nir}+b{kw_red})",
                        rescale="-0.2,0.9",
                        colormap="rdylgn",
                    ),
                    SpectralPreset(
                        id="ndre",
                        name="NDRE ((NIR-RE)/(NIR+RE))",
                        mode="expression",
                        bidx=None,
                        expression=f"(b{kw_nir}-b{kw_re})/(b{kw_nir}+b{kw_re})",
                        rescale="-0.2,0.7",
                        colormap="viridis",
                    ),
                ]
            )
            default_render = RenderParams(
                bidx=cir_bidx,
                expression=None,
                rescale=cir_rescale,
                colormap=None,
                hillshade=False,
                resampling="bilinear",
                nodata=nodata_val,
            )
            return presets, default_render

        if (
            kw_blue is not None
            and kw_green is not None
            and kw_red is not None
            and kw_nir is not None
            and len({kw_blue, kw_green, kw_red, kw_nir}) == 4
        ):
            rgb_bidx = [kw_red, kw_green, kw_blue]
            cir_bidx = [kw_nir, kw_red, kw_green]
            ndvi_red, ndvi_nir = kw_red, kw_nir
        else:
            rgb_bidx = [b1, b2, b3]
            cir_bidx = [b4, b1, b2]
            ndvi_red, ndvi_nir = b1, b4

        rgb_rescale = _format_multi_rescale(rgb_bidx, stats_by_idx, dtype)
        cir_rescale = _format_multi_rescale(cir_bidx, stats_by_idx, dtype)
        presets.extend(
            [
                SpectralPreset(
                    id="true_color",
                    name=f"True Color (RGB: {rgb_bidx[0]},{rgb_bidx[1]},{rgb_bidx[2]})",
                    mode="rgb",
                    bidx=rgb_bidx,
                    expression=None,
                    rescale=rgb_rescale,
                    colormap=None,
                ),
                SpectralPreset(
                    id="cir",
                    name=f"False Color CIR ({cir_bidx[0]},{cir_bidx[1]},{cir_bidx[2]})",
                    mode="rgb",
                    bidx=cir_bidx,
                    expression=None,
                    rescale=cir_rescale,
                    colormap=None,
                ),
                SpectralPreset(
                    id="ndvi",
                    name="NDVI ((NIR-Red)/(NIR+Red))",
                    mode="expression",
                    bidx=None,
                    expression=f"(b{ndvi_nir}-b{ndvi_red})/(b{ndvi_nir}+b{ndvi_red})",
                    rescale="-0.2,0.9",
                    colormap="rdylgn",
                ),
            ]
        )
        default_render = RenderParams(
            bidx=rgb_bidx,
            expression=None,
            rescale=rgb_rescale,
            colormap=None,
            hillshade=False,
            resampling="bilinear",
            nodata=nodata_val,
        )
        return presets, default_render

    if n_bands == 3:
        b1, b2, b3 = data_bands
        bidx = [b1, b2, b3]
        rescale = _format_multi_rescale(bidx, stats_by_idx, dtype)
        if _CIR_RE.search(text):
            presets.extend(
                [
                    SpectralPreset(
                        id="cir",
                        name=f"CIR Composite ({b1},{b2},{b3})",
                        mode="rgb",
                        bidx=bidx,
                        expression=None,
                        rescale=rescale,
                        colormap=None,
                    ),
                    SpectralPreset(
                        id="ndvi",
                        name="NDVI ((NIR-Red)/(NIR+Red))",
                        mode="expression",
                        bidx=None,
                        expression=f"(b{b1}-b{b2})/(b{b1}+b{b2})",
                        rescale="-0.2,0.9",
                        colormap="rdylgn",
                    ),
                ]
            )
        else:
            presets.append(
                SpectralPreset(
                    id="true_color",
                    name=f"Composite ({b1},{b2},{b3})",
                    mode="rgb",
                    bidx=bidx,
                    expression=None,
                    rescale=rescale,
                    colormap=None,
                )
            )
        default_render = RenderParams(
            bidx=bidx,
            expression=None,
            rescale=rescale,
            colormap=None,
            hillshade=False,
            resampling="bilinear",
            nodata=nodata_val,
        )
        return presets, default_render

    # 2-band multispectral fallback
    primary = data_bands[0]
    rescale_single = _format_single_rescale(stats_by_idx.get(primary))
    default_render = RenderParams(
        bidx=[primary],
        expression=None,
        rescale=rescale_single,
        colormap="viridis",
        hillshade=False,
        resampling="bilinear",
        nodata=nodata_val,
    )
    return presets, default_render


def classify_raster(
    *,
    data_bands: list[int],
    dtype: str,
    has_colormap: bool,
    embedded_colormap: dict[int, tuple[int, int, int, int]] | None,
    nodata: float | str | None,
    crs_wkt: str | None,
    tags: dict[str, str],
    display_name: str,
    descriptions: list[str | None],
    bands_stats: list[BandStats],
    primary_band_sample: np.ndarray | None,
) -> ClassificationResult:
    """Classify a GeoTIFF into the 5-class taxonomy and build default render parameters."""
    nodata_val = _as_float_nodata(nodata)
    stats_by_idx = {stat.band_index: stat for stat in bands_stats}
    text = _combined_text(display_name, descriptions)
    primary_band = data_bands[0]
    primary_stat = stats_by_idx.get(primary_band)

    is_discrete_sample = False
    if (
        not has_colormap
        and len(data_bands) == 1
        and dtype in _INT_DTYPES
        and not _has_elevation_signal(dtype, nodata_val, crs_wkt, tags, text)
        and not _THERMAL_RE.search(text)
        and primary_band_sample is not None
        and primary_band_sample.size > 0
    ):
        unique_count = int(np.unique(np.rint(primary_band_sample).astype(np.int64)).size)
        is_discrete_sample = 2 <= unique_count <= 32

    # 1. Categorical
    if has_colormap or is_discrete_sample:
        categories = _build_categories(embedded_colormap, primary_band_sample)
        return ClassificationResult(
            complexity_tier="complex",
            raster_kind="categorical",
            sub_kind=None,
            categories=categories,
            spectral_presets=[],
            default_render_params=RenderParams(
                bidx=[primary_band],
                expression=None,
                rescale=None,
                colormap=None,
                hillshade=False,
                resampling="nearest",
                nodata=nodata_val,
            ),
        )

    # 2. RGB Ortho (simple)
    if len(data_bands) == 3 and dtype == "uint8":
        return ClassificationResult(
            complexity_tier="simple",
            raster_kind="rgb_ortho",
            sub_kind=None,
            categories=None,
            spectral_presets=[],
            default_render_params=RenderParams(
                bidx=list(data_bands),
                expression=None,
                rescale=None,
                colormap=None,
                hillshade=False,
                resampling="bilinear",
                nodata=nodata_val,
            ),
        )

    # 3 & 4. Single-band DEM or Continuous (thermal / index / generic)
    if len(data_bands) == 1:
        rescale_str = _format_single_rescale(primary_stat)
        if _has_elevation_signal(dtype, nodata_val, crs_wkt, tags, text):
            return ClassificationResult(
                complexity_tier="medium",
                raster_kind="dem_elevation",
                sub_kind="elevation",
                categories=None,
                spectral_presets=[],
                default_render_params=RenderParams(
                    bidx=[primary_band],
                    expression=None,
                    rescale=rescale_str,
                    colormap="terrain",
                    hillshade=True,
                    azimuth=315.0,
                    altitude=45.0,
                    z_factor=1.0,
                    resampling="bilinear",
                    nodata=nodata_val,
                ),
            )

        is_thermal = bool(_THERMAL_RE.search(text)) or (
            dtype == "uint16"
            and primary_stat is not None
            and primary_stat.valid_percent > 0.0
            and 2000.0 <= primary_stat.min <= 20000.0
            and primary_stat.max <= 30000.0
        )
        if is_thermal:
            sub_kind: ContinuousSubKind = "thermal"
            colormap = "inferno"
        elif (
            dtype in _FLOAT_DTYPES
            and (
                (
                    primary_stat is not None
                    and primary_stat.valid_percent > 0.0
                    and primary_stat.min >= -1.05
                    and primary_stat.max <= 1.05
                )
                or bool(_INDEX_RE.search(text))
            )
        ) or bool(_INDEX_RE.search(text)):
            sub_kind = "index"
            colormap = "rdylgn"
            if rescale_str is None:
                rescale_str = "-0.2,0.9"
        else:
            sub_kind = "generic"
            colormap = "viridis"

        return ClassificationResult(
            complexity_tier="medium",
            raster_kind="single_band_continuous",
            sub_kind=sub_kind,
            categories=None,
            spectral_presets=[],
            default_render_params=RenderParams(
                bidx=[primary_band],
                expression=None,
                rescale=rescale_str,
                colormap=colormap,
                hillshade=False,
                resampling="bilinear",
                nodata=nodata_val,
            ),
        )

    # 5. Multispectral (complex)
    spectral_presets, default_render = _build_multispectral_presets(
        data_bands=data_bands,
        dtype=dtype,
        display_name=display_name,
        descriptions=descriptions,
        stats_by_idx=stats_by_idx,
        nodata_val=nodata_val,
    )
    return ClassificationResult(
        complexity_tier="complex",
        raster_kind="multispectral",
        sub_kind=None,
        categories=None,
        spectral_presets=spectral_presets,
        default_render_params=default_render,
    )
