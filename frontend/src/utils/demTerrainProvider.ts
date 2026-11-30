import {
  Cartographic,
  Credit,
  Event,
  GeographicTilingScheme,
  HeightmapTerrainData,
  Math as CesiumMath,
  Resource,
  TerrainProvider,
  TileAvailability,
  type Request,
  type TerrainData,
} from "cesium";

import type { ContinuousSubKind, LayerDetail, LayerStatus, RasterKind } from "../types/api";
import type { DegreeRectangle } from "./mockTiles";

export const DEFAULT_TERRAIN_TILE_SIZE = 65;

const FLAT_TILE_SIZE = 17;
const BOUNDS_EPSILON_DEG = 1e-9;

export interface DemTerrainProviderOptions {
  layer: LayerDetail;
  urlTemplate: string;
  size?: number;
  credit?: Credit | string;
  mockTileGenerator?: (rect: DegreeRectangle, size: number) => Float32Array;
}

export function splitLonIntervals(west: number, east: number): Array<[number, number]> {
  return west <= east
    ? [[west, east]]
    : [
        [west, 180],
        [-180, east],
      ];
}

export function computeDemElevationStats(layer: LayerDetail): {
  min: number;
  max: number;
  mean: number;
} {
  const stat = layer.bands_stats[0];
  if (!stat) {
    return { min: 0, max: 0, mean: 0 };
  }
  return {
    min: Number.isFinite(stat.min) ? stat.min : 0,
    max: Number.isFinite(stat.max) ? stat.max : 0,
    mean: Number.isFinite(stat.mean) ? stat.mean : 0,
  };
}

export function isTerrainCapable(layer: {
  raster_kind: RasterKind;
  sub_kind: ContinuousSubKind | null;
  status: LayerStatus;
  bounds_wgs84: [number, number, number, number] | null;
}): boolean {
  return (
    layer.status === "ready" &&
    Boolean(layer.bounds_wgs84) &&
    (layer.raster_kind === "dem_elevation" || layer.sub_kind === "elevation")
  );
}

/**
 * CesiumJS `TerrainProvider` backed by Float32 heightmap tiles (`/tiles/{id}/terrain/{z}/{x}/{y}.f32`)
 * or a procedural mock generator, restricted to the DEM's `bounds_wgs84` so out-of-bounds tiles
 * resolve immediately to a flat zero-height mesh without hitting the backend.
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

  private readonly urlTemplate: string;
  private readonly bounds: [number, number, number, number] | null;
  private readonly mockTileGenerator?: (rect: DegreeRectangle, size: number) => Float32Array;
  private readonly levelZeroMaximumGeometricError: number;

  constructor(options: DemTerrainProviderOptions) {
    this.tilingScheme = new GeographicTilingScheme();
    this.size = options.size ?? DEFAULT_TERRAIN_TILE_SIZE;
    this.urlTemplate = options.urlTemplate;
    this.bounds = options.layer.bounds_wgs84;
    this.mockTileGenerator = options.mockTileGenerator;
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

    if (this.bounds) {
      const [west, south, east, north] = this.bounds;
      const spanLon = Math.max(1e-9, west <= east ? east - west : 180 - west + (east + 180));
      const spanLat = Math.max(1e-9, north - south);
      const pixelDeg = Math.min(
        spanLon / Math.max(1, options.layer.width),
        spanLat / Math.max(1, options.layer.height),
      );
      const intervals = Math.max(1, this.size - 1);
      const rawMax = Math.ceil(Math.log2(180 / (intervals * pixelDeg)));
      this.maxLevel = Math.min(18, Math.max(12, Number.isFinite(rawMax) ? rawMax : 15));

      const demSpan = Math.max(spanLon, spanLat);
      const rawMin = Math.floor(Math.log2(180 / (demSpan * 4))) - 2;
      this.minFetchLevel = Math.min(
        this.maxLevel,
        Math.max(1, Number.isFinite(rawMin) ? rawMin : 1),
      );
    } else {
      this.maxLevel = 12;
      this.minFetchLevel = 1;
    }

    // +1 so computeChildMaskForTile(maxLevel - 1, x, y) includes children at maxLevel.
    this.availability = new TileAvailability(this.tilingScheme, this.maxLevel + 1);
    this.availability.addAvailableTileRange(
      0,
      0,
      0,
      this.tilingScheme.getNumberOfXTilesAtLevel(0) - 1,
      this.tilingScheme.getNumberOfYTilesAtLevel(0) - 1,
    );

    if (this.bounds) {
      const clampedWest = Math.max(-180, Math.min(180, this.bounds[0]));
      const clampedSouth = Math.max(-90, Math.min(90, this.bounds[1]));
      const clampedEast = Math.max(-180, Math.min(180, this.bounds[2]));
      const clampedNorth = Math.max(-90, Math.min(90, this.bounds[3]));
      const lonIntervals = splitLonIntervals(clampedWest, clampedEast);

      for (let level = 1; level <= this.maxLevel; level += 1) {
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
    const childTileMask =
      level < this.maxLevel ? this.availability.computeChildMaskForTile(level, x, y) : 0;

    if (!this.intersectsBounds(x, y, level) || level < this.minFetchLevel) {
      return Promise.resolve(
        new HeightmapTerrainData({
          buffer: new Float32Array(FLAT_TILE_SIZE * FLAT_TILE_SIZE),
          width: FLAT_TILE_SIZE,
          height: FLAT_TILE_SIZE,
          childTileMask,
        }),
      );
    }

    const radRect = this.tilingScheme.tileXYToRectangle(x, y, level);
    const rect: DegreeRectangle = {
      west: CesiumMath.toDegrees(radRect.west),
      south: CesiumMath.toDegrees(radRect.south),
      east: CesiumMath.toDegrees(radRect.east),
      north: CesiumMath.toDegrees(radRect.north),
    };

    if (this.mockTileGenerator) {
      return Promise.resolve(
        new HeightmapTerrainData({
          buffer: this.mockTileGenerator(rect, this.size),
          width: this.size,
          height: this.size,
          childTileMask,
        }),
      );
    }

    const url = this.urlTemplate
      .replace("{z}", String(level))
      .replace("{x}", String(x))
      .replace("{y}", String(y));

    const fetchPromise = Resource.fetchArrayBuffer({ url, request });
    if (!fetchPromise) {
      return undefined;
    }

    const expectedBytes = this.size * this.size * 4;
    return fetchPromise.then((buffer) => {
      if (buffer.byteLength !== expectedBytes) {
        throw new Error(
          `Unexpected terrain tile byteLength: got ${buffer.byteLength}, expected ${expectedBytes}`,
        );
      }
      const heights = new Float32Array(buffer);
      for (let i = 0; i < heights.length; i += 1) {
        if (!Number.isFinite(heights[i])) {
          heights[i] = 0;
        }
      }
      return new HeightmapTerrainData({
        buffer: heights,
        width: this.size,
        height: this.size,
        childTileMask,
      });
    });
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
