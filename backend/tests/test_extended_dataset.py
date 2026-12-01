"""Regressions found by the extended dataset check (Sentinel-2 files and synthetic edge cases)."""

from __future__ import annotations

from pathlib import Path

import numpy as np
import pytest
import rasterio
from httpx import AsyncClient
from rasterio.transform import from_origin

from app.services.inspector import inspect_geotiff_header

_UTM = "EPSG:32635"


def _inspect(path: Path):  # type: ignore[no-untyped-def]
    return inspect_geotiff_header(
        path=path,
        layer_id="extcheck0001",
        display_name=path.name,
        relative_path=path.name,
        source="preloaded",
        max_pixels=2_500_000_000,
    )


def _write_cog(path: Path, size: int = 1024) -> None:
    """Uncompressed COG: header and overviews first, full-resolution tiles last."""
    data = np.random.default_rng(7).integers(100, 4000, size=(1, size, size), dtype=np.uint16)
    with rasterio.open(
        path,
        "w",
        driver="COG",
        width=size,
        height=size,
        count=1,
        dtype="uint16",
        crs=_UTM,
        transform=from_origin(640_000.0, 6_650_000.0, 10.0, 10.0),
        compress="NONE",
        blocksize=256,
    ) as dst:
        dst.write(data)


def test_float64_rescale_keeps_p2_p98_for_large_magnitude_values(tmp_path: Path) -> None:
    """A narrow range far from zero (1e6 .. 1e6+50) must not collapse to '1e+06,1.00005e+06'."""
    path = tmp_path / "float64.tif"
    yy, xx = np.mgrid[0:256, 0:256].astype(np.float64)
    data = 1.0e6 + 50.0 * (xx + yy) / 510.0
    with rasterio.open(
        path,
        "w",
        driver="GTiff",
        width=256,
        height=256,
        count=1,
        dtype="float64",
        crs=_UTM,
        transform=from_origin(640_000.0, 6_650_000.0, 10.0, 10.0),
    ) as dst:
        dst.write(data[None])

    detail = _inspect(path)
    stat = detail.bands_stats[0]
    rescale = detail.default_render_params.rescale
    assert rescale is not None
    lo, hi = (float(v) for v in rescale.split(","))
    assert lo == pytest.approx(stat.p2, abs=0.01)
    assert hi == pytest.approx(stat.p98, abs=0.01)


def test_truncated_cog_is_rejected_at_ingest(tmp_path: Path) -> None:
    """Header and overviews survive the cut, the full-resolution tiles do not."""
    full = tmp_path / "full.tif"
    _write_cog(full)
    payload = full.read_bytes()
    cut = tmp_path / "cut.tif"
    cut.write_bytes(payload[: int(len(payload) * 0.6)])

    with pytest.raises(ValueError, match="truncated"):
        _inspect(cut)
    # The intact file still passes.
    assert _inspect(full).status == "ready"


async def test_truncated_cog_upload_is_400_with_reason(
    tmp_path: Path, api_client: AsyncClient
) -> None:
    full = tmp_path / "full.tif"
    _write_cog(full)
    payload = full.read_bytes()

    resp = await api_client.post(
        "/api/layers/upload",
        files=[("files", ("cut.tif", payload[: int(len(payload) * 0.6)], "image/tiff"))],
    )

    assert resp.status_code == 400
    assert "truncated" in resp.json()["detail"]
    listed = await api_client.get("/api/layers")
    assert listed.json() == []
    # The rejected upload must not leave a staged file behind.
    uploads = tmp_path / "storage" / "uploads"
    assert not uploads.exists() or list(uploads.iterdir()) == []
