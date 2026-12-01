import type { ComplexityTier, LayerDetail, RasterKind } from "../types/api";
import { KIND_LABEL, TIER_LABEL } from "./format";

export interface BenchmarkRow {
  id: string;
  name: string;
  kind: RasterKind;
  tier: ComplexityTier;
  processingMs: number | null;
  zeroCopy: boolean;
  /** Request of the center tile until its last byte. */
  firstTileMs: number | null;
  /** Center tile plus its 8 neighbours (fetched in parallel), from the first request. */
  blockMs: number | null;
  tiles: number;
  bytes: number;
  fileBytes: number;
  ok: boolean;
  error?: string;
}

/** Answers with the size of the tile body in bytes. */
export type TileFetcher = (layer: LayerDetail, z: number, x: number, y: number) => Promise<number>;

const MAX_ZOOM = 22;
/** The raster spans at least this many tiles on its longer side: what a viewer opens with. */
const SPAN_TILES = 2.5;

function lonLatToTile(lon: number, lat: number, z: number): [number, number] {
  const n = 2 ** z;
  const rad = (lat * Math.PI) / 180;
  const x = ((lon + 180) / 360) * n;
  const y = ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n;
  return [x, y];
}

/** WGS84 bounds of an XYZ tile: [west, south, east, north]. */
export function tileToBounds(z: number, x: number, y: number): [number, number, number, number] {
  const n = 2 ** z;
  const lon = (tx: number) => (tx / n) * 360 - 180;
  const lat = (ty: number) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * ty) / n))) * 180) / Math.PI;
  return [lon(x), lat(y + 1), lon(x + 1), lat(y)];
}

export function fitTile([west, south, east, north]: [number, number, number, number]): {
  z: number;
  x: number;
  y: number;
} {
  let z = 0;
  for (; z < MAX_ZOOM; z += 1) {
    const [x0, y0] = lonLatToTile(west, north, z);
    const [x1, y1] = lonLatToTile(east, south, z);
    if (Math.max(x1 - x0, y1 - y0) >= SPAN_TILES) break;
  }
  const [cx, cy] = lonLatToTile((west + east) / 2, (south + north) / 2, z);
  return { z, x: Math.floor(cx), y: Math.floor(cy) };
}

/** Fetch the center tile and its 3x3 block for each ready layer, one layer at a time. */
export async function runBenchmark(
  layers: LayerDetail[],
  fetchTile: TileFetcher,
  now: () => number = () => performance.now(),
): Promise<BenchmarkRow[]> {
  const rows: BenchmarkRow[] = [];
  for (const layer of layers) {
    if (layer.status !== "ready" || !layer.bounds_wgs84) continue;
    const row: BenchmarkRow = {
      id: layer.id,
      name: layer.name,
      kind: layer.raster_kind,
      tier: layer.complexity_tier,
      processingMs: layer.processing_time_ms,
      zeroCopy: layer.processing_flags.is_zero_copy,
      firstTileMs: null,
      blockMs: null,
      tiles: 0,
      bytes: 0,
      fileBytes: layer.file_size_bytes,
      ok: false,
    };
    try {
      const { z, x, y } = fitTile(layer.bounds_wgs84);
      const started = now();
      row.bytes += await fetchTile(layer, z, x, y);
      row.firstTileMs = now() - started;
      const neighbours: Array<[number, number]> = [];
      const last = 2 ** z - 1;
      for (let dx = -1; dx <= 1; dx += 1) {
        for (let dy = -1; dy <= 1; dy += 1) {
          const nx = x + dx;
          const ny = y + dy;
          // Off the tile grid near a pole or the map edge: the tiler would answer 404.
          if ((dx !== 0 || dy !== 0) && nx >= 0 && ny >= 0 && nx <= last && ny <= last) {
            neighbours.push([nx, ny]);
          }
        }
      }
      const sizes = await Promise.all(neighbours.map(([nx, ny]) => fetchTile(layer, z, nx, ny)));
      row.blockMs = now() - started;
      row.bytes += sizes.reduce((sum, size) => sum + size, 0);
      row.tiles = 1 + sizes.length;
      row.ok = true;
    } catch (err) {
      row.error = err instanceof Error ? err.message : String(err);
    }
    rows.push(row);
  }
  return rows;
}

function sharePercent(row: BenchmarkRow): number | null {
  return row.fileBytes > 0 ? (row.bytes / row.fileBytes) * 100 : null;
}

function round(value: number | null, digits: number): string {
  if (value === null) return "";
  return String(Number(value.toFixed(digits)));
}

function csvCell(value: string): string {
  // A file name starting with = + - @ would open as a formula in Excel.
  const safe = /^[=+\-@]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** Byte order mark: without it Excel reads UTF-8 as ANSI and garbles Cyrillic names. */
export const CSV_BOM = "\uFEFF";

export function toCsv(rows: BenchmarkRow[]): string {
  const header = [
    "file",
    "raster_kind",
    "complexity",
    "processing_ms",
    "zero_copy",
    "first_tile_ms",
    "block_9_tiles_ms",
    "tiles",
    "bytes",
    "file_bytes",
    "share_percent",
    "ok",
  ];
  const lines = rows.map((row) =>
    [
      csvCell(row.name),
      row.kind,
      row.tier,
      round(row.processingMs, 1),
      String(row.zeroCopy),
      round(row.firstTileMs, 1),
      round(row.blockMs, 1),
      String(row.tiles),
      String(row.bytes),
      String(row.fileBytes),
      round(sharePercent(row), 3),
      String(row.ok),
    ].join(","),
  );
  return [header.join(","), ...lines].join("\n") + "\n";
}

const ms = (value: number | null) => (value === null ? "—" : `${Math.round(value)} мс`);
const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(2)} МБ`;

export function toMarkdown(rows: BenchmarkRow[]): string {
  const header = [
    "Файл",
    "Тип",
    "Сложность",
    "Обработка",
    "Первый тайл",
    "9 тайлов",
    "Скачано",
    "Доля файла",
    "Итог",
  ];
  const lines = rows.map((row) => {
    const share = sharePercent(row);
    return [
      row.name,
      KIND_LABEL[row.kind],
      TIER_LABEL[row.tier],
      `${ms(row.processingMs)}${row.zeroCopy ? " (напрямую)" : " (COG)"}`,
      ms(row.firstTileMs),
      ms(row.blockMs),
      mb(row.bytes),
      share === null ? "—" : `${share.toFixed(2)} %`,
      row.ok ? "✅" : `❌ ${row.error ?? ""}`.trim(),
    ];
  });
  const fmt = (cells: string[]) => `| ${cells.map((c) => c.replace(/\|/g, "\\|")).join(" | ")} |`;
  return [fmt(header), `|${" --- |".repeat(header.length)}`, ...lines.map(fmt)].join("\n") + "\n";
}
