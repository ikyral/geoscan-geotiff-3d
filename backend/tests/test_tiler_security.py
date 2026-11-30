"""Tests for dynamic XYZ tiles, metric Horn hillshade, NDVI, preview, point query, and security."""

from __future__ import annotations

import io
from pathlib import Path

import morecantile
import numpy as np
import pytest
import rasterio
from httpx import AsyncClient
from PIL import Image
from rasterio.enums import ColorInterp
from rasterio.transform import from_origin


def _decode_png_rgba(png_bytes: bytes) -> np.ndarray:
    img = Image.open(io.BytesIO(png_bytes))
    assert img.mode == "RGBA"
    return np.asarray(img)


def _inbounds_tile_xyz(bounds: list[float], zoom: int) -> tuple[int, int, int]:
    tms = morecantile.tms.get("WebMercatorQuad")
    lon = 0.5 * (bounds[0] + bounds[2])
    lat = 0.5 * (bounds[1] + bounds[3])
    tile = tms.tile(lon, lat, zoom)
    return tile.z, tile.x, tile.y


async def test_tiler_dem_hillshade_oob_and_preview(
    api_client: AsyncClient,
    synthetic_float32_dem: Path,
) -> None:
    """Verify DEM tile rendering with/without hillshade, OOB transparency, and preview PNG."""
    with synthetic_float32_dem.open("rb") as fh:
        upload = await api_client.post(
            "/api/layers/upload",
            files=[("files", ("dem_test.tif", fh, "image/tiff"))],
        )
    assert upload.status_code == 202
    layer = upload.json()["layers"][0]
    layer_id = layer["id"]
    z, x, y = _inbounds_tile_xyz(layer["bounds_wgs84"], 15)

    # Hillshade ON vs OFF must produce distinct non-transparent 256x256 PNGs
    resp_hs = await api_client.get(f"/tiles/{layer_id}/{z}/{x}/{y}.png?hillshade=true")
    resp_flat = await api_client.get(f"/tiles/{layer_id}/{z}/{x}/{y}.png?hillshade=false")
    assert resp_hs.status_code == 200
    assert resp_flat.status_code == 200

    rgba_hs = _decode_png_rgba(resp_hs.content)
    rgba_flat = _decode_png_rgba(resp_flat.content)
    assert rgba_hs.shape == (256, 256, 4)
    assert np.any(rgba_hs[..., 3] > 0)
    assert not np.array_equal(rgba_hs[..., :3], rgba_flat[..., :3])

    # Out-of-bounds tile returns 200 transparent 256x256 PNG
    oob = await api_client.get(f"/tiles/{layer_id}/15/0/0.png")
    assert oob.status_code == 200
    rgba_oob = _decode_png_rgba(oob.content)
    assert rgba_oob.shape == (256, 256, 4)
    assert int(rgba_oob[..., 3].max()) == 0

    # Preview PNG contains actual rendered pixels
    prev = await api_client.get(f"/api/layers/{layer_id}/preview.png?max_size=128")
    assert prev.status_code == 200
    assert prev.headers["content-type"] == "image/png"
    rgba_prev = _decode_png_rgba(prev.content)
    assert np.any(rgba_prev[..., 3] > 0)


async def test_tiler_multispectral_ndvi_categorical_and_point_query(
    api_client: AsyncClient,
    tmp_path: Path,
) -> None:
    """Verify NDVI expression tiling + point query and categorical rendering + point label."""
    # 1. Multispectral 5-band raster (Red=b3, NIR=b5)
    ms_path = tmp_path / "micasense_mini.tif"
    ms = np.zeros((5, 64, 64), dtype=np.uint16)
    ms[0] = 2000  # Blue
    ms[1] = 3000  # Green
    ms[2] = 2000  # Red
    ms[3] = 6000  # RedEdge
    ms[4] = 8000  # NIR -> NDVI = (8000-2000)/(8000+2000) = 0.6
    with rasterio.open(
        ms_path,
        "w",
        driver="GTiff",
        width=64,
        height=64,
        count=5,
        dtype="uint16",
        crs="EPSG:4326",
        transform=from_origin(30.25, 60.05, 0.0001, 0.0001),
    ) as dst:
        dst.write(ms)

    with ms_path.open("rb") as fh:
        ms_up = await api_client.post(
            "/api/layers/upload",
            files=[("files", ("micasense_mini.tif", fh, "image/tiff"))],
        )
    assert ms_up.status_code == 202
    ms_layer = ms_up.json()["layers"][0]
    ms_id = ms_layer["id"]
    z, x, y = _inbounds_tile_xyz(ms_layer["bounds_wgs84"], 15)

    ndvi_tile = await api_client.get(
        f"/tiles/{ms_id}/{z}/{x}/{y}.png?expression=(b5-b3)/(b5%2Bb3)&colormap=rdylgn&rescale=-0.2,0.9"
    )
    assert ndvi_tile.status_code == 200
    rgba_ndvi = _decode_png_rgba(ndvi_tile.content)
    assert np.any(rgba_ndvi[..., 3] > 0)

    lon = 0.5 * (ms_layer["bounds_wgs84"][0] + ms_layer["bounds_wgs84"][2])
    lat = 0.5 * (ms_layer["bounds_wgs84"][1] + ms_layer["bounds_wgs84"][3])
    pt_resp = await api_client.get(
        f"/api/layers/{ms_id}/point",
        params={"lon": lon, "lat": lat, "expression": "(b5-b3)/(b5+b3)"},
    )
    assert pt_resp.status_code == 200
    pt = pt_resp.json()
    assert pt["band_values"]["b3"] == pytest.approx(2000.0)
    assert pt["band_values"]["b5"] == pytest.approx(8000.0)
    assert pt["expression_value"] == pytest.approx(0.6, abs=1e-4)

    # Outside bounds point query returns 404
    pt_oob = await api_client.get(
        f"/api/layers/{ms_id}/point",
        params={"lon": 0.0, "lat": 0.0},
    )
    assert pt_oob.status_code == 404

    # 2. Categorical palette raster
    cat_path = tmp_path / "landcover.tif"
    cat_arr = np.full((64, 64), 2, dtype=np.uint8)
    cat_arr[:32, :] = 1
    with rasterio.open(
        cat_path,
        "w",
        driver="GTiff",
        width=64,
        height=64,
        count=1,
        dtype="uint8",
        crs="EPSG:4326",
        transform=from_origin(30.25, 60.05, 0.0001, 0.0001),
    ) as dst:
        dst.write(cat_arr, 1)
        dst.write_colormap(1, {1: (45, 122, 71, 255), 2: (212, 184, 74, 255)})

    with cat_path.open("rb") as fh:
        cat_up = await api_client.post(
            "/api/layers/upload",
            files=[("files", ("landcover.tif", fh, "image/tiff"))],
        )
    assert cat_up.status_code == 202
    cat_layer = cat_up.json()["layers"][0]
    cat_id = cat_layer["id"]
    cz, cx, cy = _inbounds_tile_xyz(cat_layer["bounds_wgs84"], 15)

    cat_tile = await api_client.get(f"/tiles/{cat_id}/{cz}/{cx}/{cy}.png")
    assert cat_tile.status_code == 200
    rgba_cat = _decode_png_rgba(cat_tile.content)
    assert np.any((rgba_cat[..., 0] == 45) & (rgba_cat[..., 1] == 122))

    cat_pt = await api_client.get(
        f"/api/layers/{cat_id}/point",
        params={"lon": lon, "lat": lat},
    )
    assert cat_pt.status_code == 200
    assert cat_pt.json()["category_label"] in ("Class 1", "Class 2")


@pytest.mark.parametrize(
    "bad_expr",
    [
        "__import__('os').system('id')",
        "b1.__class__",
        "open('/etc/passwd')",
        "b1**2",
        "b1//2",
        "b99",
        "b1+" + "+".join(["1"] * 70),
    ],
)
async def test_expression_injection_rejected_everywhere(
    api_client: AsyncClient,
    synthetic_rgba_ortho: Path,
    bad_expr: str,
) -> None:
    """Malicious or out-of-range expressions must be rejected with 400 on tile & point routes."""
    with synthetic_rgba_ortho.open("rb") as fh:
        upload = await api_client.post(
            "/api/layers/upload",
            files=[("files", ("ortho.tif", fh, "image/tiff"))],
        )
    assert upload.status_code == 202
    layer = upload.json()["layers"][0]
    layer_id = layer["id"]
    z, x, y = _inbounds_tile_xyz(layer["bounds_wgs84"], 14)

    tile_resp = await api_client.get(
        f"/tiles/{layer_id}/{z}/{x}/{y}.png",
        params={"expression": bad_expr},
    )
    assert tile_resp.status_code == 400

    lon = 0.5 * (layer["bounds_wgs84"][0] + layer["bounds_wgs84"][2])
    lat = 0.5 * (layer["bounds_wgs84"][1] + layer["bounds_wgs84"][3])
    pt_resp = await api_client.get(
        f"/api/layers/{layer_id}/point",
        params={"lon": lon, "lat": lat, "expression": bad_expr},
    )
    assert pt_resp.status_code == 400


async def test_all_nodata_preview_and_upload_path_traversal_safety(
    api_client: AsyncClient,
    tmp_path: Path,
) -> None:
    """Verify all-nodata preview does not crash and upload path traversal writes UUID.tif only."""
    empty_dem = tmp_path / "empty_dem.tif"
    arr = np.full((64, 64), -32767.0, dtype=np.float32)
    with rasterio.open(
        empty_dem,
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
        dst.write(arr, 1)
        dst.colorinterp = [ColorInterp.gray]

    with empty_dem.open("rb") as fh:
        resp = await api_client.post(
            "/api/layers/upload",
            files=[("files", ("../../../etc/пустой_DEM.tif", fh, "image/tiff"))],
        )
    assert resp.status_code == 202
    layer = resp.json()["layers"][0]
    assert layer["name"] == "пустой_DEM.tif"
    assert layer["relative_path"] == f"uploads/{layer['id']}.tif"

    prev = await api_client.get(f"/api/layers/{layer['id']}/preview.png")
    assert prev.status_code == 200
    assert prev.content.startswith(b"\x89PNG\r\n\x1a\n")
