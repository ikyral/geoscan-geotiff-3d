import type { ComplexityTier, LayerStatus, RasterKind } from "../types/api";

export const TIER_LABEL: Record<ComplexityTier, string> = {
  simple: "Простой",
  medium: "Средний",
  complex: "Сложный",
};

export const KIND_LABEL: Record<RasterKind, string> = {
  rgb_ortho: "RGB Ортофото",
  dem_elevation: "ЦМР / Рельеф",
  single_band_continuous: "Непрерывный 1-кан.",
  categorical: "Категориальный",
  multispectral: "Мультиспектр",
};

export const STATUS_LABEL: Record<LayerStatus, string> = {
  queued: "В очереди",
  scanning: "Анализ",
  converting: "Конвертация COG",
  ready: "Готов",
  error: "Ошибка",
};

export const PENDING_STATUSES: ReadonlySet<LayerStatus> = new Set([
  "queued",
  "scanning",
  "converting",
]);

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined) return "—";
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} КБ`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} ГБ`;
}

export function formatNumber(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  if (Number.isInteger(value)) return value.toLocaleString("ru-RU");
  return value.toLocaleString("ru-RU", { maximumFractionDigits: digits });
}

export function formatGsd(meters: number | null | undefined): string {
  if (meters === null || meters === undefined) return "—";
  if (meters < 1) return `${(meters * 100).toFixed(1)} см/пикс`;
  return `${meters.toFixed(2)} м/пикс`;
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return "—";
  if (ms < 1000) return `${ms.toFixed(1)} мс`;
  return `${(ms / 1000).toFixed(2)} с`;
}
