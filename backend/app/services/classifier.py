"""Five-class GeoTIFF taxonomy classifier and default render/preset generator."""

from __future__ import annotations

import math
import re
from dataclasses import dataclass, field, replace

import numpy as np

from app.schemas import (
    BandStats,
    CategoryItem,
    ClassificationStep,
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
    trace: list[ClassificationStep] = field(default_factory=list)


class _Trace:
    """Collects the decision path so the UI can show why a raster got its kind."""

    def __init__(self) -> None:
        self.steps: list[ClassificationStep] = []

    def add(self, step_id: str, question: str, passed: bool, evidence: str) -> bool:
        self.steps.append(
            ClassificationStep(id=step_id, question=question, passed=passed, evidence=evidence)
        )
        return passed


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
    # Not plain ":g": its 6 significant digits turn 1000004.93 into "1e+06".
    return f"{rounded:.15g}"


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


def _elevation_reason(
    dtype: str,
    nodata_val: float | None,
    crs_wkt: str | None,
    tags: dict[str, str],
    text: str,
) -> str | None:
    """Why the single band looks like heights, or None when nothing points to a DEM."""
    if dtype not in ("float32", "float64", "int16", "uint16"):
        return None
    if (
        dtype != "uint16"
        and nodata_val is not None
        and any(abs(nodata_val - s) < 1e-6 for s in _ELEV_NODATA_SENTINELS)
    ):
        return f"{dtype}, nodata = {_format_num(nodata_val)}: так помечают пустоты в DEM"
    if crs_wkt is not None:
        upper_wkt = crs_wkt.upper()
        if any(token in upper_wkt for token in ("VERT_CS", "VERTCRS", "VERTICALUNITS", "VERTICAL")):
            return f"{dtype}, в CRS есть вертикальная система координат"
    if any("vertical" in k.lower() for k in tags):
        return f"{dtype}, в тегах указаны вертикальные единицы"
    match = _ELEVATION_RE.search(text)
    if match:
        return f"{dtype}, в имени есть «{match.group(1)}»"
    return None


def _has_elevation_signal(
    dtype: str,
    nodata_val: float | None,
    crs_wkt: str | None,
    tags: dict[str, str],
    text: str,
) -> bool:
    return _elevation_reason(dtype, nodata_val, crs_wkt, tags, text) is not None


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


_VEGETATION_TOP_SHARE = 5.0
_MIN_SPECTRAL_PIXELS = 50
_MIN_SPECTRAL_MARGIN = 0.2


def detect_nir_rededge(
    band_samples: np.ndarray | None,
    red_pos: int,
    first_pos: int,
    second_pos: int,
) -> tuple[int, int, float] | None:
    """Tell NIR from RedEdge by the vegetation signature (Red < RedEdge < NIR).

    ``band_samples`` holds co-located valid pixels, one row per data band. Among the 5 % most
    vegetated pixels (largest max(first, second) / red ratio) the brighter of the two bands is
    NIR. Returns (nir_pos, rededge_pos, share_of_votes) or None when there is too little data.
    """
    if band_samples is None or band_samples.ndim != 2:
        return None
    if max(red_pos, first_pos, second_pos) >= band_samples.shape[0]:
        return None
    if band_samples.shape[1] < _MIN_SPECTRAL_PIXELS:
        return None
    red = band_samples[red_pos].astype(np.float64)
    first = band_samples[first_pos].astype(np.float64)
    second = band_samples[second_pos].astype(np.float64)
    ratio = np.maximum(first, second) / np.maximum(red, 1e-6)
    top = ratio >= np.percentile(ratio, 100.0 - _VEGETATION_TOP_SHARE)
    if int(top.sum()) < 10:
        return None
    first_brighter = float(np.mean(first[top] > second[top]))
    second_brighter = float(np.mean(first[top] < second[top]))
    # Equal or near-equal bands (duplicates, constants, a black margin) carry no evidence.
    if abs(first_brighter - second_brighter) < _MIN_SPECTRAL_MARGIN:
        return None
    if first_brighter > second_brighter:
        return first_pos, second_pos, first_brighter
    return second_pos, first_pos, second_brighter


_NORMALIZED_DIFF_RE = re.compile(r"^\(b(\d+)-b(\d+)\)/\(b\1\+b\2\)$")


def fit_index_rescale(
    expression: str,
    data_bands: list[int],
    band_samples: np.ndarray | None,
) -> str | None:
    """p2-p98 of a normalized-difference index on the sample, so its palette has contrast.

    Fixed ranges like -0.2..0.9 suit calibrated reflectance; raw sensor counts often keep the
    index within a narrow band (e.g. 0.05..0.4) and would render in a single color.
    """
    match = _NORMALIZED_DIFF_RE.match(expression.replace(" ", ""))
    if match is None or band_samples is None or band_samples.ndim != 2:
        return None
    first, second = int(match.group(1)), int(match.group(2))
    if first not in data_bands or second not in data_bands:
        return None
    a = band_samples[data_bands.index(first)].astype(np.float64)
    b = band_samples[data_bands.index(second)].astype(np.float64)
    total = a + b
    ok = np.abs(total) > 1e-9
    if int(ok.sum()) < _MIN_SPECTRAL_PIXELS:
        return None
    index = (a[ok] - b[ok]) / total[ok]
    lo, hi = (float(v) for v in np.percentile(index, [2.0, 98.0]))
    lo, hi = max(-1.0, round(lo, 2)), min(1.0, round(hi, 2))
    if hi - lo < 0.02:
        return None
    return f"{_format_num(lo)},{_format_num(hi)}"


def _build_multispectral_presets(
    data_bands: list[int],
    dtype: str,
    display_name: str,
    descriptions: list[str | None],
    stats_by_idx: dict[int, BandStats],
    nodata_val: float | None,
    band_samples: np.ndarray | None = None,
    trace: _Trace | None = None,
) -> tuple[list[SpectralPreset], RenderParams]:
    presets: list[SpectralPreset] = []
    n_bands = len(data_bands)
    text = _combined_text(display_name, descriptions)

    if n_bands >= 5:
        blue = _find_band_by_keywords(data_bands, descriptions, ("blue", "475")) or data_bands[0]
        green = _find_band_by_keywords(data_bands, descriptions, ("green", "560")) or data_bands[1]
        red = _find_band_by_keywords(data_bands, descriptions, ("red", "668")) or data_bands[2]
        kw_re = _find_band_by_keywords(data_bands, descriptions, ("rededge", "red edge", "717"))
        kw_nir = _find_band_by_keywords(data_bands, descriptions, ("nir", "840"))
        question = "Какой канал NIR, а какой RedEdge?"
        if kw_re is not None and kw_nir is not None:
            re_band, nir = kw_re, kw_nir
            evidence = f"по описаниям каналов: NIR = {nir}, RedEdge = {re_band}"
        else:
            # No band names: MicaSense cameras write B, G, R, NIR, RE, but photogrammetry
            # software often re-sorts by wavelength (B, G, R, RE, NIR). Decide from the data.
            detected = detect_nir_rededge(band_samples, red_pos=2, first_pos=3, second_pos=4)
            if detected is not None:
                nir, re_band = data_bands[detected[0]], data_bands[detected[1]]
                evidence = (
                    f"NIR = канал {nir}, RedEdge = канал {re_band}: у растительности "
                    f"(5 % пикселей с наибольшим отношением к Red) канал {nir} ярче канала "
                    f"{re_band} в {detected[2]:.0%} случаев"
                )
            else:
                nir, re_band = data_bands[3], data_bands[4]
                evidence = f"данных мало, принят порядок камеры MicaSense: NIR = {nir}"
        if len({blue, green, red, re_band, nir}) != 5:
            blue, green, red, re_band, nir = data_bands[:5]
            evidence = f"каналы совпали, принят порядок по номерам: NIR = {nir}"
        if trace is not None:
            trace.add("nir_rededge", question, True, evidence)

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
    band_samples: np.ndarray | None = None,
) -> ClassificationResult:
    """Classify a GeoTIFF into the 5-class taxonomy and build default render parameters.

    The result carries the decision path (``trace``): every rule evaluated, in order.
    """
    trace = _Trace()
    result = _classify(
        data_bands=data_bands,
        dtype=dtype,
        has_colormap=has_colormap,
        embedded_colormap=embedded_colormap,
        nodata=nodata,
        crs_wkt=crs_wkt,
        tags=tags,
        display_name=display_name,
        descriptions=descriptions,
        bands_stats=bands_stats,
        primary_band_sample=primary_band_sample,
        band_samples=band_samples,
        trace=trace,
    )
    return replace(result, trace=trace.steps)


def _plural_bands(n: int) -> str:
    if n % 10 == 1 and n % 100 != 11:
        return f"{n} канал"
    if 2 <= n % 10 <= 4 and not 12 <= n % 100 <= 14:
        return f"{n} канала"
    return f"{n} каналов"


def _classify(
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
    band_samples: np.ndarray | None,
    trace: _Trace,
) -> ClassificationResult:
    nodata_val = _as_float_nodata(nodata)
    stats_by_idx = {stat.band_index: stat for stat in bands_stats}
    text = _combined_text(display_name, descriptions)
    primary_band = data_bands[0]
    primary_stat = stats_by_idx.get(primary_band)

    bands_text = f"{_plural_bands(len(data_bands))} данных, {dtype}"
    trace.add(
        "palette",
        "Есть встроенная палитра (ColorMap)?",
        has_colormap,
        "палитра записана в файле" if has_colormap else "палитры нет",
    )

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
        is_discrete_sample = trace.add(
            "discrete_values",
            "Один целочисленный канал с 2–32 значениями (классы)?",
            2 <= unique_count <= 32,
            f"{unique_count} разных значений в выборке",
        )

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
    if trace.add(
        "rgb_uint8",
        "Ровно 3 канала данных по 8 бит (обычный RGB)?",
        len(data_bands) == 3 and dtype == "uint8",
        bands_text,
    ):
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
    if trace.add("single_band", "Один канал данных?", len(data_bands) == 1, bands_text):
        rescale_str = _format_single_rescale(primary_stat)
        elevation_reason = _elevation_reason(dtype, nodata_val, crs_wkt, tags, text)
        if trace.add(
            "elevation_signal",
            "Есть признаки модели высот?",
            elevation_reason is not None,
            elevation_reason or f"{dtype}, ни nodata, ни CRS, ни имя не указывают на высоты",
        ):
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

        thermal_name = _THERMAL_RE.search(text)
        thermal_range = (
            dtype == "uint16"
            and primary_stat is not None
            and primary_stat.valid_percent > 0.0
            and 2000.0 <= primary_stat.min <= 20000.0
            and primary_stat.max <= 30000.0
        )
        if thermal_name:
            thermal_evidence = f"в имени есть «{thermal_name.group(1)}»"
        elif thermal_range and primary_stat is not None:
            thermal_evidence = (
                f"uint16 в диапазоне {_format_num(primary_stat.min)}…"
                f"{_format_num(primary_stat.max)}, типичном для тепловизора"
            )
        else:
            thermal_evidence = "ни имя, ни диапазон значений не похожи на тепловизор"
        if trace.add(
            "thermal_signal",
            "Похоже на снимок тепловизора?",
            bool(thermal_name) or thermal_range,
            thermal_evidence,
        ):
            sub_kind: ContinuousSubKind = "thermal"
            colormap = "inferno"
        elif trace.add(
            "index_range",
            "Значения в пределах −1…1 или имя индекса (NDVI и т. п.)?",
            (
                dtype in _FLOAT_DTYPES
                and primary_stat is not None
                and primary_stat.valid_percent > 0.0
                and primary_stat.min >= -1.05
                and primary_stat.max <= 1.05
            )
            or bool(_INDEX_RE.search(text)),
            (
                f"{dtype}, значения {_format_num(primary_stat.min)}…{_format_num(primary_stat.max)}"
                if primary_stat is not None
                else dtype
            ),
        ):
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
    trace.add(
        "multispectral",
        "Больше 3 каналов или 3 канала глубже 8 бит?",
        True,
        f"{bands_text}: каналы задают спектр, а не цвет",
    )
    spectral_presets, default_render = _build_multispectral_presets(
        data_bands=data_bands,
        dtype=dtype,
        display_name=display_name,
        descriptions=descriptions,
        stats_by_idx=stats_by_idx,
        nodata_val=nodata_val,
        band_samples=band_samples,
        trace=trace,
    )
    spectral_presets = [
        preset.model_copy(
            update={
                "rescale": fit_index_rescale(preset.expression, data_bands, band_samples)
                or preset.rescale
            }
        )
        if preset.mode == "expression" and preset.expression
        else preset
        for preset in spectral_presets
    ]
    return ClassificationResult(
        complexity_tier="complex",
        raster_kind="multispectral",
        sub_kind=None,
        categories=None,
        spectral_presets=spectral_presets,
        default_render_params=default_render,
    )
