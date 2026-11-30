"""Float32 heightmap tiles for the 3D terrain of DEM layers."""

from __future__ import annotations

from pathlib import Path

import morecantile
import numpy as np
import rasterio
from httpx import AsyncClient
from rasterio.transform import from_origin

TMS = morecantile.tms.get("WebMercatorQuad")
SIZE = 65


async def _layer_ids(client: AsyncClient) -> dict[str, str]:
    await client.post("/api/layers/rescan")
    return {item["name"]: item["id"] for item in (await client.get("/api/layers")).json()}


def _decode(content: bytes) -> np.ndarray:
    assert len(content) == SIZE * SIZE * 4
    return np.frombuffer(content, dtype="<f4").reshape(SIZE, SIZE)


def _write_empty_dem(path: Path) -> None:
    with rasterio.open(
        path,
        "w",
        driver="GTiff",
        width=32,
        height=32,
        count=1,
        dtype="float32",
        crs="EPSG:4326",
        transform=from_origin(30.25, 60.05, 0.0001, 0.0001),
        nodata=-32767.0,
    ) as dst:
        dst.write(np.full((32, 32), -32767.0, dtype=np.float32), 1)


async def test_heightmap_returns_dem_values_and_nan_outside(
    api_client: AsyncClient, tmp_path: Path, synthetic_float32_dem: Path
) -> None:
    (tmp_path / "input" / "dem.tif").write_bytes(synthetic_float32_dem.read_bytes())
    layer_id = (await _layer_ids(api_client))["dem.tif"]
    tile = TMS.tile(30.2532, 60.0468, 15)

    resp = await api_client.get(f"/tiles/{layer_id}/terrain/{tile.z}/{tile.x}/{tile.y}.f32")
    assert resp.status_code == 200
    assert resp.headers["content-type"] == "application/octet-stream"
    heights = _decode(resp.content)
    valid = heights[np.isfinite(heights)]
    # The DEM covers only part of the tile: heights inside, NaN (no data) around it.
    assert valid.size > 0
    assert np.isnan(heights).any()
    assert float(valid.min()) >= 99.0 and float(valid.max()) <= 251.0

    # Far away from the DEM: nothing to read, every vertex is "no data".
    far = await api_client.get(f"/tiles/{layer_id}/terrain/15/0/0.f32")
    assert far.status_code == 200
    assert np.isnan(_decode(far.content)).all()


async def test_heightmap_rejects_non_dem_and_unknown_layers(
    api_client: AsyncClient, tmp_path: Path, synthetic_rgba_ortho: Path
) -> None:
    (tmp_path / "input" / "ortho.tif").write_bytes(synthetic_rgba_ortho.read_bytes())
    layer_id = (await _layer_ids(api_client))["ortho.tif"]
    assert (await api_client.get(f"/tiles/{layer_id}/terrain/10/1/1.f32")).status_code == 400
    assert (await api_client.get("/tiles/nope/terrain/10/1/1.f32")).status_code == 404


async def test_all_nodata_dem_gives_an_all_nan_heightmap(
    api_client: AsyncClient, tmp_path: Path
) -> None:
    _write_empty_dem(tmp_path / "input" / "empty_dem.tif")
    layer_id = (await _layer_ids(api_client))["empty_dem.tif"]
    tile = TMS.tile(30.2516, 60.0484, 16)
    resp = await api_client.get(f"/tiles/{layer_id}/terrain/{tile.z}/{tile.x}/{tile.y}.f32")
    assert resp.status_code == 200
    assert np.isnan(_decode(resp.content)).all()


async def test_heightmap_rejects_tiles_outside_the_zoom_level(
    api_client: AsyncClient, tmp_path: Path, synthetic_float32_dem: Path
) -> None:
    (tmp_path / "input" / "dem.tif").write_bytes(synthetic_float32_dem.read_bytes())
    layer_id = (await _layer_ids(api_client))["dem.tif"]
    assert (await api_client.get(f"/tiles/{layer_id}/terrain/3/8/0.f32")).status_code == 404
    assert (await api_client.get(f"/tiles/{layer_id}/terrain/3/0/9999.f32")).status_code == 404
