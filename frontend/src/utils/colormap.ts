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
  // parseInt would read the "12" of "12zz00" and return a random color.
  if (!/^[0-9a-f]{6}$/i.test(full)) return [0, 0, 0];
  const value = Number.parseInt(full, 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

/** Parse gradient stops once, so hot loops do not re-parse hex strings for every pixel. */
export function parseStops(stops: string[]): Rgb[] {
  return (stops.length > 0 ? stops : GRAY_STOPS).map(hexToRgb);
}

/** Linearly interpolate a color from evenly spaced pre-parsed stops, `t` in `0..1`. */
export function sampleRgbStops(palette: Rgb[], t: number): Rgb {
  if (palette.length === 1) return palette[0];
  const clamped = Math.min(1, Math.max(0, Number.isNaN(t) ? 0 : t));
  const scaled = clamped * (palette.length - 1);
  const idx = Math.min(palette.length - 2, Math.floor(scaled));
  const frac = scaled - idx;
  const a = palette[idx];
  const b = palette[idx + 1];
  return [
    Math.round(a[0] + (b[0] - a[0]) * frac),
    Math.round(a[1] + (b[1] - a[1]) * frac),
    Math.round(a[2] + (b[2] - a[2]) * frac),
  ];
}

/**
 * Write an interpolated RGB color directly into a `Uint8ClampedArray` pixel buffer at
 * `offset` without allocating a temporary `[r, g, b]` tuple.
 */
export function writeRgbStops(
  palette: Rgb[],
  t: number,
  out: Uint8ClampedArray,
  offset: number,
): void {
  if (palette.length === 1) {
    const c = palette[0];
    out[offset] = c[0];
    out[offset + 1] = c[1];
    out[offset + 2] = c[2];
    return;
  }
  const clamped = Math.min(1, Math.max(0, Number.isFinite(t) ? t : 0));
  const scaled = clamped * (palette.length - 1);
  const idx = Math.min(palette.length - 2, Math.floor(scaled));
  const frac = scaled - idx;
  const a = palette[idx];
  const b = palette[idx + 1];
  out[offset] = Math.round(a[0] + (b[0] - a[0]) * frac);
  out[offset + 1] = Math.round(a[1] + (b[1] - a[1]) * frac);
  out[offset + 2] = Math.round(a[2] + (b[2] - a[2]) * frac);
}

export function gradientCss(stops: string[] | undefined): string {
  const palette = stops && stops.length > 0 ? stops : GRAY_STOPS;
  if (palette.length === 1) return palette[0];
  return `linear-gradient(to right, ${palette.join(", ")})`;
}

/** Russian names for well-known palettes; proper names like Viridis stay as the server sends them. */
const COLORMAP_LABEL: Record<string, string> = {
  terrain: "Рельеф",
  inferno: "Inferno (тепловая)",
  rdylgn: "Красный–зелёный",
  coolwarm: "Холодный–тёплый",
  gray: "Оттенки серого",
};

export function colormapLabel(preset: ColormapPreset): string {
  return COLORMAP_LABEL[preset.id] ?? preset.name;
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

export type RescaleInputResult =
  { ok: true; rescale: string | null } | { ok: false; error: string };

/**
 * Strict check of a user-typed rescale: empty input means "no rescale", otherwise every
 * `;`-separated part must be `min,max` with `min < max` and the number of ranges must be
 * one of `allowedCounts`. Returns the normalized string or a human-readable error.
 */
export function checkRescaleInput(text: string, allowedCounts: number[]): RescaleInputResult {
  const trimmed = text.trim();
  if (!trimmed) return { ok: true, rescale: null };
  const ranges: Array<[number, number]> = [];
  for (const rawPart of trimmed.split(";")) {
    const part = rawPart.trim();
    const values = part.split(",").map((v) => v.trim());
    if (values.length !== 2 || values.some((v) => v === "")) {
      return {
        ok: false,
        error: `«${part}»: нужно два числа через запятую, дробная часть через точку (0.5)`,
      };
    }
    const bad = values.find((v) => !Number.isFinite(Number(v)));
    if (bad !== undefined) return { ok: false, error: `«${bad}» не число` };
    const [lo, hi] = values.map(Number);
    if (lo >= hi) return { ok: false, error: `«${part}»: первое число должно быть меньше второго` };
    ranges.push([lo, hi]);
  }
  if (!allowedCounts.includes(ranges.length)) {
    return {
      ok: false,
      error:
        allowedCounts.length === 1 && allowedCounts[0] === 1
          ? "Нужен один диапазон: два числа через запятую, без «;»"
          : `Укажите диапазонов: ${allowedCounts.join(" или ")} (сейчас ${ranges.length})`,
    };
  }
  return { ok: true, rescale: formatRescale(ranges) };
}

export function formatRescale(ranges: Array<[number, number]>): string | null {
  if (ranges.length === 0) return null;
  return ranges.map(([lo, hi]) => `${trimNumber(lo)},${trimNumber(hi)}`).join(";");
}

/** Ten significant digits keep what the user typed and drop float noise like `0.30000000000000004`. */
function trimNumber(value: number): string {
  return String(Number(value.toPrecision(10)));
}
