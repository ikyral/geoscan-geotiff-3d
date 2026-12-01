import type { LayerDetail } from "../types/api";
import { boundsContain } from "./geo";

/** Vertices per terrain tile side, as served by `/tiles/{id}/terrain/{z}/{x}/{y}.f32`. */
export const HEIGHTMAP_SIZE = 65;

type Bounds = [number, number, number, number];

/**
 * Heights above the DEM minimum: the relief stands on the ellipsoid like the rest of the
 * globe instead of floating kilometres up (Mongolia starts at 2.8 km). No data becomes 0.
 */
export function toRelativeHeights(raw: Float32Array, base: number): Float32Array {
  const out = new Float32Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) {
    const h = raw[i];
    out[i] = Number.isFinite(h) ? Math.max(0, h - base) : 0;
  }
  return out;
}

export function terrainBase(layer: LayerDetail): number {
  const stat = layer.bands_stats.find((s) => s.band_index === layer.data_bands[0]);
  return stat && stat.valid_percent > 0 ? stat.min : 0;
}

/** Longitude spans of `[west, east]`; a range across the antimeridian (west > east) is split. */
function lonSpans(west: number, east: number): Array<[number, number]> {
  return west <= east
    ? [[west, east]]
    : [
        [west, 180],
        [-180, east],
      ];
}

export function rectIntersectsBounds(
  [west, south, east, north]: Bounds,
  [bw, bs, be, bn]: Bounds,
): boolean {
  if (!(south < bn && north > bs)) return false;
  return lonSpans(west, east).some(([w, e]) =>
    lonSpans(bw, be).some(([w2, e2]) => w < e2 && e > w2),
  );
}

const flatTile = () => new Float32Array(HEIGHTMAP_SIZE * HEIGHTMAP_SIZE);

export interface HeightCallbackOptions {
  bounds: Bounds;
  base: number;
  /** Degrees of a terrain tile: [west, south, east, north]. */
  tileRect: (x: number, y: number, level: number) => Bounds;
  /** Raw heights in metres (NaN = no data), row 0 = north. */
  fetchHeights: (level: number, x: number, y: number) => Promise<Float32Array>;
  onError?: (error: unknown) => void;
}

/**
 * Cesium asks for every terrain tile of the globe: tiles away from the DEM are answered flat
 * at once, without a request; a failed tile stays flat rather than leaving a hole.
 */
export function makeHeightCallback({
  bounds,
  base,
  tileRect,
  fetchHeights,
  onError,
}: HeightCallbackOptions): (x: number, y: number, level: number) => Promise<Float32Array> {
  return async (x, y, level) => {
    if (!rectIntersectsBounds(tileRect(x, y, level), bounds)) return flatTile();
    try {
      const raw = await fetchHeights(level, x, y);
      // A proxy error page or a cut answer would hand Cesium a grid of the wrong size.
      if (raw.length !== HEIGHTMAP_SIZE * HEIGHTMAP_SIZE) {
        throw new Error(`Terrain tile has ${raw.length} heights`);
      }
      return toRelativeHeights(raw, base);
    } catch (error) {
      onError?.(error);
      return flatTile();
    }
  };
}

/** Demo mode has no tiler: smooth hills between the layer's 2nd and 98th percentiles. */
export function mockHeights([west, south, east, north]: Bounds, layer: LayerDetail): Float32Array {
  const out = flatTile().fill(Number.NaN);
  const bounds = layer.bounds_wgs84;
  const stat = layer.bands_stats[0];
  if (!bounds || !stat) return out;
  const [bw, bs, be, bn] = bounds;
  const span = Math.max(stat.p98 - stat.p2, 1);
  const last = HEIGHTMAP_SIZE - 1;
  for (let row = 0; row < HEIGHTMAP_SIZE; row += 1) {
    const lat = north - ((north - south) * row) / last;
    for (let col = 0; col < HEIGHTMAP_SIZE; col += 1) {
      const lon = west + ((east - west) * col) / last;
      if (!boundsContain(bounds, lon, lat)) continue;
      const u = (lon - bw) / (be - bw);
      const v = (lat - bs) / (bn - bs);
      const hills = 0.5 + 0.3 * Math.sin(u * 7) * Math.cos(v * 5) + 0.2 * Math.sin((u + v) * 13);
      out[row * HEIGHTMAP_SIZE + col] = stat.p2 + span * hills;
    }
  }
  return out;
}
