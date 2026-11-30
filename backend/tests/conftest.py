"""Pytest fixtures generating compact synthetic GeoTIFF rasters in tmp_path."""

from __future__ import annotations

from collections.abc import AsyncIterator
from pathlib import Path

import numpy as np
import pytest
import rasterio
from httpx import ASGITransport, AsyncClient
from rasterio.enums import ColorInterp
from rasterio.transform import from_origin

from app.config import get_settings
from app.main import create_app


@pytest.fixture
def synthetic_rgba_ortho(tmp_path: Path) -> Path:
    """Create a compact 512x512 4-band uint8 RGBA ortho in UTM Zone 36N with overviews."""
    out_path = tmp_path / "ortho_rgba.tif"
    data = np.zeros((4, 512, 512), dtype=np.uint8)
    data[0] = 180
    data[1] = 120
    data[2] = 75
    data[3] = 255
    data[3, :16, :16] = 0

    with rasterio.open(
        out_path,
        "w",
        driver="GTiff",
        width=512,
        height=512,
        count=4,
        dtype="uint8",
        crs="EPSG:32636",
        transform=from_origin(500000.0, 6600000.0, 0.5, 0.5),
        tiled=True,
        blockxsize=256,
        blockysize=256,
        compress="deflate",
    ) as dst:
        dst.write(data)
        dst.colorinterp = [
            ColorInterp.red,
            ColorInterp.green,
            ColorInterp.blue,
            ColorInterp.alpha,
        ]
        dst.build_overviews([2, 4], rasterio.enums.Resampling.average)
    return out_path


@pytest.fixture
def synthetic_float32_dem(tmp_path: Path) -> Path:
    """Create a compact 64x64 1-band float32 DEM in EPSG:4326 without overviews."""
    out_path = tmp_path / "dem_float32.tif"
    x = np.linspace(100.0, 220.0, 64, dtype=np.float32)
    y = np.linspace(0.0, 30.0, 64, dtype=np.float32)
    grid = y[:, None] + x[None, :]
    grid[:4, :4] = -32767.0

    with rasterio.open(
        out_path,
        "w",
        driver="GTiff",
        width=64,
        height=64,
        count=1,
        dtype="float32",
        crs="EPSG:4326",
        transform=from_origin(30.25, 60.05, 0.0001, 0.0001),
        nodata=-32767.0,
    ) as dst:
        dst.write(grid, 1)
    return out_path


@pytest.fixture
def synthetic_thermal_alpha(tmp_path: Path) -> Path:
    """Create a 64x64 2-band uint16 thermal + alpha raster mimicking Thermal_Gray.tif."""
    out_path = tmp_path / "thermal_2ch.tif"
    thermal = np.full((64, 64), 6800, dtype=np.uint16)
    alpha = np.full((64, 64), 65535, dtype=np.uint16)

    with rasterio.open(
        out_path,
        "w",
        driver="GTiff",
        width=64,
        height=64,
        count=2,
        dtype="uint16",
        crs="EPSG:4326",
        transform=from_origin(30.26, 60.32, 0.0001, 0.0001),
    ) as dst:
        dst.write(thermal, 1)
        dst.write(alpha, 2)
        dst.colorinterp = [ColorInterp.gray, ColorInterp.alpha]
    return out_path


@pytest.fixture
async def api_client(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> AsyncIterator[AsyncClient]:
    """Provide an HTTPX AsyncClient wired to an isolated storage directory."""
    input_dir = tmp_path / "input"
    storage_dir = tmp_path / "storage"
    input_dir.mkdir(parents=True, exist_ok=True)
    storage_dir.mkdir(parents=True, exist_ok=True)

    monkeypatch.setenv("INPUT_DIR", str(input_dir))
    monkeypatch.setenv("STORAGE_DIR", str(storage_dir))
    get_settings.cache_clear()

    app = create_app()
    async with app.router.lifespan_context(app):
        transport = ASGITransport(app=app)
        async with AsyncClient(transport=transport, base_url="http://testserver") as client:
            yield client

    get_settings.cache_clear()
