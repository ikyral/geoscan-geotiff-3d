import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import {
  Cartographic,
  GeographicTilingScheme,
  HeightmapTerrainData,
  Math as CesiumMath,
  Resource,
  type TileProviderError,
} from "cesium";
import { afterEach, describe, expect, it, vi } from "vitest";

import { apiClient } from "../api/client";
import { MOCK_LAYERS, MOCK_PRESETS } from "../api/mockData";
import { LayerCatalog } from "../components/LayerCatalog";
import { StyleControls } from "../components/StyleControls";
import { useLayerWorkspace } from "../hooks/useLayerWorkspace";
import type { HealthResponse, LayerDetail, LayerSummary } from "../types/api";
import {
  computeDemElevationStats,
  DEFAULT_TERRAIN_TILE_SIZE,
  DemTerrainProvider,
  isTerrainCapable,
  splitLonIntervals,
} from "../utils/demTerrainProvider";
import { renderMockTerrainTile } from "../utils/mockTiles";
import { buildTerrainTileUrlTemplate } from "../utils/tileUrl";

function getDemLayer(): LayerDetail {
  const dem = MOCK_LAYERS.find((l) => l.id === "mock-dem-luchanovo");
  if (!dem) throw new Error("Missing mock DEM layer");
  return structuredClone(dem);
}

const HEALTH: HealthResponse = {
  status: "ok",
  version: "0.1.0",
  gdal_version: "3.10",
  layers_ready: 1,
};

afterEach(() => {
  vi.restoreAllMocks();
  apiClient.setMockMode(false);
});

describe("buildTerrainTileUrlTemplate", () => {
  it("builds a Float32 terrain URL template preserving {z}/{x}/{y}", () => {
    const url = buildTerrainTileUrlTemplate(
      "layer/with spaces",
      { size: 65, resampling: "bilinear", nodata: -32767, fill: 0 },
      "http://localhost:8000/",
    );
    expect(url).toBe(
      "http://localhost:8000/tiles/layer%2Fwith%20spaces/terrain/{z}/{x}/{y}.f32?size=65&resampling=bilinear&nodata=-32767&fill=0",
    );
    expect(buildTerrainTileUrlTemplate("dem-1")).toBe("/tiles/dem-1/terrain/{z}/{x}/{y}.f32");
  });
});

describe("renderMockTerrainTile", () => {
  it("returns 0 outside bounds_wgs84 and clamped finite elevations inside bounds", () => {
    const dem = getDemLayer();
    const [west, south, east, north] = dem.bounds_wgs84!;
    const stat = dem.bands_stats[0];

    const outOfBounds = renderMockTerrainTile({ west: 0, south: 0, east: 1, north: 1 }, dem, 17);
    expect(outOfBounds).toHaveLength(17 * 17);
    expect(outOfBounds.every((v) => v === 0)).toBe(true);

    // Tile overlapping left half inside DEM and extending west outside DEM.
    const midLon = (west + east) / 2;
    const partial = renderMockTerrainTile(
      { west: west - (midLon - west), south, east: midLon, north },
      dem,
      17,
    );
    // Column 0 is strictly west of layer bounds -> 0
    expect(partial[0]).toBe(0);
    // Column 16 is at midLon -> inside bounds, clamped between stat.min and stat.max
    const insideSample = partial[8 * 17 + 16];
    expect(Number.isFinite(insideSample)).toBe(true);
    expect(insideSample).toBeGreaterThanOrEqual(stat.min);
    expect(insideSample).toBeLessThanOrEqual(stat.max);
  });

  it("matches heights identically along shared borders of adjacent tiles", () => {
    const dem = getDemLayer();
    const [west, south, east, north] = dem.bounds_wgs84!;
    const midLon = (west + east) / 2;
    const size = 33;

    const leftTile = renderMockTerrainTile({ west, south, east: midLon, north }, dem, size);
    const rightTile = renderMockTerrainTile({ west: midLon, south, east, north }, dem, size);

    for (let row = 0; row < size; row += 1) {
      const leftEdge = leftTile[row * size + (size - 1)];
      const rightEdge = rightTile[row * size + 0];
      expect(leftEdge).toBe(rightEdge);
      expect(leftEdge).toBeGreaterThan(0);
    }
  });
});

describe("DemTerrainProvider", () => {
  it("computes elevation stats and terrain capability safely", () => {
    const dem = getDemLayer();
    expect(computeDemElevationStats(dem)).toEqual({ min: 112.4, max: 248.9, mean: 176.2 });
    expect(computeDemElevationStats({ ...dem, bands_stats: [] })).toEqual({
      min: 0,
      max: 0,
      mean: 0,
    });
    expect(isTerrainCapable(dem)).toBe(true);
    expect(isTerrainCapable({ ...dem, status: "converting" })).toBe(false);
    expect(isTerrainCapable({ ...dem, bounds_wgs84: null })).toBe(false);
    expect(
      isTerrainCapable({
        raster_kind: "single_band_continuous",
        sub_kind: "elevation",
        status: "ready",
        bounds_wgs84: [0, 0, 1, 1],
      }),
    ).toBe(true);
    expect(
      isTerrainCapable({
        raster_kind: "rgb_ortho",
        sub_kind: null,
        status: "ready",
        bounds_wgs84: [0, 0, 1, 1],
      }),
    ).toBe(false);
  });

  it("uses GeographicTilingScheme, tracks TileAvailability, and skips HTTP for OOB or coarse tiles", async () => {
    const dem = getDemLayer();
    const fetchSpy = vi.spyOn(Resource, "fetchArrayBuffer");
    const provider = new DemTerrainProvider({
      layer: dem,
      urlTemplate: "/tiles/mock-dem-luchanovo/terrain/{z}/{x}/{y}.f32",
    });

    expect(provider.tilingScheme).toBeInstanceOf(GeographicTilingScheme);
    expect(provider.hasWaterMask).toBe(false);
    expect(provider.hasVertexNormals).toBe(false);
    expect(provider.loadTileDataAvailability(0, 0, 0)).toBeUndefined();
    expect(provider.getTileDataAvailable(0, 0, 0)).toBe(true);
    expect(provider.getTileDataAvailable(0, 0, provider.maxLevel + 1)).toBe(false);
    expect(provider.getLevelMaximumGeometricError(1)).toBeCloseTo(
      provider.getLevelMaximumGeometricError(0) / 2,
    );

    const [west, south, east, north] = dem.bounds_wgs84!;
    const centerTile = provider.tilingScheme.positionToTileXY(
      Cartographic.fromDegrees((west + east) / 2, (south + north) / 2),
      12,
    )!;
    expect(provider.getTileDataAvailable(centerTile.x, centerTile.y, 12)).toBe(true);
    expect(provider.availability.isTileAvailable(12, centerTile.x, centerTile.y)).toBe(true);

    const oobTile = provider.tilingScheme.positionToTileXY(Cartographic.fromDegrees(-60, -20), 12)!;
    expect(provider.getTileDataAvailable(oobTile.x, oobTile.y, 12)).toBe(false);

    // Out-of-bounds tile resolves immediately to 17x17 flat terrain without HTTP.
    const oobData = await provider.requestTileGeometry(oobTile.x, oobTile.y, 12);
    expect(oobData).toBeInstanceOf(HeightmapTerrainData);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Coarse level below minFetchLevel resolves immediately without HTTP.
    const coarseData = await provider.requestTileGeometry(0, 0, 0);
    expect(coarseData).toBeInstanceOf(HeightmapTerrainData);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("uses mockTileGenerator for in-bounds tiles at >= minFetchLevel", async () => {
    const dem = getDemLayer();
    const generator = vi.fn((rect, size) => renderMockTerrainTile(rect, dem, size));
    const provider = new DemTerrainProvider({
      layer: dem,
      urlTemplate: "/tiles/mock-dem-luchanovo/terrain/{z}/{x}/{y}.f32",
      size: DEFAULT_TERRAIN_TILE_SIZE,
      mockTileGenerator: generator,
    });

    const [west, south, east, north] = dem.bounds_wgs84!;
    const level = Math.max(provider.minFetchLevel, 12);
    const tile = provider.tilingScheme.positionToTileXY(
      Cartographic.fromDegrees((west + east) / 2, (south + north) / 2),
      level,
    )!;

    const data = await provider.requestTileGeometry(tile.x, tile.y, level);
    expect(generator).toHaveBeenCalledTimes(1);
    expect(data).toBeInstanceOf(HeightmapTerrainData);
    const radRect = provider.tilingScheme.tileXYToRectangle(tile.x, tile.y, level);
    const h = (data as HeightmapTerrainData).interpolateHeight(
      radRect,
      CesiumMath.toRadians((west + east) / 2),
      CesiumMath.toRadians((south + north) / 2),
    );
    expect(h).toBeGreaterThanOrEqual(dem.bands_stats[0].min);
    expect(h).toBeLessThanOrEqual(dem.bands_stats[0].max);
  });

  it("decodes Float32 ArrayBuffer, sanitizes NaN/Infinity, handles throttle undefined and byteLength errors", async () => {
    const dem = getDemLayer();
    const size = 17;
    const provider = new DemTerrainProvider({
      layer: dem,
      urlTemplate: "http://example.test/tiles/{z}/{x}/{y}.f32",
      size,
    });

    const [west, south, east, north] = dem.bounds_wgs84!;
    const level = Math.max(provider.minFetchLevel, 12);
    const tile = provider.tilingScheme.positionToTileXY(
      Cartographic.fromDegrees((west + east) / 2, (south + north) / 2),
      level,
    )!;
    const radRect = provider.tilingScheme.tileXYToRectangle(tile.x, tile.y, level);

    // 1. Valid Float32Array with NaN & Infinity
    const floats = new Float32Array(size * size);
    floats.fill(150);
    floats[0] = Number.NaN;
    floats[Math.floor((size * size) / 2)] = Number.POSITIVE_INFINITY;
    const fetchSpy = vi.spyOn(Resource, "fetchArrayBuffer").mockResolvedValueOnce(floats.buffer);

    const decoded = await provider.requestTileGeometry(tile.x, tile.y, level);
    expect(fetchSpy).toHaveBeenCalledWith({
      url: `http://example.test/tiles/${level}/${tile.x}/${tile.y}.f32`,
      request: undefined,
    });
    expect(decoded).toBeInstanceOf(HeightmapTerrainData);
    const centerH = (decoded as HeightmapTerrainData).interpolateHeight(
      radRect,
      (radRect.west + radRect.east) / 2,
      (radRect.south + radRect.north) / 2,
    );
    expect(centerH).toBeCloseTo(0, 5);
    const validH = (decoded as HeightmapTerrainData).interpolateHeight(
      radRect,
      radRect.east,
      radRect.south,
    );
    expect(validH).toBeCloseTo(150, 3);

    // 2. Throttle passthrough (Resource.fetchArrayBuffer returns undefined)
    fetchSpy.mockReturnValueOnce(undefined);
    expect(provider.requestTileGeometry(tile.x, tile.y, level)).toBeUndefined();

    // 3. Invalid byteLength rejects directly without manually firing errorEvent
    const errors: TileProviderError[] = [];
    provider.errorEvent.addEventListener((err) => errors.push(err));
    fetchSpy.mockResolvedValueOnce(new ArrayBuffer(12));
    await expect(provider.requestTileGeometry(tile.x, tile.y, level)).rejects.toThrow(/byteLength/);
    expect(errors).toHaveLength(0);
  });

  it("computes non-zero childTileMask at maxLevel - 1 and handles antimeridian bounds", () => {
    expect(splitLonIntervals(10, 20)).toEqual([[10, 20]]);
    expect(splitLonIntervals(175, -175)).toEqual([
      [175, 180],
      [-180, -175],
    ]);

    const dem = getDemLayer();
    const provider = new DemTerrainProvider({
      layer: dem,
      urlTemplate: "/tiles/mock-dem-luchanovo/terrain/{z}/{x}/{y}.f32",
    });
    const [west, south, east, north] = dem.bounds_wgs84!;
    const parentTile = provider.tilingScheme.positionToTileXY(
      Cartographic.fromDegrees((west + east) / 2, (south + north) / 2),
      provider.maxLevel - 1,
    )!;
    expect(
      provider.availability.computeChildMaskForTile(
        provider.maxLevel - 1,
        parentTile.x,
        parentTile.y,
      ),
    ).toBeGreaterThan(0);

    const antimeridianDem: LayerDetail = {
      ...dem,
      bounds_wgs84: [179.5, -18, -179.5, -17],
    };
    const antiProvider = new DemTerrainProvider({
      layer: antimeridianDem,
      urlTemplate: "/tiles/anti/terrain/{z}/{x}/{y}.f32",
    });
    const westSide = antiProvider.tilingScheme.positionToTileXY(
      Cartographic.fromDegrees(179.75, -17.5),
      10,
    )!;
    const eastSide = antiProvider.tilingScheme.positionToTileXY(
      Cartographic.fromDegrees(-179.75, -17.5),
      10,
    )!;
    const farAway = antiProvider.tilingScheme.positionToTileXY(
      Cartographic.fromDegrees(0, -17.5),
      10,
    )!;

    expect(antiProvider.getTileDataAvailable(westSide.x, westSide.y, 10)).toBe(true);
    expect(antiProvider.getTileDataAvailable(eastSide.x, eastSide.y, 10)).toBe(true);
    expect(antiProvider.getTileDataAvailable(farAway.x, farAway.y, 10)).toBe(false);
    expect(antiProvider.availability.isTileAvailable(10, westSide.x, westSide.y)).toBe(true);
    expect(antiProvider.availability.isTileAvailable(10, eastSide.x, eastSide.y)).toBe(true);
  });
});

describe("useLayerWorkspace terrain state", () => {
  it("manages terrain candidates, exaggeration clamping, oblique flyTo, delete reset and mockMode switch", async () => {
    const dem = getDemLayer();
    const uploadedDem: LayerDetail = {
      ...dem,
      id: "uploaded-dem",
      name: "Uploaded_DEM.tif",
      source: "uploaded",
    };
    const ortho = structuredClone(MOCK_LAYERS[0]);
    let listData: LayerSummary[] = [{ ...ortho }, { ...uploadedDem }];

    vi.spyOn(apiClient, "getHealth").mockResolvedValue(HEALTH);
    vi.spyOn(apiClient, "getPresets").mockResolvedValue(structuredClone(MOCK_PRESETS));
    vi.spyOn(apiClient, "listLayers").mockImplementation(async () => listData);
    vi.spyOn(apiClient, "getLayerDetail").mockImplementation(async (id) =>
      structuredClone(id === "uploaded-dem" ? uploadedDem : ortho),
    );
    vi.spyOn(apiClient, "deleteLayer").mockImplementation(async (id) => {
      listData = listData.filter((l) => l.id !== id);
    });

    const { result, rerender } = renderHook(({ mock }) => useLayerWorkspace(mock), {
      initialProps: { mock: false },
    });

    await waitFor(() => expect(result.current.layers).toHaveLength(2));
    expect(result.current.terrainLayerId).toBeNull();
    expect(result.current.terrainLayer).toBeNull();
    expect(result.current.terrainExaggeration).toBe(1);
    expect(result.current.terrainCandidates.map((c) => c.id)).toEqual(["uploaded-dem"]);

    act(() => result.current.setTerrainExaggeration(25));
    expect(result.current.terrainExaggeration).toBe(10);
    act(() => result.current.setTerrainExaggeration(-3));
    expect(result.current.terrainExaggeration).toBe(1);
    act(() => result.current.setTerrainExaggeration(Number.NaN));
    expect(result.current.terrainExaggeration).toBe(1);
    act(() => result.current.setTerrainExaggeration(3.5));
    expect(result.current.terrainExaggeration).toBe(3.5);

    act(() => result.current.setTerrainLayer("uploaded-dem"));
    await waitFor(() => expect(result.current.terrainLayer?.id).toBe("uploaded-dem"));
    await waitFor(() => expect(result.current.flyTarget?.oblique).toBe(true));
    expect(result.current.flyTarget?.layer.id).toBe("uploaded-dem");

    // Delete active terrain layer -> resets terrainLayerId to null
    await act(() => result.current.deleteLayer("uploaded-dem"));
    expect(result.current.terrainLayerId).toBeNull();
    expect(result.current.terrainLayer).toBeNull();

    // Activate terrain in mock mode, then switch back -> resets terrain state
    vi.restoreAllMocks();
    apiClient.setMockMode(true);
    rerender({ mock: true });
    await waitFor(() => expect(result.current.terrainCandidates.length).toBeGreaterThan(0));
    act(() => result.current.setTerrainExaggeration(4));
    act(() => result.current.setTerrainLayer("mock-dem-luchanovo", { flyTo: false }));
    await waitFor(() => expect(result.current.terrainLayerId).toBe("mock-dem-luchanovo"));

    apiClient.setMockMode(false);
    rerender({ mock: false });
    await waitFor(() => expect(result.current.terrainLayerId).toBeNull());
    expect(result.current.terrainExaggeration).toBe(1);
  });
});

describe("StyleControls & LayerCatalog 3D terrain UI", () => {
  it("renders 3D terrain switch and exaggeration slider for dem_elevation", () => {
    const dem = getDemLayer();
    const onToggleTerrain = vi.fn();
    const onTerrainExaggerationChange = vi.fn();

    const { rerender } = render(
      <StyleControls
        detail={dem}
        params={dem.default_render_params}
        colormaps={MOCK_PRESETS.colormaps}
        expressionPresets={MOCK_PRESETS.expressions}
        onChange={vi.fn()}
        isTerrainActive={false}
        terrainExaggeration={2}
        onToggleTerrain={onToggleTerrain}
        onTerrainExaggerationChange={onTerrainExaggerationChange}
      />,
    );

    expect(screen.getByText("3D-поверхность рельефа")).toBeInTheDocument();
    const terrainSwitch = screen.getByRole("switch", { name: "Поднять как 3D-рельеф" });
    expect(terrainSwitch).not.toBeChecked();
    expect(screen.queryByRole("slider", { name: /Масштаб высот 3D/ })).not.toBeInTheDocument();
    expect(screen.getByRole("slider", { name: /Усиление рельефа/ })).toBeInTheDocument();

    fireEvent.click(terrainSwitch);
    expect(onToggleTerrain).toHaveBeenCalledWith(true);

    rerender(
      <StyleControls
        detail={dem}
        params={dem.default_render_params}
        colormaps={MOCK_PRESETS.colormaps}
        expressionPresets={MOCK_PRESETS.expressions}
        onChange={vi.fn()}
        isTerrainActive={true}
        terrainExaggeration={2}
        onToggleTerrain={onToggleTerrain}
        onTerrainExaggerationChange={onTerrainExaggerationChange}
      />,
    );

    const exSlider = screen.getByRole("slider", { name: /Масштаб высот 3D/ });
    expect(exSlider).toHaveValue("2");
    fireEvent.change(exSlider, { target: { value: "4.5" } });
    expect(onTerrainExaggerationChange).toHaveBeenCalledWith(4.5);
  });

  it("shows a 3D badge only on the active terrain layer in LayerCatalog", () => {
    const layers: LayerSummary[] = MOCK_LAYERS.map((l) => ({ ...l }));
    render(
      <LayerCatalog
        layers={layers}
        viewState={{}}
        selectedId={null}
        terrainLayerId="mock-dem-luchanovo"
        onSelect={vi.fn()}
        onToggleVisible={vi.fn()}
        onOpacityChange={vi.fn()}
        onMove={vi.fn()}
        onFlyTo={vi.fn()}
        onDelete={vi.fn()}
        onRescan={vi.fn()}
      />,
    );

    const demCard = screen.getByTestId("layer-card-mock-dem-luchanovo");
    const orthoCard = screen.getByTestId("layer-card-mock-rgb-banjaluka");
    expect(within(demCard).getByText("3D")).toBeInTheDocument();
    expect(within(orthoCard).queryByText("3D")).not.toBeInTheDocument();
  });
});
