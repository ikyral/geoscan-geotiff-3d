"""Tests for startup directory scanning, rescan idempotency, and background COG conversion."""

from __future__ import annotations

import asyncio
import time
from pathlib import Path

import numpy as np
import pytest
import rasterio
from httpx import ASGITransport, AsyncClient
from rasterio.enums import ColorInterp
from rasterio.transform import from_origin

from app.config import get_settings
from app.main import create_app


def _write_zero_copy_rgb(path: Path) -> None:
    data = np.full((3, 512, 512), 140, dtype=np.uint8)
    with rasterio.open(
        path,
        "w",
        driver="GTiff",
        width=512,
        height=512,
        count=3,
        dtype="uint8",
        crs="EPSG:4326",
        transform=from_origin(30.25, 60.05, 0.0001, 0.0001),
        tiled=True,
        blockxsize=256,
        blockysize=256,
        compress="deflate",
    ) as dst:
        dst.write(data)
        dst.colorinterp = [ColorInterp.red, ColorInterp.green, ColorInterp.blue]
        dst.build_overviews([2, 4], rasterio.enums.Resampling.average)


def _write_stripped_dem(path: Path) -> None:
    x = np.linspace(50.0, 120.0, 512, dtype=np.float32)
    y = np.linspace(0.0, 20.0, 512, dtype=np.float32)
    grid = y[:, None] + x[None, :]
    with rasterio.open(
        path,
        "w",
        driver="GTiff",
        width=512,
        height=512,
        count=1,
        dtype="float32",
        crs="EPSG:4326",
        transform=from_origin(30.26, 60.06, 0.0001, 0.0001),
        nodata=-32767.0,
    ) as dst:
        dst.write(grid, 1)


async def _wait_for_layer_ready(client: AsyncClient, layer_id: str, timeout: float = 10.0) -> dict:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        resp = await client.get(f"/api/layers/{layer_id}")
        assert resp.status_code == 200
        payload: dict = resp.json()
        if payload["status"] == "ready":
            return payload
        if payload["status"] == "error":
            raise AssertionError(f"COG conversion failed: {payload['status_message']}")
        await asyncio.sleep(0.05)
    raise AssertionError(f"Timed out waiting for layer {layer_id} to become ready.")


async def test_startup_scan_zero_copy_cog_pipeline_and_rescan(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Startup scans INPUT_DIR, publishes Zero-Copy immediately, and converts stripped TIFFs."""
    input_dir = tmp_path / "input"
    storage_dir = tmp_path / "storage"
    (input_dir / "nested").mkdir(parents=True, exist_ok=True)
    storage_dir.mkdir(parents=True, exist_ok=True)

    _write_zero_copy_rgb(input_dir / "ortho_zc.tif")
    _write_stripped_dem(input_dir / "nested" / "stripped_dem.tif")

    monkeypatch.setenv("INPUT_DIR", str(input_dir))
    monkeypatch.setenv("STORAGE_DIR", str(storage_dir))
    get_settings.cache_clear()

    app = create_app()
    try:
        async with app.router.lifespan_context(app):
            transport = ASGITransport(app=app)
            async with AsyncClient(transport=transport, base_url="http://testserver") as client:
                layers_resp = await client.get("/api/layers")
                assert layers_resp.status_code == 200
                layers = {item["name"]: item for item in layers_resp.json()}
                assert set(layers.keys()) == {"ortho_zc.tif", "stripped_dem.tif"}

                zc_id = layers["ortho_zc.tif"]["id"]
                dem_id = layers["stripped_dem.tif"]["id"]

                # Zero-Copy layer is immediately ready with no duplicate COG file
                zc_detail = (await client.get(f"/api/layers/{zc_id}")).json()
                assert zc_detail["status"] == "ready"
                assert zc_detail["processing_flags"]["is_zero_copy"] is True
                assert zc_detail["cog_size_bytes"] is None

                # Stripped DEM finishes background COG translation
                dem_detail = await _wait_for_layer_ready(client, dem_id)
                assert dem_detail["progress"] == 100
                assert dem_detail["cog_size_bytes"] is not None and dem_detail["cog_size_bytes"] > 0
                cog_file = storage_dir / "cogs" / f"{dem_id}.tif"
                assert cog_file.exists()
                with rasterio.open(cog_file) as cog_src:
                    assert cog_src.profile["tiled"] is True
                    assert len(cog_src.overviews(1)) > 0

                # Idempotent rescan reports 0 discovered, 2 already indexed
                rescan_resp = await client.post("/api/layers/rescan")
                assert rescan_resp.status_code == 200
                assert rescan_resp.json() == {
                    "discovered": 0,
                    "already_indexed": 2,
                    "queued_for_cog": 0,
                }

                # New file placed in INPUT_DIR is discovered on rescan
                _write_zero_copy_rgb(input_dir / "added_later.tif")
                rescan_resp2 = await client.post("/api/layers/rescan")
                assert rescan_resp2.status_code == 200
                assert rescan_resp2.json() == {
                    "discovered": 1,
                    "already_indexed": 2,
                    "queued_for_cog": 0,
                }

                # Preloaded layers cannot be deleted
                del_resp = await client.delete(f"/api/layers/{zc_id}")
                assert del_resp.status_code == 403
    finally:
        get_settings.cache_clear()


async def test_upload_non_cog_converts_in_background(
    api_client: AsyncClient,
    synthetic_float32_dem: Path,
) -> None:
    """Uploaded non-COG file transitions from converting -> ready with generated COG."""
    with synthetic_float32_dem.open("rb") as fh:
        resp = await api_client.post(
            "/api/layers/upload",
            files=[("files", ("hill_dem.tif", fh, "image/tiff"))],
        )
    assert resp.status_code == 202
    layer_id = resp.json()["layers"][0]["id"]
    ready = await _wait_for_layer_ready(api_client, layer_id)
    assert ready["cog_size_bytes"] is not None and ready["cog_size_bytes"] > 0
