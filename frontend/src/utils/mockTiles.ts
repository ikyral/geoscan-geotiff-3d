import type { BandStats, LayerDetail, RenderParams } from "../types/api";
import { hexToRgb, parseRescale, sampleStops, type Rgb } from "./colormap";

export const MOCK_TILE_SIZE = 256;

export interface DegreeRectangle {
  west: number;
  south: number;
  east: number;
  north: number;
}

export interface MockTileOptions {
  layer: LayerDetail;
  params: RenderParams;
  colormaps: Record<string, string[]>;
  size?: number;
}

const FALLBACK_STOPS: Record<string, string[]> = {
  terrain: ["#333399", "#00A65A", "#E6E664", "#8B5A2B", "#FFFFFF"],
  inferno: ["#000004", "#57106E", "#BB3754", "#F98E09", "#FCFFA4"],
  rdylgn: ["#A50026", "#F46D43", "#FFFFBF", "#66BD63", "#006837"],
  viridis: ["#440154", "#3B528B", "#21918C", "#5EC962", "#FDE725"],
  gray: ["#000000", "#FFFFFF"],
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
  const spanLon = east - west || 1e-9;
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

  const bandRange = (band: number, slot: number): [number, number] => {
    const explicit = ranges[slot] ?? ranges[0];
    if (explicit) return explicit;
    const stat = statsFor(layer, band);
    if (stat) return [stat.min, stat.max];
    return layer.dtype === "uint8" ? [0, 255] : [0, 1];
  };

  const bandValue = (band: number, u: number, v: number): number => {
    const stat = statsFor(layer, band);
    // Same offsets as `elev` in the hillshade branch, so shading matches the colors.
    const f = field(u + band * 0.035, v - band * 0.021, phase + band * 0.7);
    if (!stat) return f * 255;
    return stat.p2 + (f - 0.1) * 1.25 * (stat.p98 - stat.p2);
  };

  const normalize = (value: number, [lo, hi]: [number, number]) =>
    hi === lo ? 0 : Math.min(1, Math.max(0, (value - lo) / (hi - lo)));

  const continuousStops = stopsFor(
    colormaps,
    params.colormap,
    kind === "dem_elevation" ? "terrain" : isExpression ? "rdylgn" : "gray",
  );
  const categories = (layer.categories ?? []).map((c) => hexToRgb(c.color_hex));

  const sunAz = ((params.azimuth - 90) * Math.PI) / 180;
  const sunAlt = (params.altitude * Math.PI) / 180;
  const delta = 0.004;

  for (let row = 0; row < size; row += 1) {
    const lat = inverseMercatorY(yTop + ((row + 0.5) / size) * (yBottom - yTop));
    const v = (north - lat) / spanLat;
    for (let col = 0; col < size; col += 1) {
      const lon = tile.west + ((col + 0.5) / size) * (tile.east - tile.west);
      const u = (lon - west) / spanLon;
      const offset = (row * size + col) * 4;
      if (u < 0 || u > 1 || v < 0 || v > 1) continue;

      let rgb: Rgb;
      if (kind === "categorical") {
        const f = field(u, v, phase);
        rgb = categories.length
          ? categories[Math.min(categories.length - 1, Math.floor(f * categories.length))]
          : sampleStops(continuousStops, f);
      } else if (isExpression) {
        rgb = sampleStops(continuousStops, field(u, v, phase));
      } else if ((kind === "rgb_ortho" || kind === "multispectral") && bands.length >= 3) {
        rgb = [0, 1, 2].map((slot) =>
          Math.round(normalize(bandValue(bands[slot], u, v), bandRange(bands[slot], slot)) * 255),
        ) as Rgb;
      } else {
        const band = bands[0] ?? 1;
        const t = normalize(bandValue(band, u, v), bandRange(band, 0));
        rgb = sampleStops(continuousStops, t);
        if (kind === "dem_elevation" && params.hillshade) {
          const z = 6 * params.z_factor;
          const elev = (du: number, dv: number) =>
            field(u + du + band * 0.035, v + dv - band * 0.021, phase + band * 0.7);
          const dzdx = (elev(delta, 0) - elev(-delta, 0)) * z;
          const dzdy = (elev(0, delta) - elev(0, -delta)) * z;
          const slope = Math.atan(Math.hypot(dzdx, dzdy) * 20);
          const aspect = Math.atan2(dzdy, -dzdx);
          const shade =
            Math.sin(sunAlt) * Math.cos(slope) +
            Math.cos(sunAlt) * Math.sin(slope) * Math.cos(sunAz - aspect);
          const k = 0.35 + 0.65 * Math.max(0, shade);
          rgb = [rgb[0] * k, rgb[1] * k, rgb[2] * k];
        }
      }

      data[offset] = rgb[0];
      data[offset + 1] = rgb[1];
      data[offset + 2] = rgb[2];
      data[offset + 3] = 255;
    }
  }

  ctx.putImageData(image, 0, 0);
  return canvas;
}
