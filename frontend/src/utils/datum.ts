/** The 7 TOWGS84 parameters in PROJ order, with the limits the server enforces. */
export const TOWGS84_FIELDS = [
  { key: "dX", title: "Сдвиг по X", unit: "м", limit: 2000 },
  { key: "dY", title: "Сдвиг по Y", unit: "м", limit: 2000 },
  { key: "dZ", title: "Сдвиг по Z", unit: "м", limit: 2000 },
  { key: "rX", title: "Поворот вокруг X", unit: "″", limit: 60 },
  { key: "rY", title: "Поворот вокруг Y", unit: "″", limit: 60 },
  { key: "rZ", title: "Поворот вокруг Z", unit: "″", limit: 60 },
  { key: "m", title: "Масштаб", unit: "ppm", limit: 100 },
] as const;

/** Why the typed parameters cannot be sent, or null when they are valid. */
export function towgs84Error(numbers: number[], raw: string[]): string | null {
  for (let i = 0; i < TOWGS84_FIELDS.length; i += 1) {
    const field = TOWGS84_FIELDS[i];
    const value = numbers[i];
    if (raw[i]?.trim() === "" || !Number.isFinite(value)) {
      return `${field.key}: введите число`;
    }
    if (Math.abs(value) > field.limit) {
      return `${field.key}: допустимо от −${field.limit} до ${field.limit} ${field.unit}`;
    }
  }
  return null;
}

/** All data bands of the layer are empty: the file holds only NoData pixels. */
export function hasNoValidPixels(stats: Array<{ valid_percent: number }>): boolean {
  return stats.length > 0 && stats.every((stat) => stat.valid_percent <= 0);
}
