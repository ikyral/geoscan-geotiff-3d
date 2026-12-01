import type { BandStats, LayerDetail, RenderParams } from "../types/api";
import { hexToRgb, parseRescale, parseStops, writeRgbStops } from "./colormap";
import { lonOffset, lonSpan } from "./geo";
import { splitLonIntervals } from "./terrainHelpers";
import { TERRARIUM_MAX_ZOOM, type GlobalTerrainSource } from "./globalTerrainSource";

/**
 * Mock tiles are drawn on the main thread: 128 px is 4x less work than 256 px and Cesium
 * stretches the texture over the 256 px tile, which is invisible on a smooth synthetic field.
 */
const MOCK_TILE_SIZE = 128;

export type DegreeRectangle = {
  west: number;
  south: number;
  east: number;
  north: number;
};

interface MockTileOptions {
  layer: LayerDetail;
  params: RenderParams;
  colormaps: Record<string, string[]>;
  size?: number;
}

const FALLBACK_STOPS: Record<string, string[]> = {
  terrain: ["#333399", "#00A65A", "#E6E664", "#8B5A2B", "#FFFFFF"],
  viridis: ["#440154", "#3B528B", "#21918C", "#5EC962", "#FDE725"],
  inferno: ["#000004", "#57106E", "#BB3754", "#F98E09", "#FCFFA4"],
  magma: ["#000004", "#51127C", "#B73779", "#FB8861", "#FCFDBF"],
  plasma: ["#0D0887", "#7E03A8", "#CC4778", "#F89540", "#F0F921"],
  cividis: ["#00224E", "#414D6B", "#7C7B78", "#BCAF6F", "#FEE838"],
  rdylgn: ["#A50026", "#F46D43", "#FFFFBF", "#66BD63", "#006837"],
  coolwarm: ["#3B4CC0", "#8DB0FE", "#DDDDDD", "#F4987A", "#B40426"],
  gray: ["#000000", "#555555", "#AAAAAA", "#FFFFFF"],
};

function hashString(text: string): number {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) / 4294967295;
}

/** Smooth pseudo-terrain field in `0..1` over normalized layer coordinates. */
function field(u: number, v: number, phase: number): number {
  const value =
    0.5 +
    0.24 * Math.sin(u * 9.1 + 1.3 + phase) * Math.cos(v * 7.7 - phase) +
    0.14 * Math.sin((u + v) * 23 + phase * 2) +
    0.08 * Math.cos(u * 41 - v * 37 + phase * 3);
  return Math.min(1, Math.max(0, value));
}

/** The field of one band: each band gets its own offset and phase, so channels differ. */
function bandField(band: number, phase: number): (u: number, v: number) => number {
  const du = band * 0.035;
  const dv = -band * 0.021;
  const bandPhase = phase + band * 0.7;
  return (u, v) => field(u + du, v + dv, bandPhase);
}

function mercatorY(latDeg: number): number {
  const lat = (Math.max(-85, Math.min(85, latDeg)) * Math.PI) / 180;
  return Math.log(Math.tan(Math.PI / 4 + lat / 2));
}

function inverseMercatorY(y: number): number {
  return ((2 * Math.atan(Math.exp(y)) - Math.PI / 2) * 180) / Math.PI;
}

function statsFor(layer: LayerDetail, band: number): BandStats | null {
  if (layer.bands_stats.length === 0) return null;
  const exact = layer.bands_stats.find((s) => s.band_index === band);
  if (exact) return exact;
  return layer.bands_stats.reduce((best, s) =>
    Math.abs(s.band_index - band) < Math.abs(best.band_index - band) ? s : best,
  );
}

function stopsFor(colormaps: Record<string, string[]>, id: string | null, fallback: string) {
  const key = id ?? fallback;
  return colormaps[key] ?? FALLBACK_STOPS[key] ?? FALLBACK_STOPS.gray;
}

/**
 * Procedurally render a tile for mock mode so layers and style changes are visible
 * on the globe without a running tiler. Pixels outside `bounds_wgs84` stay transparent.
 */
export function renderMockTile(
  tile: DegreeRectangle,
  { layer, params, colormaps, size = MOCK_TILE_SIZE }: MockTileOptions,
): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx || !layer.bounds_wgs84) return canvas;

  const [west, south, east, north] = layer.bounds_wgs84;
  const spanLon = lonSpan(west, east) || 1e-9;
  const spanLat = north - south || 1e-9;
  const yTop = mercatorY(tile.north);
  const yBottom = mercatorY(tile.south);

  const image = ctx.createImageData(size, size);
  const data = image.data;
  const phase = hashString(`${layer.id}|${params.expression ?? ""}`) * 6;
  const ranges = parseRescale(params.rescale);
  const kind = layer.raster_kind;
  const isExpression = Boolean(params.expression);
  const bands = params.bidx && params.bidx.length > 0 ? params.bidx : layer.data_bands;

  // Everything that does not depend on the pixel is resolved once per tile, not per pixel.
  const sampler = (band: number, slot: number) => {
    const stat = statsFor(layer, band);
    const explicit = ranges[slot] ?? ranges[0];
    const [lo, hi]: [number, number] =
      explicit ?? (stat ? [stat.min, stat.max] : layer.dtype === "uint8" ? [0, 255] : [0, 1]);
    const bandValue = bandField(band, phase);
    const p2 = stat?.p2 ?? 0;
    const spread = stat ? stat.p98 - stat.p2 : 0;
    /** Normalized `0..1` value of the band at layer coordinates `(u, v)`. */
    return (u: number, v: number): number => {
      // Same field as `elev` in the hillshade branch, so shading matches the colors.
      const f = bandValue(u, v);
      const value = stat ? p2 + (f - 0.1) * 1.25 * spread : f * 255;
      return hi === lo ? 0 : Math.min(1, Math.max(0, (value - lo) / (hi - lo)));
    };
  };

  // Like the tiler: without an explicit colormap single-band output is grayscale.
  const continuousStops = parseStops(stopsFor(colormaps, params.colormap, "gray"));
  const categories = (layer.categories ?? []).map((c) => hexToRgb(c.color_hex));
  const composite =
    !isExpression && (kind === "rgb_ortho" || kind === "multispectral") && bands.length >= 3;
  const channels = composite ? [0, 1, 2].map((slot) => sampler(bands[slot], slot)) : [];
  const singleBand = bands[0] ?? 1;
  const single = sampler(singleBand, 0);
  const hillshade = kind === "dem_elevation" && params.hillshade;

  const sunAz = ((params.azimuth - 90) * Math.PI) / 180;
  const sinAlt = Math.sin((params.altitude * Math.PI) / 180);
  const cosAlt = Math.cos((params.altitude * Math.PI) / 180);
  const delta = 0.004;
  const zScale = 6 * params.z_factor;
  const elev = bandField(singleBand, phase);

  for (let row = 0; row < size; row += 1) {
    const lat = inverseMercatorY(yTop + ((row + 0.5) / size) * (yBottom - yTop));
    const v = (north - lat) / spanLat;
    if (v < 0 || v > 1) continue;
    for (let col = 0; col < size; col += 1) {
      const lon = tile.west + ((col + 0.5) / size) * (tile.east - tile.west);
      // Offset east of `west`, so a layer across the antimeridian is painted on both sides.
      const u = lonOffset(lon, west) / spanLon;
      if (u < 0 || u > 1) continue;
      const offset = (row * size + col) * 4;

      if (composite) {
        data[offset] = Math.round(channels[0](u, v) * 255);
        data[offset + 1] = Math.round(channels[1](u, v) * 255);
        data[offset + 2] = Math.round(channels[2](u, v) * 255);
        data[offset + 3] = 255;
        continue;
      }

      if (kind === "categorical") {
        const f = field(u, v, phase);
        if (categories.length) {
          const rgb =
            categories[Math.min(categories.length - 1, Math.floor(f * categories.length))];
          data[offset] = rgb[0];
          data[offset + 1] = rgb[1];
          data[offset + 2] = rgb[2];
        } else {
          writeRgbStops(continuousStops, f, data, offset);
        }
      } else if (isExpression) {
        writeRgbStops(continuousStops, field(u, v, phase), data, offset);
      } else {
        writeRgbStops(continuousStops, single(u, v), data, offset);
        if (hillshade) {
          const dzdx = (elev(u + delta, v) - elev(u - delta, v)) * zScale;
          const dzdy = (elev(u, v + delta) - elev(u, v - delta)) * zScale;
          const slope = Math.atan(Math.hypot(dzdx, dzdy) * 20);
          const aspect = Math.atan2(dzdy, -dzdx);
          const shade =
            sinAlt * Math.cos(slope) + cosAlt * Math.sin(slope) * Math.cos(sunAz - aspect);
          const k = 0.35 + 0.65 * Math.max(0, shade);
          data[offset] *= k;
          data[offset + 1] *= k;
          data[offset + 2] *= k;
        }
      }

      data[offset + 3] = 255;
    }
  }

  ctx.putImageData(image, 0, 0);
  return canvas;
}

/**
 * Procedurally sample a Float32 heightmap tile (in meters) for mock 3D terrain mode.
 * Vertices are placed on the exact tile grid (`0..size-1`) so adjacent tiles share identical
 * edge elevations without seams. Vertices outside `bounds_wgs84` receive `fill`.
 */
export function renderMockTerrainTile(
  tile: DegreeRectangle,
  layer: LayerDetail,
  size = 65,
  fill = 0,
): Float32Array {
  const heights = new Float32Array(size * size);
  if (fill !== 0) heights.fill(fill);
  if (!layer.bounds_wgs84 || size <= 0) return heights;

  const [west, south, east, north] = layer.bounds_wgs84;
  if (tile.north < south || tile.south > north) {
    return heights;
  }
  const lonIntervals = splitLonIntervals(west, east);
  if (!lonIntervals.some(([w, e]) => tile.east >= w && tile.west <= e)) {
    return heights;
  }

  const spanLon = Math.max(1e-9, west <= east ? east - west : 180 - west + (east + 180));
  const spanLat = north - south || 1e-9;
  const phase = hashString(`${layer.id}|`) * 6;
  const band = layer.data_bands[0] ?? 1;
  const elev = bandField(band, phase);
  const stat = statsFor(layer, band);
  const p2 = stat?.p2 ?? 0;
  const spread = stat ? stat.p98 - stat.p2 : 0;
  const minElev = stat ? Math.min(stat.min, stat.max) : 0;
  const maxElev = stat ? Math.max(stat.min, stat.max) : 255;
  const denom = size > 1 ? size - 1 : 1;

  for (let row = 0; row < size; row += 1) {
    const lat = tile.north - (row / denom) * (tile.north - tile.south);
    const v = (north - lat) / spanLat;
    if (v < 0 || v > 1) continue;
    for (let col = 0; col < size; col += 1) {
      const lon = tile.west + (col / denom) * (tile.east - tile.west);
      const u =
        west <= east ? (lon - west) / spanLon : ((lon >= west ? lon : lon + 360) - west) / spanLon;
      if (u < 0 || u > 1) continue;

      const f = elev(u, v);
      const raw = stat ? p2 + (f - 0.1) * 1.25 * spread : f * 255;
      const clamped = Math.min(maxElev, Math.max(minElev, raw));
      heights[row * size + col] = Number.isFinite(clamped) ? clamped : fill;
    }
  }

  return heights;
}

function mockGlobalElevation(lonDeg: number, latDeg: number): number {
  const macro =
    120 +
    55 * Math.sin((lonDeg * Math.PI) / 18) * Math.cos((latDeg * Math.PI) / 14) +
    35 * Math.cos((lonDeg * Math.PI) / 4.5 + (latDeg * Math.PI) / 3.2) +
    15 * Math.sin(lonDeg * 2.3 - latDeg * 1.7);
  return Math.max(20, Math.min(220, macro));
}

/**
 * Deterministic procedural global terrain source for `mockMode = true`, avoiding external
 * network requests while draping mock layers onto continuous rolling hills.
 */
export function createMockGlobalTerrainSource(): GlobalTerrainSource {
  return {
    maxGeoLevel: TERRARIUM_MAX_ZOOM + 1,
    sampleRect(rect, _geoLevel, size) {
      const heights = new Float32Array(Math.max(0, size * size));
      if (size <= 0) {
        return Promise.resolve({ heights, hasData: false });
      }
      const denom = size > 1 ? size - 1 : 1;
      for (let row = 0; row < size; row += 1) {
        const lat = rect.north - (row / denom) * (rect.north - rect.south);
        for (let col = 0; col < size; col += 1) {
          const lon = rect.west + (col / denom) * (rect.east - rect.west);
          heights[row * size + col] = mockGlobalElevation(lon, lat);
        }
      }
      return Promise.resolve({ heights, hasData: true });
    },
    samplePoint(lonDeg, latDeg) {
      return Promise.resolve(mockGlobalElevation(lonDeg, latDeg));
    },
    clear() {
      // Stateless procedural field: nothing to clear.
    },
  };
}
