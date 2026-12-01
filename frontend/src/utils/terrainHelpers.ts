import type { ContinuousSubKind, LayerDetail, LayerStatus, RasterKind } from "../types/api";

export const DEFAULT_TERRAIN_TILE_SIZE = 65;
export const GLOBAL_TERRAIN_TILE_SIZE = 33;
export const GLOBAL_TERRAIN_ID = "__global__";
export const LOCAL_DEM_NODATA_SENTINEL = -99999;
export const LOCAL_DEM_NODATA_THRESHOLD = -90000;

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

export function hasValidElevationData(layer: Pick<LayerDetail, "bands_stats">): boolean {
  return layer.bands_stats.length === 0 || layer.bands_stats.some((s) => s.valid_percent > 0);
}

export interface LayerCameraFraming {
  range: number;
  pitchDeg: number;
  minClearanceM: number;
  hasValidPixels: boolean;
  isNarrowStrip: boolean;
}

/**
 * Compute comfortable camera range, pitch, and minimum terrain clearance for any GeoTIFF,
 * preventing empty all-nodata layers or narrow/small strips from zooming into blurry basemap textures.
 */
export function computeLayerCameraFraming(
  layer: Pick<LayerDetail, "bounds_wgs84" | "bands_stats">,
  sphereRadiusM: number,
  isObliqueTarget: boolean,
): LayerCameraFraming {
  const hasValidPixels = hasValidElevationData(layer);
  let isNarrowStrip = false;

  if (layer.bounds_wgs84) {
    const [west, south, east, north] = layer.bounds_wgs84;
    const spanLon = west <= east ? east - west : 180 - west + (east + 180);
    const spanLat = Math.max(0, north - south);
    const midLat = 0.5 * (south + north);
    const cosLat = Math.max(0.05, Math.cos((midLat * Math.PI) / 180));
    const widthM = spanLon * 111_320 * cosLat;
    const heightM = spanLat * 111_320;
    const minDimM = Math.min(widthM, heightM);
    const maxDimM = Math.max(widthM, heightM);
    const aspectRatio = maxDimM / Math.max(1, minDimM);
    isNarrowStrip = aspectRatio >= 8 && minDimM < 80;
  }

  if (!hasValidPixels) {
    return {
      range: Math.max(sphereRadiusM * 4.0, 3500),
      pitchDeg: -48,
      minClearanceM: 1200,
      hasValidPixels,
      isNarrowStrip,
    };
  }

  if (isNarrowStrip) {
    return {
      range: Math.max(sphereRadiusM * 3.2, 1500),
      pitchDeg: isObliqueTarget ? -38 : -45,
      minClearanceM: 500,
      hasValidPixels,
      isNarrowStrip,
    };
  }

  return {
    range: Math.max(sphereRadiusM * 2.6, 550),
    pitchDeg: isObliqueTarget ? -35 : -42,
    minClearanceM: Math.max(250, Math.min(800, sphereRadiusM * 0.8)),
    hasValidPixels,
    isNarrowStrip,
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
