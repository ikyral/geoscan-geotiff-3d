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
  Request,
  RequestState,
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
  blendLocalDemOntoBase,
  computeDemElevationStats,
  computeLayerCameraFraming,
  DEFAULT_TERRAIN_TILE_SIZE,
  DemTerrainProvider,
  GLOBAL_TERRAIN_ID,
  hasValidElevationData,
  isTerrainCapable,
  LOCAL_DEM_NODATA_SENTINEL,
  splitLonIntervals,
} from "../utils/demTerrainProvider";
import {
  decodeTerrariumRgb,
  decodeTerrariumRgbaBuffer,
  MAX_MERCATOR_LAT_DEG,
  sampleTerrariumGrid,
  TERRARIUM_MAX_ZOOM,
  TERRARIUM_TILE_SIZE,
  terrariumTilesForGeographicRect,
  TerrariumTileSource,
  type GlobalTerrainSource,
} from "../utils/globalTerrainSource";
import { createMockGlobalTerrainSource, renderMockTerrainTile } from "../utils/mockTiles";
import {
  collectLocalDemPreloadUrls,
  computePreloadLevels,
  estimateGeoLevelForRect,
  preloadLocalDemTiles,
} from "../utils/terrainPreloader";
import {
  computeDemElevationStats as helperComputeDemElevationStats,
  DEFAULT_TERRAIN_TILE_SIZE as HELPER_DEFAULT_SIZE,
  GLOBAL_TERRAIN_ID as HELPER_GLOBAL_ID,
  GLOBAL_TERRAIN_TILE_SIZE,
  isTerrainCapable as helperIsTerrainCapable,
  LOCAL_DEM_NODATA_SENTINEL as HELPER_NODATA_SENTINEL,
  LOCAL_DEM_NODATA_THRESHOLD as HELPER_NODATA_THRESHOLD,
  splitLonIntervals as helperSplitLonIntervals,
} from "../utils/terrainHelpers";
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
  vi.useRealTimers();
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
    // Taken from the demo DEM itself: the demo catalog mirrors the jury files.
    const { min, max, mean } = dem.bands_stats[0];
    expect(computeDemElevationStats(dem)).toEqual({ min, max, mean });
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
    const level = Math.min(provider.maxLevel, 15);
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
    const level = Math.min(provider.maxLevel, 15);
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
  it("manages terrain candidates, oblique flyTo, delete reset and mockMode switch", async () => {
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
    expect(result.current.terrainCandidates.map((c) => c.id)).toEqual(["uploaded-dem"]);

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
    act(() => result.current.setTerrainLayer("mock-dem-luchanovo", { flyTo: false }));
    await waitFor(() => expect(result.current.terrainLayerId).toBe("mock-dem-luchanovo"));

    apiClient.setMockMode(false);
    rerender({ mock: false });
    await waitFor(() => expect(result.current.terrainLayerId).toBeNull());
    expect(result.current.globalTerrain).toBe(false);
  });

  it("switches between flat globe, global terrain, local DEM auto-visibility, and rejects empty DEMs", async () => {
    const dem = getDemLayer();
    const emptyDem: LayerDetail = {
      ...dem,
      id: "empty-dem",
      name: "Empty_DEM.tif",
      bands_stats: [{ ...dem.bands_stats[0], valid_percent: 0 }],
    };
    const validDem: LayerDetail = {
      ...dem,
      id: "valid-dem",
      name: "Valid_DEM.tif",
    };
    const ortho = structuredClone(MOCK_LAYERS[0]);
    const listData: LayerSummary[] = [{ ...ortho }, { ...emptyDem }, { ...validDem }];

    vi.spyOn(apiClient, "getHealth").mockResolvedValue(HEALTH);
    vi.spyOn(apiClient, "getPresets").mockResolvedValue(structuredClone(MOCK_PRESETS));
    vi.spyOn(apiClient, "listLayers").mockResolvedValue(listData);
    vi.spyOn(apiClient, "getLayerDetail").mockImplementation(async (id) => {
      if (id === "empty-dem") return structuredClone(emptyDem);
      if (id === "valid-dem") return structuredClone(validDem);
      return structuredClone(ortho);
    });

    const { result } = renderHook(() => useLayerWorkspace(false));
    await waitFor(() => expect(result.current.layers).toHaveLength(3));
    expect(result.current.globalTerrain).toBe(false);
    expect(result.current.terrainLayerId).toBeNull();

    // Enable global terrain
    act(() => result.current.setTerrainLayer(GLOBAL_TERRAIN_ID));
    expect(result.current.globalTerrain).toBe(true);
    expect(result.current.terrainLayerId).toBeNull();

    // Disable terrain completely -> flat globe
    act(() => result.current.setTerrainLayer(null));
    expect(result.current.globalTerrain).toBe(false);
    expect(result.current.terrainLayerId).toBeNull();

    // Re-enable global terrain only
    act(() => result.current.setTerrainLayer(GLOBAL_TERRAIN_ID));
    expect(result.current.globalTerrain).toBe(true);
    expect(result.current.terrainLayerId).toBeNull();

    // Empty 0%-valid DEM rolls back to global terrain and shows a Russian toast
    act(() => result.current.setTerrainLayer("empty-dem"));
    await waitFor(() => expect(result.current.terrainLayerId).toBeNull());
    expect(result.current.globalTerrain).toBe(true);
    expect(result.current.toasts.some((t) => t.text.includes("нет валидных высот"))).toBe(true);

    // Valid local DEM activates hybrid mode, enables layer visibility, and flies obliquely
    act(() => result.current.setTerrainLayer("valid-dem"));
    await waitFor(() => expect(result.current.terrainLayer?.id).toBe("valid-dem"));
    expect(result.current.globalTerrain).toBe(true);
    expect(result.current.viewState["valid-dem"]?.visible).toBe(true);
    await waitFor(() => expect(result.current.flyTarget?.oblique).toBe(true));
  });
});

describe("globalTerrainSource", () => {
  it("decodes Terrarium RGB and RGBA buffers accurately", () => {
    expect(decodeTerrariumRgb(128, 0, 0)).toBe(0);
    expect(decodeTerrariumRgb(128, 100, 0)).toBe(100);
    expect(decodeTerrariumRgb(129, 0, 128)).toBeCloseTo(256.5, 5);
    expect(decodeTerrariumRgb(127, 255, 0)).toBe(-1);

    const rgba = new Uint8ClampedArray([
      128,
      0,
      0,
      255,
      128,
      100,
      0,
      255,
      129,
      0,
      128,
      255,
      200,
      50,
      0,
      0, // transparent -> 0
    ]);
    const decoded = decodeTerrariumRgbaBuffer(rgba, 2, 2);
    expect(decoded).toHaveLength(4);
    expect(decoded[0]).toBe(0);
    expect(decoded[1]).toBe(100);
    expect(decoded[2]).toBeCloseTo(256.5, 4);
    expect(decoded[3]).toBe(0);
  });

  it("computes overlapping Terrarium XYZ bounds with polar guard and zoom cap", () => {
    expect(
      terrariumTilesForGeographicRect({ west: 0, south: 86, east: 10, north: 90 }, 5),
    ).toBeNull();
    expect(
      terrariumTilesForGeographicRect({ west: 0, south: -90, east: 10, north: -86 }, 5),
    ).toBeNull();

    expect(TERRARIUM_MAX_ZOOM).toBe(11);

    const mappedZoom = terrariumTilesForGeographicRect(
      { west: 6, south: 6, east: 10, north: 10 },
      7,
    );
    expect(mappedZoom).not.toBeNull();
    expect(mappedZoom!.zoom).toBe(6);

    const minZoom = terrariumTilesForGeographicRect({ west: 6, south: 6, east: 10, north: 10 }, 0);
    expect(minZoom).not.toBeNull();
    expect(minZoom!.zoom).toBe(1);

    const highZoom = terrariumTilesForGeographicRect(
      { west: 85.0, south: 56.3, east: 85.05, north: 56.36 },
      18,
    );
    expect(highZoom).not.toBeNull();
    expect(highZoom!.zoom).toBe(11);

    const polarClamped = terrariumTilesForGeographicRect(
      { west: -10, south: 80, east: 10, north: 90 },
      2,
    );
    expect(polarClamped).not.toBeNull();
    expect(polarClamped!.minTy).toBe(0);
    expect(MAX_MERCATOR_LAT_DEG).toBeCloseTo(85.05112878, 6);
  });

  it("samples Terrarium tile grid, caches tiles, deduplicates inflight requests, and degrades on error", async () => {
    const constantTile = new Float32Array(TERRARIUM_TILE_SIZE * TERRARIUM_TILE_SIZE);
    constantTile.fill(420);

    let resolveTile!: (data: Float32Array | null) => void;
    const inflightPromise = new Promise<Float32Array | null>((resolve) => {
      resolveTile = resolve;
    });
    const loader = vi.fn(() => inflightPromise);

    const source = new TerrariumTileSource({ tileLoader: loader, maxCacheEntries: 32 });
    expect(source.maxGeoLevel).toBe(12);
    const rect = { west: 6, south: 6, east: 10, north: 10 };

    const req1 = source.sampleRect(rect, 7, 17);
    const req2 = source.sampleRect(rect, 7, 17);
    expect(loader).toHaveBeenCalledTimes(1);

    resolveTile(constantTile);
    const [res1, res2] = await Promise.all([req1, req2]);
    expect(res1.hasData).toBe(true);
    expect(res2.hasData).toBe(true);
    expect(res1.heights).toHaveLength(17 * 17);
    expect(res1.heights[0]).toBeCloseTo(420, 3);

    // Subsequent point query at zoom = 6 hits LRU cache (sampleRect at geoLevel 7 mapped to zoom 6)
    const pt = await source.samplePoint(8, 8, 6);
    expect(pt).toBeCloseTo(420, 3);
    expect(loader).toHaveBeenCalledTimes(1);

    // Failing loader returns hasData: false / null without caching failures
    const failingLoader = vi.fn().mockRejectedValue(new Error("network down"));
    const failingSource = new TerrariumTileSource({ tileLoader: failingLoader });
    const failedRect = await failingSource.sampleRect(rect, 5, 17);
    expect(failedRect.hasData).toBe(false);
    expect(failedRect.heights.every((v) => v === 0)).toBe(true);
    expect(await failingSource.samplePoint(10.5, 10.5, 5)).toBeNull();
    expect(await failingSource.samplePoint(0, 89, 5)).toBeNull();

    // Pure sampleTerrariumGrid puts 0 outside Mercator latitude bounds
    const bounds = { minTx: 0, maxTx: 1, minTy: 0, maxTy: 1 };
    const tileMap = new Map<string, Float32Array | null>([
      ["1/1/0", constantTile],
      ["1/1/1", constantTile],
    ]);
    const polarGrid = sampleTerrariumGrid(
      { west: 0, south: 84, east: 5, north: 88 },
      5,
      1,
      tileMap,
      bounds,
    );
    expect(polarGrid[0]).toBe(0); // row 0 is at north = 88 > MAX_MERCATOR_LAT_DEG
    expect(polarGrid[4 * 5]).toBeCloseTo(420, 3); // row 4 is at south = 84
  });
});

describe("blendLocalDemOntoBase & hybrid DemTerrainProvider", () => {
  it("blends all-invalid, all-valid, and mixed local DEM tiles smoothly onto base terrain", () => {
    const size = 9;
    const base = new Float32Array(size * size).fill(100);

    const allInvalid = new Float32Array(size * size).fill(LOCAL_DEM_NODATA_SENTINEL);
    expect(Array.from(blendLocalDemOntoBase(base, allInvalid, size, 4))).toEqual(Array.from(base));

    const allValid = new Float32Array(size * size).fill(250);
    expect(Array.from(blendLocalDemOntoBase(base, allValid, size, 4))).toEqual(
      Array.from(allValid),
    );

    // Left half (col < 3) is nodata, right half (col >= 3) is +300m -> monotonic transition over col 3..7
    const mixed = new Float32Array(size * size).fill(LOCAL_DEM_NODATA_SENTINEL);
    for (let r = 0; r < size; r += 1) {
      for (let c = 3; c < size; c += 1) {
        mixed[r * size + c] = 300;
      }
    }
    const blended = blendLocalDemOntoBase(base, mixed, size, 4);
    const rowMid = 4 * size;
    expect(blended[rowMid + 0]).toBe(100);
    expect(blended[rowMid + 2]).toBe(100);
    expect(blended[rowMid + 3]).toBeGreaterThan(100);
    expect(blended[rowMid + 3]).toBeLessThan(blended[rowMid + 4]);
    expect(blended[rowMid + 4]).toBeLessThan(blended[rowMid + 5]);
    expect(blended[rowMid + 5]).toBeLessThan(300);
    expect(blended[rowMid + 7]).toBe(300);
  });

  it("supports global-only, hybrid global+local blending, and offline cliff-prevention fallback", async () => {
    const globalSource = createMockGlobalTerrainSource();
    const globalOnly = new DemTerrainProvider({
      globalSource,
      size: 17,
    });
    expect(globalOnly.maxLevel).toBe(12);
    expect(globalOnly.getTileDataAvailable(100, 50, 10)).toBe(true);
    expect(globalOnly.getTileDataAvailable(0, 0, 13)).toBe(false);

    const globalData = await globalOnly.requestTileGeometry(100, 50, 10);
    expect(globalData).toBeInstanceOf(HeightmapTerrainData);
    const sampledPoint = await globalOnly.sampleElevation(10, 10);
    expect(sampledPoint).toBeGreaterThanOrEqual(20);
    expect(sampledPoint).toBeLessThanOrEqual(220);

    // Hybrid mode: mock global base at 1000m + local DEM partially valid around 1200m
    const dem = getDemLayer();
    const [west, south, east, north] = dem.bounds_wgs84!;
    const size = 17;
    const flatBaseSource: GlobalTerrainSource = {
      maxGeoLevel: 14,
      sampleRect: async (_rect, _lvl, s) => ({
        heights: new Float32Array(s * s).fill(1000),
        hasData: true,
      }),
      // No world samples: no vertical datum alignment, this test is about something else.
      samplePoint: async () => null,
      clear: () => undefined,
    };

    const localBuffer = new Float32Array(size * size).fill(LOCAL_DEM_NODATA_SENTINEL);
    for (let r = 0; r < size; r += 1) {
      for (let c = 8; c < size; c += 1) {
        localBuffer[r * size + c] = 1200;
      }
    }
    vi.spyOn(Resource, "fetchArrayBuffer").mockResolvedValueOnce(localBuffer.buffer);

    const hybrid = new DemTerrainProvider({
      layer: dem,
      urlTemplate: "http://example.test/terrain/{z}/{x}/{y}.f32",
      globalSource: flatBaseSource,
      size,
    });
    const level = Math.max(hybrid.minFetchLevel, 12);
    const inBoundsTile = hybrid.tilingScheme.positionToTileXY(
      Cartographic.fromDegrees((west + east) / 2, (south + north) / 2),
      level,
    )!;
    const radRect = hybrid.tilingScheme.tileXYToRectangle(inBoundsTile.x, inBoundsTile.y, level);

    const hybridTile = (await hybrid.requestTileGeometry(
      inBoundsTile.x,
      inBoundsTile.y,
      level,
    )) as HeightmapTerrainData;
    const westEdgeH = hybridTile.interpolateHeight(
      radRect,
      radRect.west,
      (radRect.south + radRect.north) / 2,
    )!;
    const eastEdgeH = hybridTile.interpolateHeight(
      radRect,
      radRect.east,
      (radRect.south + radRect.north) / 2,
    )!;
    expect(westEdgeH).toBeCloseTo(1000, 2);
    expect(eastEdgeH).toBeCloseTo(1200, 2);

    // Offline fallback: global returns hasData: false -> shifts local DEM by stat.min instead of mesa
    const offlineSource: GlobalTerrainSource = {
      maxGeoLevel: 14,
      sampleRect: async (_rect, _lvl, s) => ({
        heights: new Float32Array(s * s),
        hasData: false,
      }),
      samplePoint: async () => null,
      clear: () => undefined,
    };
    const highDem: LayerDetail = {
      ...dem,
      bands_stats: [{ ...dem.bands_stats[0], min: 3000, max: 3500, mean: 3250 }],
    };
    const highLocalBuffer = new Float32Array(size * size).fill(3300);
    vi.spyOn(Resource, "fetchArrayBuffer").mockResolvedValueOnce(highLocalBuffer.buffer);

    const offlineProvider = new DemTerrainProvider({
      layer: highDem,
      urlTemplate: "http://example.test/terrain/{z}/{x}/{y}.f32",
      globalSource: offlineSource,
      size,
    });
    const offlineTile = (await offlineProvider.requestTileGeometry(
      inBoundsTile.x,
      inBoundsTile.y,
      level,
    )) as HeightmapTerrainData;
    const shiftedCenter = offlineTile.interpolateHeight(
      radRect,
      (radRect.west + radRect.east) / 2,
      (radRect.south + radRect.north) / 2,
    )!;
    expect(shiftedCenter).toBeCloseTo(300, 2);

    // Second offline tile skips globalSource.sampleRect once globalReachable === "offline"
    const offlineSpy = vi.spyOn(offlineSource, "sampleRect");
    const highLocalBuffer2 = new Float32Array(size * size).fill(3400);
    vi.spyOn(Resource, "fetchArrayBuffer").mockResolvedValueOnce(highLocalBuffer2.buffer);
    const offlineTile2 = (await offlineProvider.requestTileGeometry(
      inBoundsTile.x,
      inBoundsTile.y,
      level,
    )) as HeightmapTerrainData;
    expect(offlineSpy).not.toHaveBeenCalled();
    expect(
      offlineTile2.interpolateHeight(
        radRect,
        (radRect.west + radRect.east) / 2,
        (radRect.south + radRect.north) / 2,
      ),
    ).toBeCloseTo(400, 2);
  });

  it("shifts a DEM in a different vertical datum onto the world relief instead of a pit", async () => {
    const dem = getDemLayer();
    const lowDem: LayerDetail = {
      ...dem,
      bands_stats: [{ ...dem.bands_stats[0], min: 30, max: 60, mean: 40 }],
    };
    const size = 17;
    const world: GlobalTerrainSource = {
      maxGeoLevel: 14,
      sampleRect: async (_rect, _lvl, s) => ({
        heights: new Float32Array(s * s).fill(75),
        hasData: true,
      }),
      samplePoint: async () => 75,
      clear: () => undefined,
    };
    vi.spyOn(Resource, "fetchArrayBuffer").mockResolvedValueOnce(
      new Float32Array(size * size).fill(42).buffer,
    );
    const provider = new DemTerrainProvider({
      layer: lowDem,
      urlTemplate: "http://example.test/terrain/{z}/{x}/{y}.f32",
      globalSource: world,
      size,
    });
    const [west, south, east, north] = lowDem.bounds_wgs84!;
    const level = Math.max(provider.minFetchLevel, 12);
    const tile = provider.tilingScheme.positionToTileXY(
      Cartographic.fromDegrees((west + east) / 2, (south + north) / 2),
      level,
    )!;
    const rect = provider.tilingScheme.tileXYToRectangle(tile.x, tile.y, level);
    const data = (await provider.requestTileGeometry(
      tile.x,
      tile.y,
      level,
    )) as HeightmapTerrainData;
    const h = data.interpolateHeight(
      rect,
      (rect.west + rect.east) / 2,
      (rect.north + rect.south) / 2,
    );
    // DEM mean 40 m sits on world relief 75 m: +35 m, so the 42 m ground becomes 77 m.
    expect(h).toBeCloseTo(77, 2);
  });

  it("without a global base, tiles away from the DEM sit at its floor, not at 0 (no wall)", async () => {
    const dem = getDemLayer();
    const highDem: LayerDetail = {
      ...dem,
      bands_stats: [{ ...dem.bands_stats[0], min: 3000, max: 3500, mean: 3250 }],
    };
    const provider = new DemTerrainProvider({
      layer: highDem,
      urlTemplate: "http://example.test/terrain/{z}/{x}/{y}.f32",
      size: 17,
    });
    const [west, , east] = highDem.bounds_wgs84!;
    const far = provider.tilingScheme.positionToTileXY(
      Cartographic.fromDegrees(west - 20 * (east - west) - 1, 0),
      12,
    )!;
    const data = (await provider.requestTileGeometry(far.x, far.y, 12)) as HeightmapTerrainData;
    const rect = provider.tilingScheme.tileXYToRectangle(far.x, far.y, 12);
    const h = data.interpolateHeight(
      rect,
      (rect.west + rect.east) / 2,
      (rect.north + rect.south) / 2,
    );
    expect(h).toBeCloseTo(3000, 2);
  });

  it("one failed global sample after going online does not shift the DEM of later tiles", async () => {
    const dem = getDemLayer();
    const highDem: LayerDetail = {
      ...dem,
      bands_stats: [{ ...dem.bands_stats[0], min: 3000, max: 3500, mean: 3250 }],
    };
    const [west, south, east, north] = highDem.bounds_wgs84!;
    const size = 17;
    // Online for the first tile, then one Terrarium timeout, then online again.
    const answers = [true, false, true];
    const flakySource: GlobalTerrainSource = {
      maxGeoLevel: 14,
      sampleRect: async (_rect, _lvl, s) => ({
        heights: new Float32Array(s * s).fill(2900),
        hasData: answers.shift() ?? true,
      }),
      // No world samples: no vertical datum alignment, this test is about something else.
      samplePoint: async () => null,
      clear: () => undefined,
    };
    const withHole = () => {
      const heights = new Float32Array(size * size).fill(3300);
      heights[0] = LOCAL_DEM_NODATA_SENTINEL;
      return heights.buffer;
    };
    const fetchSpy = vi.spyOn(Resource, "fetchArrayBuffer");
    fetchSpy.mockResolvedValueOnce(withHole()).mockResolvedValueOnce(withHole());
    fetchSpy.mockResolvedValueOnce(new Float32Array(size * size).fill(3400).buffer);

    const provider = new DemTerrainProvider({
      layer: highDem,
      urlTemplate: "http://example.test/terrain/{z}/{x}/{y}.f32",
      globalSource: flakySource,
      size,
    });
    const level = Math.max(provider.minFetchLevel, 12);
    const tile = provider.tilingScheme.positionToTileXY(
      Cartographic.fromDegrees((west + east) / 2, (south + north) / 2),
      level,
    )!;
    const rect = provider.tilingScheme.tileXYToRectangle(tile.x, tile.y, level);
    const centerOf = async () => {
      const data = (await provider.requestTileGeometry(
        tile.x,
        tile.y,
        level,
      )) as HeightmapTerrainData;
      return data.interpolateHeight(
        rect,
        (rect.west + rect.east) / 2,
        (rect.south + rect.north) / 2,
      )!;
    };

    expect(await centerOf()).toBeCloseTo(3300, 2);
    // The tile whose global sample failed keeps absolute heights too.
    expect(await centerOf()).toBeCloseTo(3300, 2);
    // Later tiles stay absolute: no 3000 m step against the tiles loaded before.
    expect(await centerOf()).toBeCloseTo(3400, 2);
  });

  it("skips globalSource.sampleRect for 100%-valid interior tiles once online, fires onTileReady, and respects cancelled requests", async () => {
    const dem = getDemLayer();
    const [west, south, east, north] = dem.bounds_wgs84!;
    const size = 17;

    const sampleRectSpy = vi.fn(async (_rect, _lvl, s: number) => ({
      heights: new Float32Array(s * s).fill(100),
      hasData: true,
    }));
    const globalSource: GlobalTerrainSource = {
      maxGeoLevel: 14,
      sampleRect: sampleRectSpy,
      // No world samples: no vertical datum alignment, this test is about something else.
      samplePoint: async () => null,
      clear: () => undefined,
    };

    const onTileReady = vi.fn();
    const provider = new DemTerrainProvider({
      layer: dem,
      urlTemplate: "http://example.test/terrain/{z}/{x}/{y}.f32",
      globalSource,
      size,
      onTileReady,
    });
    expect(provider.maxLevel).toBeLessThanOrEqual(16);

    const level = Math.min(provider.maxLevel, 15);
    const tile = provider.tilingScheme.positionToTileXY(
      Cartographic.fromDegrees((west + east) / 2, (south + north) / 2),
      level,
    )!;

    // Cancelled Cesium Request returns undefined immediately without fetching or firing onTileReady
    const cancelledReq = Object.assign(new Request(), { state: RequestState.CANCELLED });
    const fetchSpy = vi.spyOn(Resource, "fetchArrayBuffer");
    expect(provider.requestTileGeometry(tile.x, tile.y, level, cancelledReq)).toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(onTileReady).not.toHaveBeenCalled();

    // 1st valid tile: globalReachable is "unknown" -> calls globalSource.sampleRect once to probe
    const validBuf1 = new Float32Array(size * size).fill(210);
    fetchSpy.mockResolvedValueOnce(validBuf1.buffer);
    await provider.requestTileGeometry(tile.x, tile.y, level);
    expect(sampleRectSpy).toHaveBeenCalledTimes(1);
    expect(onTileReady).toHaveBeenCalledTimes(1);

    // 2nd 100%-valid interior tile: globalReachable is "online" -> skips globalSource.sampleRect!
    const validBuf2 = new Float32Array(size * size).fill(220);
    fetchSpy.mockResolvedValueOnce(validBuf2.buffer);
    const interiorData = (await provider.requestTileGeometry(
      tile.x,
      tile.y,
      level,
    )) as HeightmapTerrainData;
    expect(sampleRectSpy).toHaveBeenCalledTimes(1);
    expect(onTileReady).toHaveBeenCalledTimes(2);
    const radRect = provider.tilingScheme.tileXYToRectangle(tile.x, tile.y, level);
    expect(
      interiorData.interpolateHeight(
        radRect,
        (radRect.west + radRect.east) / 2,
        (radRect.south + radRect.north) / 2,
      ),
    ).toBeCloseTo(220, 2);

    // Border tile with nodata still calls globalSource.sampleRect for blending
    const borderBuf = new Float32Array(size * size).fill(240);
    borderBuf[0] = LOCAL_DEM_NODATA_SENTINEL;
    fetchSpy.mockResolvedValueOnce(borderBuf.buffer);
    await provider.requestTileGeometry(tile.x, tile.y, level);
    expect(sampleRectSpy).toHaveBeenCalledTimes(2);
    expect(onTileReady).toHaveBeenCalledTimes(3);

    // Orbital level (< 4) resolves immediately to flat terrain without calling globalSource.sampleRect
    const orbitalData = (await provider.requestTileGeometry(0, 0, 1)) as HeightmapTerrainData;
    expect(orbitalData).toBeInstanceOf(HeightmapTerrainData);
    expect(sampleRectSpy).toHaveBeenCalledTimes(2);
    expect(onTileReady).toHaveBeenCalledTimes(4);

    // Global-only tile at level >= 4 uses GLOBAL_TERRAIN_TILE_SIZE (33) and calls onTileReady
    await provider.requestTileGeometry(10, 5, 5);
    expect(sampleRectSpy).toHaveBeenLastCalledWith(expect.any(Object), 5, GLOBAL_TERRAIN_TILE_SIZE);
    expect(onTileReady).toHaveBeenCalledTimes(5);
  });

  it("returns instant flat terrain for orbital levels < 4 without fetching globalSource and fires onTileReady", async () => {
    const sampleRectSpy = vi.fn(async (_rect, _lvl, s: number) => ({
      heights: new Float32Array(s * s).fill(500),
      hasData: true,
    }));
    const globalSource: GlobalTerrainSource = {
      maxGeoLevel: 12,
      sampleRect: sampleRectSpy,
      samplePoint: async () => 500,
      clear: () => undefined,
    };
    const onTileReady = vi.fn();
    const provider = new DemTerrainProvider({
      globalSource,
      size: 17,
      onTileReady,
    });

    for (const orbitalLevel of [0, 1, 2, 3]) {
      const data = (await provider.requestTileGeometry(0, 0, orbitalLevel)) as HeightmapTerrainData;
      expect(data).toBeInstanceOf(HeightmapTerrainData);
      const radRect = provider.tilingScheme.tileXYToRectangle(0, 0, orbitalLevel);
      expect(
        data.interpolateHeight(
          radRect,
          (radRect.west + radRect.east) / 2,
          (radRect.south + radRect.north) / 2,
        ),
      ).toBe(0);
    }
    expect(sampleRectSpy).not.toHaveBeenCalled();
    expect(onTileReady).toHaveBeenCalledTimes(4);

    const lowOrbit = (await provider.requestTileGeometry(4, 2, 4)) as HeightmapTerrainData;
    expect(sampleRectSpy).toHaveBeenCalledTimes(1);
    expect(onTileReady).toHaveBeenCalledTimes(5);
    const radRect4 = provider.tilingScheme.tileXYToRectangle(4, 2, 4);
    expect(
      lowOrbit.interpolateHeight(
        radRect4,
        (radRect4.west + radRect4.east) / 2,
        (radRect4.south + radRect4.north) / 2,
      ),
    ).toBeCloseTo(500, 2);
  });

  it("opens TerrariumTileSource circuit breaker after 3 consecutive failed fetches until cooldown or clear()", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.spyOn(globalThis, "fetch");

    // 404 responses should NOT trip the circuit breaker
    fetchMock.mockResolvedValue({ ok: false, status: 404 } as Response);
    const source = new TerrariumTileSource({ maxConcurrentFetches: 1, fetchTimeoutMs: 3500 });
    expect(await source.samplePoint(10, 10, 4)).toBeNull();
    expect(await source.samplePoint(20, 10, 4)).toBeNull();
    expect(await source.samplePoint(30, 10, 4)).toBeNull();
    expect(await source.samplePoint(40, 10, 4)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(source.isCircuitOpen).toBe(false);

    // 3 consecutive network errors trip the circuit breaker for 20_000 ms
    fetchMock.mockRejectedValue(new Error("ECONNREFUSED"));
    expect(await source.samplePoint(-10, 10, 4)).toBeNull();
    expect(await source.samplePoint(-20, 10, 4)).toBeNull();
    expect(source.isCircuitOpen).toBe(false);
    expect(await source.samplePoint(-30, 10, 4)).toBeNull();
    expect(source.isCircuitOpen).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(7);

    // Subsequent calls during cooldown skip network fetch
    expect(await source.samplePoint(-40, 10, 4)).toBeNull();
    expect(await source.samplePoint(-50, 10, 4)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(7);

    // Advancing past 20_000 ms cooldown allows a probe request; a 200 OK closes the circuit
    vi.advanceTimersByTime(20_000);
    expect(source.isCircuitOpen).toBe(false);
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      blob: async () => new Blob(),
    } as Response);
    await source.samplePoint(-60, 10, 4);
    expect(fetchMock).toHaveBeenCalledTimes(8);
    expect(source.isCircuitOpen).toBe(false);

    // Timeout aborts count toward circuit breaker and clear() resets the circuit immediately
    fetchMock.mockImplementation((_input, init) => {
      const signal = init?.signal as AbortSignal;
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new DOMException("Timeout", "AbortError")));
      });
    });
    const timeoutSource = new TerrariumTileSource({ maxConcurrentFetches: 1, fetchTimeoutMs: 500 });
    for (const lon of [-10, -20, -30]) {
      const p = timeoutSource.samplePoint(lon, 10, 4);
      await vi.advanceTimersByTimeAsync(500);
      expect(await p).toBeNull();
    }
    expect(timeoutSource.isCircuitOpen).toBe(true);
    timeoutSource.clear();
    expect(timeoutSource.isCircuitOpen).toBe(false);
  });

  it("enforces TerrariumTileSource fetch concurrency cap, cancels on clear(), and preserves sampleTerrariumGrid + terrainHelpers", async () => {
    // 1. terrainHelpers exports match demTerrainProvider re-exports
    const dem = getDemLayer();
    expect(HELPER_DEFAULT_SIZE).toBe(DEFAULT_TERRAIN_TILE_SIZE);
    expect(HELPER_GLOBAL_ID).toBe(GLOBAL_TERRAIN_ID);
    expect(HELPER_NODATA_SENTINEL).toBe(LOCAL_DEM_NODATA_SENTINEL);
    expect(HELPER_NODATA_THRESHOLD).toBe(-90000);
    expect(GLOBAL_TERRAIN_TILE_SIZE).toBe(33);
    expect(helperSplitLonIntervals(175, -175)).toEqual(splitLonIntervals(175, -175));
    expect(helperComputeDemElevationStats(dem)).toEqual(computeDemElevationStats(dem));
    expect(helperIsTerrainCapable(dem)).toBe(isTerrainCapable(dem));

    // 2. Multi-tile sampleTerrariumGrid with distinct tile values
    const westTile = new Float32Array(TERRARIUM_TILE_SIZE * TERRARIUM_TILE_SIZE).fill(100);
    const eastTile = new Float32Array(TERRARIUM_TILE_SIZE * TERRARIUM_TILE_SIZE).fill(300);
    const multiMap = new Map<string, Float32Array | null>([
      ["1/0/0", westTile],
      ["1/1/0", eastTile],
      ["1/0/1", westTile],
      ["1/1/1", eastTile],
    ]);
    const grid = sampleTerrariumGrid(
      { west: -90, south: -10, east: 90, north: 10 },
      5,
      1,
      multiMap,
      { minTx: 0, maxTx: 1, minTy: 0, maxTy: 1 },
    );
    expect(grid[2 * 5 + 0]).toBeCloseTo(100, 3);
    expect(grid[2 * 5 + 4]).toBeCloseTo(300, 3);

    // 3. Concurrency cap with customLoader
    let active = 0;
    let maxObserved = 0;
    const resolvers: Array<() => void> = [];
    const cappedLoader = vi.fn(
      () =>
        new Promise<Float32Array | null>((resolve) => {
          active += 1;
          maxObserved = Math.max(maxObserved, active);
          resolvers.push(() => {
            active -= 1;
            resolve(westTile);
          });
        }),
    );
    const cappedSource = new TerrariumTileSource({
      tileLoader: cappedLoader,
      maxConcurrentFetches: 2,
    });
    const p1 = cappedSource.samplePoint(-100, 10, 4);
    const p2 = cappedSource.samplePoint(100, 10, 4);
    const p3 = cappedSource.samplePoint(-50, -20, 4);
    const p4 = cappedSource.samplePoint(50, -20, 4);

    await vi.waitFor(() => expect(cappedLoader).toHaveBeenCalledTimes(2));
    expect(maxObserved).toBe(2);
    resolvers.shift()!();
    await vi.waitFor(() => expect(cappedLoader).toHaveBeenCalledTimes(3));
    resolvers.shift()!();
    await vi.waitFor(() => expect(cappedLoader).toHaveBeenCalledTimes(4));
    resolvers.shift()!();
    resolvers.shift()!();
    await Promise.all([p1, p2, p3, p4]);
    expect(maxObserved).toBe(2);

    // 4. clear() aborts active fetch signals and resolves queued waiters with null
    const signals: AbortSignal[] = [];
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation((_input, init) => {
      const signal = init?.signal as AbortSignal;
      signals.push(signal);
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      });
    });

    const abortSource = new TerrariumTileSource({ maxConcurrentFetches: 1 });
    const activeReq = abortSource.samplePoint(-100, 10, 4);
    const queuedReq = abortSource.samplePoint(100, 10, 4);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(signals[0].aborted).toBe(false);

    abortSource.clear();
    expect(signals[0].aborted).toBe(true);
    expect(await queuedReq).toBeNull();
    expect(await activeReq).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("frames empty, narrow-strip, small, and large layers without zooming into blurry basemap pixels", async () => {
    const dem = getDemLayer();
    expect(hasValidElevationData(dem)).toBe(true);
    expect(hasValidElevationData({ bands_stats: [] })).toBe(true);

    const emptyDem: LayerDetail = {
      ...dem,
      bands_stats: [{ ...dem.bands_stats[0], valid_percent: 0, min: 0, max: 0, mean: 0 }],
      bounds_wgs84: [147.624, 61.608, 147.63, 61.60806], // ~320 m x 6.7 m strip at 61.6N
    };
    expect(hasValidElevationData(emptyDem)).toBe(false);

    const emptyFraming = computeLayerCameraFraming(emptyDem, 165, false);
    expect(emptyFraming.hasValidPixels).toBe(false);
    expect(emptyFraming.isNarrowStrip).toBe(true);
    expect(emptyFraming.range).toBeGreaterThanOrEqual(3500);
    expect(emptyFraming.pitchDeg).toBe(-48);
    expect(emptyFraming.minClearanceM).toBe(1200);

    const narrowValidFraming = computeLayerCameraFraming(
      { ...dem, bounds_wgs84: emptyDem.bounds_wgs84 },
      165,
      true,
    );
    expect(narrowValidFraming.hasValidPixels).toBe(true);
    expect(narrowValidFraming.isNarrowStrip).toBe(true);
    expect(narrowValidFraming.range).toBeGreaterThanOrEqual(1500);
    expect(narrowValidFraming.pitchDeg).toBe(-38);

    const smallOrthoFraming = computeLayerCameraFraming(
      { ...dem, bounds_wgs84: [30.25, 60.05, 30.2528, 60.0513] }, // ~156 m x 145 m
      108,
      false,
    );
    expect(smallOrthoFraming.isNarrowStrip).toBe(false);
    expect(smallOrthoFraming.range).toBe(550);

    const largeDemFraming = computeLayerCameraFraming(
      { ...dem, bounds_wgs84: [100.0, 50.0, 100.07, 50.045] }, // ~5 km x 5 km
      3533,
      true,
    );
    expect(largeDemFraming.range).toBeCloseTo(3533 * 2.6, 4);

    // DemTerrainProvider.sampleElevation must fall through to globalSource when local DEM has 0% valid pixels
    const samplePoint = vi.fn().mockResolvedValue(815);
    const globalSource: GlobalTerrainSource = {
      maxGeoLevel: 12,
      sampleRect: async (_rect, _lvl, s) => ({
        heights: new Float32Array(s * s).fill(815),
        hasData: true,
      }),
      samplePoint,
      clear: () => undefined,
    };
    const provider = new DemTerrainProvider({ layer: emptyDem, globalSource });
    const elev = await provider.sampleElevation(147.627, 61.60803);
    expect(elev).toBe(815);
    expect(samplePoint).toHaveBeenCalledWith(147.627, 61.60803, 9);
  });
});

describe("StyleControls & LayerCatalog 3D terrain UI", () => {
  it("renders 3D terrain switch for dem_elevation and no 3D height scale slider", () => {
    const dem = getDemLayer();
    const onToggleTerrain = vi.fn();

    const { rerender } = render(
      <StyleControls
        detail={dem}
        params={dem.default_render_params}
        colormaps={MOCK_PRESETS.colormaps}
        expressionPresets={MOCK_PRESETS.expressions}
        onChange={vi.fn()}
        isTerrainActive={false}
        onToggleTerrain={onToggleTerrain}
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
        onToggleTerrain={onToggleTerrain}
      />,
    );

    expect(screen.getByRole("switch", { name: "Поднять как 3D-рельеф" })).toBeChecked();
    expect(screen.queryByRole("slider", { name: /Масштаб высот 3D/ })).not.toBeInTheDocument();
    expect(screen.getByRole("slider", { name: /Усиление рельефа/ })).toBeInTheDocument();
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

describe("3D terrain optimization & background preloading", () => {
  it("prioritizes foreground sampleRect over low-priority preloadRect, skips cancelled Requests, and ignores caller abort in circuit breaker", async () => {
    const order: string[] = [];
    const resolvers: Array<() => void> = [];
    const tileBuf = new Float32Array(TERRARIUM_TILE_SIZE * TERRARIUM_TILE_SIZE).fill(310);

    const loader = vi.fn(
      (z: number, x: number, y: number) =>
        new Promise<Float32Array | null>((resolve) => {
          order.push(`${z}/${x}/${y}`);
          resolvers.push(() => resolve(tileBuf));
        }),
    );

    const source = new TerrariumTileSource({
      tileLoader: loader,
      maxConcurrentFetches: 1,
      maxBackgroundFetches: 1,
    });

    // 1. Start two low-priority preload rects (1 occupies the single slot, 1 waits in lowQueue).
    const preloadPromise1 = source.preloadRect({ west: 1, south: 1, east: 5, north: 5 }, 5);
    const preloadPromise2 = source.preloadRect({ west: 25, south: 1, east: 29, north: 5 }, 5);
    expect(loader).toHaveBeenCalledTimes(1);
    const firstKey = order[0];

    // 2. While preload is busy, issue a high-priority foreground request and a cancelled request.
    const cancelledReq = Object.assign(new Request(), {
      state: RequestState.CANCELLED,
      priority: 1,
    });
    const cancelledRes = await source.sampleRect(
      { west: 40, south: 10, east: 45, north: 15 },
      5,
      17,
      cancelledReq,
    );
    expect(cancelledRes.hasData).toBe(false);

    const fgReqLow = Object.assign(new Request(), { state: RequestState.ISSUED, priority: 10 });
    const fgReqHigh = Object.assign(new Request(), { state: RequestState.ISSUED, priority: 0 });
    const fgPromiseLow = source.sampleRect(
      { west: 60, south: 1, east: 62, north: 2 },
      6,
      17,
      fgReqLow,
    );
    const fgPromiseHigh = source.sampleRect(
      { west: 80, south: 1, east: 82, north: 2 },
      6,
      17,
      fgReqHigh,
    );

    // Finish the initial in-flight preload tile -> foreground priority 0 must run BEFORE priority 10 and queued preload2.
    resolvers.shift()!();
    await vi.waitFor(() => expect(loader).toHaveBeenCalledTimes(2));
    expect(order[1].startsWith("5/")).toBe(true); // geoLevel 6 maps to Terrarium zoom 5
    expect(order[1]).not.toBe(firstKey);

    // Finish fgPromiseHigh -> fgPromiseLow must run BEFORE queued preload2.
    resolvers.shift()!();
    await vi.waitFor(() => expect(loader).toHaveBeenCalledTimes(3));
    expect(order[2].startsWith("5/")).toBe(true);

    // Finish fgPromiseLow -> queued preload2 (geoLevel 5 -> Terrarium zoom 4) now runs.
    resolvers.shift()!();
    await vi.waitFor(() => expect(loader).toHaveBeenCalledTimes(4));
    expect(order[3].startsWith("4/")).toBe(true);

    resolvers.shift()!();
    const [resLow, resHigh] = await Promise.all([
      fgPromiseLow,
      fgPromiseHigh,
      preloadPromise1,
      preloadPromise2,
    ]);
    expect(resLow.hasData).toBe(true);
    expect(resHigh.hasData).toBe(true);

    // 3. Aborting preloadRect via caller AbortSignal must NOT trip the circuit breaker.
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation((_input, init) => {
      const signal = init?.signal as AbortSignal;
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      });
    });
    const abortSource = new TerrariumTileSource({ maxConcurrentFetches: 2, fetchTimeoutMs: 5000 });
    const ac1 = new AbortController();
    const p1 = abortSource.preloadRect({ west: 0, south: 0, east: 2, north: 2 }, 5, ac1.signal);
    const p2 = abortSource.preloadRect({ west: 10, south: 0, east: 12, north: 2 }, 5, ac1.signal);
    const p3 = abortSource.preloadRect({ west: 20, south: 0, east: 22, north: 2 }, 5, ac1.signal);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    ac1.abort();
    await Promise.all([p1, p2, p3]);
    expect(abortSource.isCircuitOpen).toBe(false);
  });

  it("uses localTileCache without network fetch, preserves cached Float32Array, and overlaps global sampleRect on edge tiles", async () => {
    const dem = getDemLayer();
    const [west, south, east, north] = dem.bounds_wgs84!;
    const size = 17;
    const localCache = new Map<string, Float32Array>();

    const template = "http://example.test/terrain/{z}/{x}/{y}.f32";
    const sampleRectSpy = vi.fn(async (_rect, _lvl, s: number) => ({
      heights: new Float32Array(s * s).fill(100),
      hasData: true,
    }));
    const globalSource: GlobalTerrainSource = {
      maxGeoLevel: 12,
      sampleRect: sampleRectSpy,
      // No world samples: no vertical datum alignment, this test is about something else.
      samplePoint: async () => null,
      clear: () => undefined,
    };

    const provider = new DemTerrainProvider({
      layer: dem,
      urlTemplate: template,
      globalSource,
      localTileCache: localCache,
      size,
    });

    const level = Math.min(provider.maxLevel, 15);
    const tile = provider.tilingScheme.positionToTileXY(
      Cartographic.fromDegrees((west + east) / 2, (south + north) / 2),
      level,
    )!;
    const tileUrl = template
      .replace("{z}", String(level))
      .replace("{x}", String(tile.x))
      .replace("{y}", String(tile.y));

    // Pre-populate localCache as if warmed while flat globe was active.
    const cachedBuf = new Float32Array(size * size).fill(215);
    localCache.set(tileUrl, cachedBuf);

    const fetchSpy = vi.spyOn(Resource, "fetchArrayBuffer");
    const offlineProvider = new DemTerrainProvider({
      layer: dem,
      urlTemplate: template,
      localTileCache: localCache,
      size,
    });
    // Put a sentinel inside cachedBuf copy? Keep cachedBuf clean; verify fetchSpy is NOT called.
    const fromCache = (await offlineProvider.requestTileGeometry(
      tile.x,
      tile.y,
      level,
    )) as HeightmapTerrainData;
    expect(fetchSpy).not.toHaveBeenCalled();
    const radRect = offlineProvider.tilingScheme.tileXYToRectangle(tile.x, tile.y, level);
    expect(
      fromCache.interpolateHeight(
        radRect,
        (radRect.west + radRect.east) / 2,
        (radRect.south + radRect.north) / 2,
      ),
    ).toBeCloseTo(215, 2);

    // Parallel global sampleRect: start sampleRect BEFORE local fetch finishes when globalReachable === "unknown".
    let resolveLocal!: (buf: ArrayBuffer) => void;
    fetchSpy.mockReturnValueOnce(
      new Promise<ArrayBuffer>((resolve) => {
        resolveLocal = resolve;
      }),
    );
    const otherTile = provider.tilingScheme.positionToTileXY(
      Cartographic.fromDegrees(west + 0.001, south + 0.001),
      level,
    )!;
    const pendingHybrid = provider.requestTileGeometry(otherTile.x, otherTile.y, level);
    // sampleRect must have been invoked immediately in parallel, before resolveLocal!
    expect(sampleRectSpy).toHaveBeenCalledTimes(1);

    const freshBuf = new Float32Array(size * size).fill(230);
    resolveLocal(freshBuf.buffer);
    await pendingHybrid;
  });

  it("computes preload levels, collects local DEM URLs, and preloads into cache respecting abort", async () => {
    const dem = getDemLayer();
    const [west, south, east, north] = dem.bounds_wgs84!;
    const viewRect = {
      west: west - 0.05,
      south: south - 0.05,
      east: east + 0.05,
      north: north + 0.05,
    };

    const est = estimateGeoLevelForRect(viewRect);
    expect(est).toBeGreaterThanOrEqual(4);
    expect(est).toBeLessThanOrEqual(12);
    expect(computePreloadLevels(4)).toEqual([4]);
    expect(computePreloadLevels(10)).toEqual([8, 10]);

    const template = "/tiles/mock-dem/terrain/{z}/{x}/{y}.f32?size=65";
    const urls = collectLocalDemPreloadUrls(dem, viewRect, 12, template, 4, 65);
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.length).toBeLessThanOrEqual(4);
    expect(urls[0]).toMatch(/^\/tiles\/mock-dem\/terrain\/\d+\/\d+\/\d+\.f32\?size=65$/);

    const size = 17;
    const payload = new Float32Array(size * size).fill(180);
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      arrayBuffer: async () => payload.buffer.slice(0),
    } as Response);

    const cache = new Map<string, Float32Array>();
    cache.set(urls[0], new Float32Array(size * size).fill(99));

    await preloadLocalDemTiles(urls, cache, size);
    // urls[0] was already cached -> skipped; only remaining URLs fetched
    expect(fetchMock).toHaveBeenCalledTimes(urls.length - 1);
    expect(cache.get(urls[0])?.[0]).toBe(99);
    if (urls.length > 1) {
      expect(cache.get(urls[1])?.[0]).toBe(180);
    }

    // Pre-aborted signal skips all network requests
    fetchMock.mockClear();
    const ac = new AbortController();
    ac.abort();
    await preloadLocalDemTiles(["/tiles/abort/1/0/0.f32"], cache, size, ac.signal);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
