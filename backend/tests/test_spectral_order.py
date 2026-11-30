"""NIR vs RedEdge detection for unlabeled 5-band multispectral rasters (MicaSense RedEdge)."""

from __future__ import annotations

from pathlib import Path

import numpy as np
import rasterio
from rasterio.enums import ColorInterp
from rasterio.transform import from_origin

from app.services.classifier import detect_nir_rededge
from app.services.inspector import inspect_geotiff_header


def _vegetation_cube(nir_first: bool, n: int = 4000) -> np.ndarray:
    """B, G, R plus NIR/RE in the requested order; half the pixels are vegetation."""
    rng = np.random.default_rng(7)
    veg = rng.random(n) < 0.5
    blue = np.where(veg, 9000, 15000) + rng.normal(0, 300, n)
    green = np.where(veg, 10000, 15500) + rng.normal(0, 300, n)
    red = np.where(veg, 9500, 16000) + rng.normal(0, 300, n)
    rededge = np.where(veg, 15000, 16500) + rng.normal(0, 300, n)
    nir = np.where(veg, 23000, 17000) + rng.normal(0, 300, n)
    fourth, fifth = (nir, rededge) if nir_first else (rededge, nir)
    return np.stack([blue, green, red, fourth, fifth]).clip(1, 65535).astype(np.uint16)


def test_detects_camera_order_nir_before_rededge() -> None:
    result = detect_nir_rededge(_vegetation_cube(nir_first=True), 2, 3, 4)
    assert result is not None
    nir_pos, re_pos, share = result
    assert (nir_pos, re_pos) == (3, 4)
    assert share > 0.9


def test_detects_wavelength_sorted_order_rededge_before_nir() -> None:
    result = detect_nir_rededge(_vegetation_cube(nir_first=False), 2, 3, 4)
    assert result is not None
    assert result[:2] == (4, 3)


def test_too_few_pixels_gives_no_verdict() -> None:
    assert detect_nir_rededge(_vegetation_cube(True, n=20), 2, 3, 4) is None
    assert detect_nir_rededge(None, 2, 3, 4) is None


def _write_rededge(path: Path, nir_first: bool) -> Path:
    cube = _vegetation_cube(nir_first, n=64 * 64).reshape(5, 64, 64)
    alpha = np.full((1, 64, 64), 65535, dtype=np.uint16)
    with rasterio.open(
        path,
        "w",
        driver="GTiff",
        width=64,
        height=64,
        count=6,
        dtype="uint16",
        crs="EPSG:4326",
        transform=from_origin(-119.4365, 36.5609, 1e-6, 1e-6),
    ) as dst:
        dst.write(np.concatenate([cube, alpha]))
        dst.colorinterp = [ColorInterp.undefined] * 5 + [ColorInterp.alpha]
    return path


def test_ndvi_preset_uses_detected_nir_band(tmp_path: Path) -> None:
    for nir_first, nir_band, re_band in ((True, 4, 5), (False, 5, 4)):
        path = _write_rededge(tmp_path / f"rededge_{nir_first}.tif", nir_first)
        detail = inspect_geotiff_header(
            path=path,
            layer_id="re",
            display_name="Micasence_REDEDGE.tif",
            relative_path=path.name,
            source="preloaded",
            max_pixels=10_000_000,
        )
        presets = {p.id: p for p in detail.spectral_presets}
        assert detail.raster_kind == "multispectral"
        assert presets["ndvi"].expression == f"(b{nir_band}-b3)/(b{nir_band}+b3)"
        assert presets["ndre"].expression == f"(b{nir_band}-b{re_band})/(b{nir_band}+b{re_band})"


def test_index_presets_get_a_data_driven_stretch(tmp_path: Path) -> None:
    from app.services.classifier import fit_index_rescale

    cube = _vegetation_cube(nir_first=True)
    rescale = fit_index_rescale("(b4-b3)/(b4+b3)", [1, 2, 3, 4, 5], cube)
    assert rescale is not None
    lo, hi = (float(v) for v in rescale.split(","))
    assert -0.1 < lo < hi < 0.5
    # Not a normalized difference, or no data: keep the preset default.
    assert fit_index_rescale("b4/b3", [1, 2, 3, 4, 5], cube) is None
    assert fit_index_rescale("(b4-b3)/(b4+b3)", [1, 2, 3, 4, 5], None) is None

    path = _write_rededge(tmp_path / "re.tif", nir_first=True)
    detail = inspect_geotiff_header(
        path=path,
        layer_id="re",
        display_name="Micasence_REDEDGE.tif",
        relative_path=path.name,
        source="preloaded",
        max_pixels=10_000_000,
    )
    ndvi = next(p for p in detail.spectral_presets if p.id == "ndvi")
    assert ndvi.rescale != "-0.2,0.9"
