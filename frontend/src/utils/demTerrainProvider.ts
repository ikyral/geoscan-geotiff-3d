import {
  Cartographic,
  Credit,
  Event,
  GeographicTilingScheme,
  HeightmapTerrainData,
  Math as CesiumMath,
  RequestState,
  Resource,
  TerrainProvider,
  TileAvailability,
  type Request,
  type TerrainData,
} from "cesium";

import type { LayerDetail } from "../types/api";
import type { GlobalTerrainSource } from "./globalTerrainSource";
import type { DegreeRectangle } from "./mockTiles";
import {
  computeDemElevationStats,
  computeLayerCameraFraming,
  DEFAULT_TERRAIN_TILE_SIZE,
  GLOBAL_TERRAIN_ID,
  GLOBAL_TERRAIN_TILE_SIZE,
  hasValidElevationData,
  isTerrainCapable,
  LOCAL_DEM_NODATA_SENTINEL,
  LOCAL_DEM_NODATA_THRESHOLD,
  splitLonIntervals,
  type LayerCameraFraming,
} from "./terrainHelpers";

export {
  computeDemElevationStats,
  computeLayerCameraFraming,
  DEFAULT_TERRAIN_TILE_SIZE,
  GLOBAL_TERRAIN_ID,
  GLOBAL_TERRAIN_TILE_SIZE,
  hasValidElevationData,
  isTerrainCapable,
  LOCAL_DEM_NODATA_SENTINEL,
  LOCAL_DEM_NODATA_THRESHOLD,
  splitLonIntervals,
  type LayerCameraFraming,
};

const FLAT_TILE_SIZE = 17;
const GLOBAL_MIN_FETCH_LEVEL = 4;
const BOUNDS_EPSILON_DEG = 1e-9;
const DEFAULT_FEATHER_STEPS = 4;
const DEFAULT_MAX_LOCAL_CACHE_ENTRIES = 128;

const FLAT_TILE_BUFFER = new Float32Array(FLAT_TILE_SIZE * FLAT_TILE_SIZE);
let scratchDist = new Uint16Array(0);
let scratchZeroBase = new Float32Array(0);

export interface DemTerrainProviderOptions {
  layer?: LayerDetail | null;
  urlTemplate?: string;
  globalSource?: GlobalTerrainSource | null;
  localTileCache?: Map<string, Float32Array>;
  maxLocalCacheEntries?: number;
  size?: number;
  credit?: Credit | string;
  mockTileGenerator?: (rect: DegreeRectangle, size: number) => Float32Array;
  onTileReady?: () => void;
}

function isValidLocalHeight(value: number): boolean {
  return Number.isFinite(value) && value > LOCAL_DEM_NODATA_THRESHOLD;
}

function isAllValidLocal(heights: Float32Array): boolean {
  for (let i = 0; i < heights.length; i += 1) {
    if (!isValidLocalHeight(heights[i])) {
      return false;
    }
  }
  return true;
}

function applyOfflineShiftAndBlend(
  localHeights: Float32Array,
  layer: LayerDetail | null,
  size: number,
  allValid: boolean,
): Float32Array {
  // Offline / blocked Terrarium fallback: normalize local DEM relative to its minimum
  // so edges blend smoothly to 0 m instead of creating a multi-kilometer vertical cliff.
  const minBase = layer ? computeDemElevationStats(layer).min : 0;
  for (let i = 0; i < localHeights.length; i += 1) {
    if (isValidLocalHeight(localHeights[i])) {
      localHeights[i] -= minBase;
    }
  }
  if (allValid) {
    return localHeights;
  }
  const count = size * size;
  if (scratchZeroBase.length < count) {
    scratchZeroBase = new Float32Array(count);
  }
  return blendLocalDemOntoBase(scratchZeroBase.subarray(0, count), localHeights, size);
}

/**
 * Blend a local high-resolution DEM heightmap smoothly onto a global base heightmap.
 * Pixels where `localDem <= LOCAL_DEM_NODATA_THRESHOLD` (or non-finite) use `base`, and
 * valid boundaries feather smoothly over `featherSteps` vertices using a 2-pass L1
 * chamfer distance transform so DEM edges do not produce vertical cliffs.
 */
export function blendLocalDemOntoBase(
  base: Float32Array,
  localDem: Float32Array,
  size: number,
  featherSteps = DEFAULT_FEATHER_STEPS,
): Float32Array {
  const count = size * size;
  const out = new Float32Array(count);
  let validCount = 0;

  for (let i = 0; i < count; i += 1) {
    if (isValidLocalHeight(localDem[i])) {
      validCount += 1;
    }
  }

  if (validCount === 0) {
    for (let i = 0; i < count; i += 1) {
      out[i] = Number.isFinite(base[i]) ? base[i] : 0;
    }
    return out;
  }

  if (validCount === count) {
    out.set(localDem.subarray(0, count));
    return out;
  }

  if (featherSteps <= 0) {
    for (let i = 0; i < count; i += 1) {
      const baseVal = Number.isFinite(base[i]) ? base[i] : 0;
      out[i] = isValidLocalHeight(localDem[i]) ? localDem[i] : baseVal;
    }
    return out;
  }

  if (scratchDist.length < count) {
    scratchDist = new Uint16Array(count);
  }
  const dist = scratchDist.subarray(0, count);
  for (let i = 0; i < count; i += 1) {
    dist[i] = isValidLocalHeight(localDem[i]) ? featherSteps : 0;
  }

  // Two-pass L1 distance transform keeping outer tile edges unconstrained unless invalid.
  for (let row = 0; row < size; row += 1) {
    const rowOffset = row * size;
    for (let col = 0; col < size; col += 1) {
      const idx = rowOffset + col;
      if (dist[idx] === 0) continue;
      let d = dist[idx];
      if (row > 0 && dist[idx - size] + 1 < d) d = dist[idx - size] + 1;
      if (col > 0 && dist[idx - 1] + 1 < d) d = dist[idx - 1] + 1;
      dist[idx] = d;
    }
  }
  for (let row = size - 1; row >= 0; row -= 1) {
    const rowOffset = row * size;
    for (let col = size - 1; col >= 0; col -= 1) {
      const idx = rowOffset + col;
      if (dist[idx] === 0) continue;
      let d = dist[idx];
      if (row + 1 < size && dist[idx + size] + 1 < d) d = dist[idx + size] + 1;
      if (col + 1 < size && dist[idx + 1] + 1 < d) d = dist[idx + 1] + 1;
      dist[idx] = d;
    }
  }

  for (let i = 0; i < count; i += 1) {
    const baseVal = Number.isFinite(base[i]) ? base[i] : 0;
    const d = dist[i];
    if (d === 0 || !isValidLocalHeight(localDem[i])) {
      out[i] = baseVal;
    } else if (d >= featherSteps) {
      out[i] = localDem[i];
    } else {
      const t = d / featherSteps;
      const w = t * t * (3 - 2 * t);
      out[i] = baseVal * (1 - w) + localDem[i] * w;
    }
  }

  return out;
}

/**
 * CesiumJS `TerrainProvider` supporting:
 * 1) Global open-data heightmaps (AWS Terrarium) across the entire planet,
 * 2) Local Float32 DEM tiles (`/tiles/{id}/terrain/{z}/{x}/{y}.f32` or mock generator), and
 * 3) Hybrid mode blending a local high-resolution DEM seamlessly onto the global surface.
 */
export class DemTerrainProvider implements TerrainProvider {
  readonly tilingScheme: GeographicTilingScheme;
  readonly hasWaterMask = false;
  readonly hasVertexNormals = false;
  readonly errorEvent = new Event<TerrainProvider.ErrorEvent>();
  readonly credit: Credit;
  readonly availability: TileAvailability;
  readonly size: number;
  readonly maxLevel: number;
  readonly minFetchLevel: number;
  private readonly flatTileBuffer: Float32Array;
  /**
   * The DEM may use another vertical datum than the world relief (tens of metres apart): pasted
   * as is it sits in a pit or on a plateau with walls around it. One offset per layer, from the
   * world relief inside the DEM bounds minus the DEM mean, puts it on the surrounding ground.
   */
  private verticalOffsetPromise: Promise<number> | null = null;
  private verticalOffset = 0;

  private readonly layer: LayerDetail | null;
  private readonly urlTemplate: string;
  private readonly bounds: [number, number, number, number] | null;
  private readonly globalSource: GlobalTerrainSource | null;
  private readonly localTileCache: Map<string, Float32Array> | null;
  private readonly maxLocalCacheEntries: number;
  private readonly mockTileGenerator?: (rect: DegreeRectangle, size: number) => Float32Array;
  private readonly onTileReady?: () => void;
  private readonly levelZeroMaximumGeometricError: number;
  private globalReachable: "unknown" | "online" | "offline" = "unknown";

  constructor(options: DemTerrainProviderOptions) {
    this.tilingScheme = new GeographicTilingScheme();
    this.size = options.size ?? DEFAULT_TERRAIN_TILE_SIZE;
    this.layer = options.layer ?? null;
    // Without a global base the server puts everything around the DEM at its floor; flat tiles
    // away from it must match, or the edge of the DEM tiles is a wall down to sea level.
    const floor =
      !options.globalSource && this.layer && hasValidElevationData(this.layer)
        ? computeDemElevationStats(this.layer).min
        : 0;
    this.flatTileBuffer =
      floor === 0
        ? FLAT_TILE_BUFFER
        : new Float32Array(FLAT_TILE_SIZE * FLAT_TILE_SIZE).fill(floor);
    this.urlTemplate = options.urlTemplate ?? "";
    this.bounds = this.layer?.bounds_wgs84 ?? null;
    this.globalSource = options.globalSource ?? null;
    this.localTileCache = options.localTileCache ?? null;
    this.maxLocalCacheEntries = Math.max(
      16,
      options.maxLocalCacheEntries ?? DEFAULT_MAX_LOCAL_CACHE_ENTRIES,
    );
    this.mockTileGenerator = options.mockTileGenerator;
    this.onTileReady = options.onTileReady;
    this.credit =
      typeof options.credit === "string"
        ? new Credit(options.credit)
        : (options.credit ?? new Credit(""));

    this.levelZeroMaximumGeometricError =
      TerrainProvider.getEstimatedLevelZeroGeometricErrorForAHeightmap(
        this.tilingScheme.ellipsoid,
        this.size,
        this.tilingScheme.getNumberOfXTilesAtLevel(0),
      );

    let demMaxLevel = 12;
    let demMinFetchLevel = 1;
    if (this.layer && this.bounds) {
      const [west, south, east, north] = this.bounds;
      const spanLon = Math.max(1e-9, west <= east ? east - west : 180 - west + (east + 180));
      const spanLat = Math.max(1e-9, north - south);
      const pixelDeg = Math.min(
        spanLon / Math.max(1, this.layer.width),
        spanLat / Math.max(1, this.layer.height),
      );
      const intervals = Math.max(1, this.size - 1);
      const rawMax = Math.ceil(Math.log2(180 / (intervals * pixelDeg)));
      demMaxLevel = Math.min(16, Math.max(12, Number.isFinite(rawMax) ? rawMax : 15));

      const demSpan = Math.max(spanLon, spanLat);
      const rawMin = Math.floor(Math.log2(180 / (demSpan * 4))) - 2;
      demMinFetchLevel = Math.min(demMaxLevel, Math.max(1, Number.isFinite(rawMin) ? rawMin : 1));
    }

    const globalMaxLevel = this.globalSource?.maxGeoLevel ?? 0;
    if (this.globalSource) {
      this.maxLevel = this.bounds ? Math.max(globalMaxLevel, demMaxLevel) : globalMaxLevel;
      this.minFetchLevel = demMinFetchLevel;
    } else {
      this.maxLevel = demMaxLevel;
      this.minFetchLevel = demMinFetchLevel;
    }

    // +1 so computeChildMaskForTile(maxLevel - 1, x, y) includes children at maxLevel.
    this.availability = new TileAvailability(this.tilingScheme, this.maxLevel + 1);
    const globalCoverageEndLevel = this.globalSource ? globalMaxLevel : 0;
    for (let level = 0; level <= globalCoverageEndLevel; level += 1) {
      this.availability.addAvailableTileRange(
        level,
        0,
        0,
        this.tilingScheme.getNumberOfXTilesAtLevel(level) - 1,
        this.tilingScheme.getNumberOfYTilesAtLevel(level) - 1,
      );
    }

    if (this.bounds) {
      const clampedWest = Math.max(-180, Math.min(180, this.bounds[0]));
      const clampedSouth = Math.max(-90, Math.min(90, this.bounds[1]));
      const clampedEast = Math.max(-180, Math.min(180, this.bounds[2]));
      const clampedNorth = Math.max(-90, Math.min(90, this.bounds[3]));
      const lonIntervals = splitLonIntervals(clampedWest, clampedEast);
      const startLevel = this.globalSource ? globalMaxLevel + 1 : 1;

      for (let level = startLevel; level <= this.maxLevel; level += 1) {
        for (const [intWest, intEast] of lonIntervals) {
          const sw = this.tilingScheme.positionToTileXY(
            Cartographic.fromDegrees(intWest, clampedSouth),
            level,
          );
          const ne = this.tilingScheme.positionToTileXY(
            Cartographic.fromDegrees(intEast, clampedNorth),
            level,
          );
          if (sw && ne) {
            this.availability.addAvailableTileRange(
              level,
              Math.min(sw.x, ne.x),
              Math.min(sw.y, ne.y),
              Math.max(sw.x, ne.x),
              Math.max(sw.y, ne.y),
            );
          }
        }
      }
    }
  }

  getLevelMaximumGeometricError(level: number): number {
    return level < 31
      ? this.levelZeroMaximumGeometricError / (1 << level)
      : this.levelZeroMaximumGeometricError / Math.pow(2, level);
  }

  getTileDataAvailable(x: number, y: number, level: number): boolean {
    if (level < 0 || level > this.maxLevel) {
      return false;
    }
    if (this.globalSource && level <= this.globalSource.maxGeoLevel) {
      return true;
    }
    if (level === 0) {
      return true;
    }
    return this.intersectsBounds(x, y, level);
  }

  loadTileDataAvailability(x: number, y: number, level: number): undefined {
    void x;
    void y;
    void level;
    return undefined;
  }

  requestTileGeometry(
    x: number,
    y: number,
    level: number,
    request?: Request,
  ): Promise<TerrainData> | undefined {
    if (request?.state === RequestState.CANCELLED) {
      return undefined;
    }

    const childTileMask =
      level < this.maxLevel ? this.availability.computeChildMaskForTile(level, x, y) : 0;

    const radRect = this.tilingScheme.tileXYToRectangle(x, y, level);
    const rect: DegreeRectangle = {
      west: CesiumMath.toDegrees(radRect.west),
      south: CesiumMath.toDegrees(radRect.south),
      east: CesiumMath.toDegrees(radRect.east),
      north: CesiumMath.toDegrees(radRect.north),
    };

    const canFetchLocal = Boolean(
      this.layer &&
      this.bounds &&
      (this.mockTileGenerator || this.urlTemplate) &&
      this.intersectsBounds(x, y, level) &&
      level >= this.minFetchLevel,
    );

    if (!canFetchLocal) {
      if (this.globalSource && level >= GLOBAL_MIN_FETCH_LEVEL) {
        const sampleSize = GLOBAL_TERRAIN_TILE_SIZE;
        const samplePromise = request
          ? this.globalSource.sampleRect(rect, level, sampleSize, request)
          : this.globalSource.sampleRect(rect, level, sampleSize);
        return samplePromise.then(({ heights }) => {
          queueMicrotask(() => this.onTileReady?.());
          return new HeightmapTerrainData({
            buffer: heights,
            width: sampleSize,
            height: sampleSize,
            childTileMask,
          });
        });
      }

      queueMicrotask(() => this.onTileReady?.());
      return Promise.resolve(
        new HeightmapTerrainData({
          buffer: this.flatTileBuffer,
          width: FLAT_TILE_SIZE,
          height: FLAT_TILE_SIZE,
          childTileMask,
        }),
      );
    }

    let localHeightsPromise: Promise<Float32Array>;
    if (this.mockTileGenerator) {
      localHeightsPromise = Promise.resolve(this.mockTileGenerator(rect, this.size));
    } else {
      const url = this.urlTemplate
        .replace("{z}", String(level))
        .replace("{x}", String(x))
        .replace("{y}", String(y));

      const cachedLocal = this.getCachedLocalTile(url);
      if (cachedLocal) {
        localHeightsPromise = Promise.resolve(cachedLocal);
      } else {
        const fetchPromise = Resource.fetchArrayBuffer({ url, request });
        if (!fetchPromise) {
          return undefined;
        }

        const expectedBytes = this.size * this.size * 4;
        localHeightsPromise = fetchPromise.then((buffer) => {
          if (buffer.byteLength !== expectedBytes) {
            throw new Error(
              `Unexpected terrain tile byteLength: got ${buffer.byteLength}, expected ${expectedBytes}`,
            );
          }
          const raw = new Float32Array(buffer);
          this.setCachedLocalTile(url, raw);
          return this.localTileCache ? new Float32Array(raw) : raw;
        });
      }
    }

    const globalSource = this.globalSource;
    if (!globalSource) {
      return localHeightsPromise.then((heights) => {
        for (let i = 0; i < heights.length; i += 1) {
          if (!isValidLocalHeight(heights[i])) {
            heights[i] = 0;
          }
        }
        queueMicrotask(() => this.onTileReady?.());
        return new HeightmapTerrainData({
          buffer: heights,
          width: this.size,
          height: this.size,
          childTileMask,
        });
      });
    }

    // Start global Terrarium sampling in parallel when we know or expect we'll need it
    // (initial online probe or tile crossing DEM edges), avoiding sequential round-trip latency.
    const shouldPrefetchGlobal =
      this.globalReachable !== "offline" &&
      (this.globalReachable === "unknown" || !this.isStrictlyInsideBounds(rect));
    const parallelGlobalPromise = shouldPrefetchGlobal
      ? request
        ? globalSource.sampleRect(rect, level, this.size, request)
        : globalSource.sampleRect(rect, level, this.size)
      : null;

    const applyOffset = (heights: Float32Array, offset: number): void => {
      if (offset === 0) return;
      for (let i = 0; i < heights.length; i += 1) {
        if (isValidLocalHeight(heights[i])) heights[i] += offset;
      }
    };

    const activeLayer = this.layer;
    const offsetPromise =
      this.globalReachable === "offline" ? Promise.resolve(0) : this.alignToWorld(globalSource);
    return localHeightsPromise.then(async (localHeights) => {
      const offset = await offsetPromise;
      const allValid = isAllValidLocal(localHeights);
      let buffer: Float32Array;

      if (this.globalReachable === "online") {
        applyOffset(localHeights, offset);
        if (allValid) {
          buffer = localHeights;
        } else {
          const globalRes = await (parallelGlobalPromise ??
            (request
              ? globalSource.sampleRect(rect, level, this.size, request)
              : globalSource.sampleRect(rect, level, this.size)));
          if (globalRes.hasData) {
            buffer = blendLocalDemOntoBase(globalRes.heights, localHeights, this.size);
          } else {
            // Absolute heights; holes settle to the DEM minimum instead of the missing base.
            const minBase = (activeLayer ? computeDemElevationStats(activeLayer).min : 0) + offset;
            buffer = blendLocalDemOntoBase(
              new Float32Array(this.size * this.size).fill(minBase),
              localHeights,
              this.size,
            );
          }
        }
      } else if (this.globalReachable === "offline") {
        buffer = applyOfflineShiftAndBlend(localHeights, activeLayer, this.size, allValid);
      } else {
        const globalRes = await (parallelGlobalPromise ??
          (request
            ? globalSource.sampleRect(rect, level, this.size, request)
            : globalSource.sampleRect(rect, level, this.size)));
        // Only the first answer decides: once tiles went out with absolute heights, a single
        // Terrarium timeout must not shift every later tile by the DEM minimum (steps at seams).
        if (globalRes.hasData) this.globalReachable = "online";
        else if (this.globalReachable === "unknown") this.globalReachable = "offline";
        if (globalRes.hasData) {
          applyOffset(localHeights, offset);
          buffer = allValid
            ? localHeights
            : blendLocalDemOntoBase(globalRes.heights, localHeights, this.size);
        } else if (this.globalReachable === "online") {
          applyOffset(localHeights, offset);
          // Absolute heights; holes settle to the DEM minimum instead of the missing base.
          const minBase = (activeLayer ? computeDemElevationStats(activeLayer).min : 0) + offset;
          buffer = allValid
            ? localHeights
            : blendLocalDemOntoBase(
                new Float32Array(this.size * this.size).fill(minBase),
                localHeights,
                this.size,
              );
        } else {
          buffer = applyOfflineShiftAndBlend(localHeights, activeLayer, this.size, allValid);
        }
      }

      queueMicrotask(() => this.onTileReady?.());
      return new HeightmapTerrainData({
        buffer,
        width: this.size,
        height: this.size,
        childTileMask,
      });
    });
  }

  private alignToWorld(globalSource: GlobalTerrainSource): Promise<number> {
    if (!this.verticalOffsetPromise) {
      const layer = this.layer;
      const bounds = this.bounds;
      this.verticalOffsetPromise = (async () => {
        if (!layer || !bounds || !hasValidElevationData(layer)) return 0;
        const [west, south, east, north] = bounds;
        const span = east >= west ? east - west : east + 360 - west;
        const points: Array<[number, number]> = [];
        for (const fx of [0.25, 0.5, 0.75]) {
          for (const fy of [0.25, 0.5, 0.75]) {
            let lon = west + span * fx;
            if (lon > 180) lon -= 360;
            points.push([lon, south + (north - south) * fy]);
          }
        }
        const samples = await Promise.all(
          points.map(([lon, lat]) => globalSource.samplePoint(lon, lat, 13).catch(() => null)),
        );
        const world = samples.filter((v): v is number => v !== null && Number.isFinite(v));
        if (world.length < 3) return 0;
        world.sort((a, b) => a - b);
        const median = world[Math.floor(world.length / 2)];
        this.verticalOffset = median - computeDemElevationStats(layer).mean;
        return this.verticalOffset;
      })();
    }
    return this.verticalOffsetPromise;
  }

  async sampleElevation(lonDeg: number, latDeg: number): Promise<number | null> {
    if (this.layer && this.bounds && hasValidElevationData(this.layer)) {
      const [west, south, east, north] = this.bounds;
      if (
        latDeg >= south &&
        latDeg <= north &&
        splitLonIntervals(west, east).some(([w, e]) => lonDeg >= w && lonDeg <= e)
      ) {
        const offset =
          this.globalSource && this.globalReachable !== "offline"
            ? await this.alignToWorld(this.globalSource)
            : this.verticalOffset;
        return computeDemElevationStats(this.layer).mean + offset;
      }
    }
    if (this.globalSource) {
      return this.globalSource.samplePoint(lonDeg, latDeg, 9);
    }
    return null;
  }

  private getCachedLocalTile(url: string): Float32Array | null {
    if (!this.localTileCache) return null;
    const cached = this.localTileCache.get(url);
    if (!cached) return null;
    this.localTileCache.delete(url);
    this.localTileCache.set(url, cached);
    // Return a fresh copy so in-place offline shifting or sanitization cannot mutate the cache.
    return new Float32Array(cached);
  }

  private setCachedLocalTile(url: string, heights: Float32Array): void {
    if (!this.localTileCache) return;
    if (this.localTileCache.has(url)) {
      this.localTileCache.delete(url);
    } else if (this.localTileCache.size >= this.maxLocalCacheEntries) {
      const oldest = this.localTileCache.keys().next().value;
      if (oldest !== undefined) {
        this.localTileCache.delete(oldest);
      }
    }
    this.localTileCache.set(url, new Float32Array(heights));
  }

  private isStrictlyInsideBounds(rect: DegreeRectangle): boolean {
    if (!this.bounds) return false;
    const [west, south, east, north] = this.bounds;
    if (rect.south < south + BOUNDS_EPSILON_DEG || rect.north > north - BOUNDS_EPSILON_DEG) {
      return false;
    }
    return splitLonIntervals(west, east).some(
      ([intWest, intEast]) =>
        rect.west >= intWest + BOUNDS_EPSILON_DEG && rect.east <= intEast - BOUNDS_EPSILON_DEG,
    );
  }

  private intersectsBounds(x: number, y: number, level: number): boolean {
    if (!this.bounds) {
      return false;
    }
    const radRect = this.tilingScheme.tileXYToRectangle(x, y, level);
    const tileWest = CesiumMath.toDegrees(radRect.west);
    const tileSouth = CesiumMath.toDegrees(radRect.south);
    const tileEast = CesiumMath.toDegrees(radRect.east);
    const tileNorth = CesiumMath.toDegrees(radRect.north);
    const [west, south, east, north] = this.bounds;
    if (tileNorth < south - BOUNDS_EPSILON_DEG || tileSouth > north + BOUNDS_EPSILON_DEG) {
      return false;
    }
    return splitLonIntervals(west, east).some(
      ([intWest, intEast]) =>
        tileEast >= intWest - BOUNDS_EPSILON_DEG && tileWest <= intEast + BOUNDS_EPSILON_DEG,
    );
  }
}
