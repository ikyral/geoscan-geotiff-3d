import type { ComplexityTier, ContinuousSubKind, LayerStatus, RasterKind } from "../types/api";

export const TIER_LABEL: Record<ComplexityTier, string> = {
  simple: "Простой",
  medium: "Средний",
  complex: "Сложный",
};

export const KIND_LABEL: Record<RasterKind, string> = {
  rgb_ortho: "Ортофотоплан",
  dem_elevation: "Модель рельефа",
  single_band_continuous: "Одноканальный",
  categorical: "Карта классов",
  multispectral: "Мультиспектральный",
};

export const SUB_KIND_LABEL: Record<ContinuousSubKind, string | null> = {
  elevation: "высоты",
  thermal: "температура",
  index: "индекс",
  generic: null,
};

export const STATUS_LABEL: Record<LayerStatus, string> = {
  queued: "В очереди",
  scanning: "Анализ файла",
  converting: "Конвертация в COG",
  ready: "Готов",
  error: "Ошибка",
};

export const PENDING_STATUSES: ReadonlySet<LayerStatus> = new Set([
  "queued",
  "scanning",
  "converting",
]);

/** Fixed-point number with the Russian decimal comma: `436,4`. */
function fixed(value: number, digits: number): string {
  return value.toLocaleString("ru-RU", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined) return "—";
  if (bytes < 1024) return `${bytes} Б`;
  if (bytes < 1024 * 1024) return `${fixed(bytes / 1024, 1)} КБ`;
  if (bytes < 1024 * 1024 * 1024) return `${fixed(bytes / (1024 * 1024), 1)} МБ`;
  return `${fixed(bytes / (1024 * 1024 * 1024), 2)} ГБ`;
}

export function formatNumber(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  if (Number.isInteger(value)) return value.toLocaleString("ru-RU");
  return value.toLocaleString("ru-RU", { maximumFractionDigits: digits });
}

export function formatGsd(meters: number | null | undefined): string {
  if (meters === null || meters === undefined) return "—";
  if (meters < 1) return `${fixed(meters * 100, 1)} см/пикс.`;
  return `${fixed(meters, 2)} м/пикс.`;
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return "—";
  if (ms < 1000) return `${fixed(ms, 1)} мс`;
  return `${fixed(ms / 1000, 2)} с`;
}

/** `44,77012° с. ш., 17,18012° в. д.`: hemisphere letters instead of signs, 5 digits ≈ 1 m. */
export function formatCoordinates(lat: number, lon: number): string {
  const part = (value: number, positive: string, negative: string) =>
    `${fixed(Math.abs(value), 5)}° ${value >= 0 ? positive : negative}`;
  return `${part(lat, "с. ш.", "ю. ш.")}, ${part(lon, "в. д.", "з. д.")}`;
}

/** Whole percent with a no-break space, as Russian typography wants: `75 %`. */
export function formatPercent(value: number, digits = 0): string {
  return `${fixed(value, digits)}\u00a0%`;
}

/** Russian plural of "тайл" for a count: 1 тайл, 3 тайла, 5 тайлов. */
export function pluralTiles(count: number): string {
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return "тайл";
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return "тайла";
  return "тайлов";
}
