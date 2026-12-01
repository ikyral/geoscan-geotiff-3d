"""The classifier explains itself: every rule it evaluates becomes a step of the trace."""

from __future__ import annotations

from pathlib import Path

from app.schemas import LayerDetail
from app.services.inspector import inspect_geotiff_header
from tests.test_spectral_order import _write_rededge


def _inspect(path: Path, name: str | None = None) -> LayerDetail:
    return inspect_geotiff_header(
        path=path,
        layer_id="t",
        display_name=name or path.name,
        relative_path=path.name,
        source="preloaded",
        max_pixels=10_000_000,
    )


def _decisions(detail: LayerDetail) -> list[tuple[str, bool]]:
    info = {"alpha_mask", "nir_rededge"}
    return [(s.id, s.passed) for s in detail.classification_trace if s.id not in info]


def test_rgb_ortho_stops_at_the_simple_rule(synthetic_rgba_ortho: Path) -> None:
    detail = _inspect(synthetic_rgba_ortho)
    assert _decisions(detail) == [("palette", False), ("rgb_uint8", True)]
    alpha = next(s for s in detail.classification_trace if s.id == "alpha_mask")
    assert alpha.passed is True
    assert "4" in alpha.evidence


def test_dem_path_names_the_nodata_sentinel(synthetic_float32_dem: Path) -> None:
    detail = _inspect(synthetic_float32_dem)
    decisions = _decisions(detail)
    assert decisions[-2:] == [("single_band", True), ("elevation_signal", True)]
    step = next(s for s in detail.classification_trace if s.id == "elevation_signal")
    assert "-32767" in step.evidence
    assert all(s.question for s in detail.classification_trace)


def test_thermal_path(synthetic_thermal_alpha: Path) -> None:
    detail = _inspect(synthetic_thermal_alpha, "Thermal_Gray.tif")
    assert ("elevation_signal", False) in _decisions(detail)
    assert _decisions(detail)[-1] == ("thermal_signal", True)


def test_multispectral_path_reports_detected_nir_band(tmp_path: Path) -> None:
    detail = _inspect(_write_rededge(tmp_path / "re.tif", nir_first=False), "Micasence_REDEDGE.tif")
    assert _decisions(detail)[-1] == ("multispectral", True)
    nir = next(s for s in detail.classification_trace if s.id == "nir_rededge")
    assert "5" in nir.evidence
