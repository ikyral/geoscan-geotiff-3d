import type { ColormapPreset } from "../types/api";

export type Rgb = [number, number, number];

const GRAY_STOPS = ["#000000", "#FFFFFF"];

export function hexToRgb(hex: string): Rgb {
  const clean = hex.replace("#", "");
  const full =
    clean.length === 3
      ? clean
          .split("")
          .map((ch) => ch + ch)
          .join("")
      : clean.slice(0, 6);
  const value = Number.parseInt(full, 16);
  if (Number.isNaN(value)) return [0, 0, 0];
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

/** Linearly interpolate a color from evenly spaced gradient stops, `t` in `0..1`. */
export function sampleStops(stops: string[], t: number): Rgb {
  const palette = stops.length > 0 ? stops : GRAY_STOPS;
  if (palette.length === 1) return hexToRgb(palette[0]);
  const clamped = Math.min(1, Math.max(0, Number.isFinite(t) ? t : 0));
  const scaled = clamped * (palette.length - 1);
  const idx = Math.min(palette.length - 2, Math.floor(scaled));
  const frac = scaled - idx;
  const a = hexToRgb(palette[idx]);
  const b = hexToRgb(palette[idx + 1]);
  return [
    Math.round(a[0] + (b[0] - a[0]) * frac),
    Math.round(a[1] + (b[1] - a[1]) * frac),
    Math.round(a[2] + (b[2] - a[2]) * frac),
  ];
}

export function gradientCss(stops: string[] | undefined): string {
  const palette = stops && stops.length > 0 ? stops : GRAY_STOPS;
  if (palette.length === 1) return palette[0];
  return `linear-gradient(to right, ${palette.join(", ")})`;
}

export function colormapLookup(colormaps: ColormapPreset[]): Record<string, string[]> {
  return Object.fromEntries(colormaps.map((item) => [item.id, item.stops]));
}

/** Parse `"min,max"` or per-band `"a,b;c,d;e,f"` rescale strings. Invalid parts are dropped. */
export function parseRescale(rescale: string | null | undefined): Array<[number, number]> {
  if (!rescale) return [];
  const ranges: Array<[number, number]> = [];
  for (const part of rescale.split(";")) {
    const [lo, hi] = part.split(",").map((v) => Number.parseFloat(v));
    if (Number.isFinite(lo) && Number.isFinite(hi)) ranges.push([lo, hi]);
  }
  return ranges;
}

export function formatRescale(ranges: Array<[number, number]>): string | null {
  if (ranges.length === 0) return null;
  return ranges.map(([lo, hi]) => `${trimNumber(lo)},${trimNumber(hi)}`).join(";");
}

function trimNumber(value: number): string {
  return String(Number(value.toFixed(4)));
}
