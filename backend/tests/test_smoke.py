"""Smoke tests for GeoTIFF inspection, API endpoints, upload security, and contracts."""

from __future__ import annotations

import json
from pathlib import Path

from httpx import AsyncClient

from app.services.inspector import inspect_geotiff_header


def test_inspect_geotiff_separates_alpha_and_transforms_bounds(
    synthetic_rgba_ortho: Path,
    synthetic_float32_dem: Path,
    synthetic_thermal_alpha: Path,
) -> None:
    """Verify data vs alpha band splitting, zero-copy detection, and WGS84 bounds."""
    ortho = inspect_geotiff_header(
        path=synthetic_rgba_ortho,
        layer_id="test-ortho",
        display_name="ortho_rgba.tif",
        relative_path="ortho_rgba.tif",
        source="preloaded",
        max_pixels=10_000_000,
    )
    assert ortho.raster_kind == "rgb_ortho"
    assert ortho.complexity_tier == "simple"
    assert ortho.data_bands == [1, 2, 3]
    assert ortho.alpha_band == 4
    assert ortho.processing_flags.is_zero_copy is True
    assert ortho.bounds_wgs84 is not None
    assert 30.0 < ortho.bounds_wgs84[0] < 36.0

    dem = inspect_geotiff_header(
        path=synthetic_float32_dem,
        layer_id="test-dem",
        display_name="dem_float32.tif",
        relative_path="dem_float32.tif",
        source="uploaded",
        max_pixels=10_000_000,
    )
    assert dem.raster_kind == "dem_elevation"
    assert dem.complexity_tier == "medium"
    assert dem.processing_flags.needs_cog_conversion is True
    assert dem.default_render_params.hillshade is True
    assert dem.default_render_params.colormap == "terrain"

    thermal = inspect_geotiff_header(
        path=synthetic_thermal_alpha,
        layer_id="test-thermal",
        display_name="thermal_2ch.tif",
        relative_path="thermal_2ch.tif",
        source="preloaded",
        max_pixels=10_000_000,
    )
    assert thermal.raster_kind == "single_band_continuous"
    assert thermal.data_bands == [1]
    assert thermal.alpha_band == 2


async def test_health_presets_and_contract_sync(api_client: AsyncClient) -> None:
    """Verify health, presets, and alignment with frozen contracts/openapi.json."""
    health_resp = await api_client.get("/api/health")
    assert health_resp.status_code == 200
    health = health_resp.json()
    assert health["status"] == "ok"
    assert health["layers_ready"] == 0

    presets_resp = await api_client.get("/api/presets")
    assert presets_resp.status_code == 200
    presets = presets_resp.json()
    assert len(presets["colormaps"]) >= 5
    assert any(item["id"] == "ndvi" for item in presets["expressions"])

    openapi_path = Path(__file__).resolve().parents[2] / "contracts" / "openapi.json"
    contract = json.loads(openapi_path.read_text(encoding="utf-8"))
    assert "/api/health" in contract["paths"]
    assert "/tiles/{layer_id}/{z}/{x}/{y}.png" in contract["paths"]


async def test_upload_list_detail_tile_and_delete(
    api_client: AsyncClient,
    synthetic_float32_dem: Path,
) -> None:
    """Verify streaming upload, catalog listing, detail fetch, tile PNG response, and deletion."""
    with synthetic_float32_dem.open("rb") as fh:
        upload_resp = await api_client.post(
            "/api/layers/upload",
            files=[("files", ("../../evil/dem_float32.tif", fh, "image/tiff"))],
        )
    assert upload_resp.status_code == 202
    uploaded = upload_resp.json()["layers"]
    assert len(uploaded) == 1
    layer_id = uploaded[0]["id"]
    assert uploaded[0]["name"] == "dem_float32.tif"

    list_resp = await api_client.get("/api/layers")
    assert list_resp.status_code == 200
    assert len(list_resp.json()) == 1

    detail_resp = await api_client.get(f"/api/layers/{layer_id}")
    assert detail_resp.status_code == 200
    assert detail_resp.json()["raster_kind"] == "dem_elevation"

    tile_resp = await api_client.get(f"/tiles/{layer_id}/12/2392/1191.png")
    assert tile_resp.status_code == 200
    assert tile_resp.headers["content-type"] == "image/png"
    assert tile_resp.content.startswith(b"\x89PNG\r\n\x1a\n")

    del_resp = await api_client.delete(f"/api/layers/{layer_id}")
    assert del_resp.status_code == 204


async def test_upload_rejects_non_tiff_payload(api_client: AsyncClient) -> None:
    """Reject non-TIFF files with invalid magic bytes."""
    resp = await api_client.post(
        "/api/layers/upload",
        files=[("files", ("fake.tif", b"not-a-tiff-file", "image/tiff"))],
    )
    assert resp.status_code == 400
