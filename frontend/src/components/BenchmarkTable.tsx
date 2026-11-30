import type { BenchmarkRow } from "../utils/benchmark";
import { KIND_LABEL, formatBytes, formatNumber, formatPercent } from "../utils/format";
import styles from "./BenchmarkTable.module.css";
import ui from "./ui.module.css";

interface BenchmarkTableProps {
  rows: BenchmarkRow[];
  running: boolean;
  /** How many layers the run will measure. */
  total: number;
  onDownload: (format: "csv" | "md") => void;
  onClose: () => void;
}

const ms = (value: number | null) =>
  value === null ? "—" : `${formatNumber(Math.round(value))} мс`;

function share(row: BenchmarkRow): string {
  if (row.fileBytes <= 0) return "—";
  const percent = (row.bytes / row.fileBytes) * 100;
  return formatPercent(percent, percent < 1 ? 2 : 1);
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

/** Results of «Бенчмарк всех слоёв»: one row per file, exportable for the report. */
export function BenchmarkTable({ rows, running, total, onDownload, onClose }: BenchmarkTableProps) {
  const done = rows.filter((row) => row.ok);
  const firstMedian = median(done.flatMap((r) => (r.firstTileMs === null ? [] : [r.firstTileMs])));
  const bytes = done.reduce((sum, r) => sum + r.bytes, 0);
  const fileBytes = done.reduce((sum, r) => sum + r.fileBytes, 0);

  return (
    <section className={styles.sheet} role="dialog" aria-label="Бенчмарк всех слоёв">
      <header className={styles.header}>
        <h2 className={ui.sectionTitle}>Бенчмарк всех слоёв</h2>
        <p className={ui.hint} aria-live="polite">
          {running
            ? `Идёт замер: ${rows.length} из ${total}`
            : `Готово: ${done.length} из ${rows.length}. Медиана первого тайла ${ms(firstMedian)}, ` +
              `скачано ${formatBytes(bytes)} из ${formatBytes(fileBytes)} исходных файлов. ` +
              "Повторный замер быстрее: тайлы уже в кэше сервера."}
        </p>
      </header>

      <div className={styles.scroll}>
        <table className={styles.table}>
          <thead>
            <tr>
              <th scope="col">Файл</th>
              <th scope="col" className={styles.kindCol}>
                Тип
              </th>
              <th scope="col">Обработка</th>
              <th scope="col">Первый тайл</th>
              <th scope="col">Скачано</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id} className={row.ok ? undefined : styles.failed}>
                <th scope="row" title={row.name}>
                  {row.name}
                  {!row.ok && <span className={styles.error}>{row.error}</span>}
                </th>
                <td className={styles.kindCol}>{KIND_LABEL[row.kind]}</td>
                <td className="tabular">
                  {ms(row.processingMs)}
                  <span className={styles.sub}>{row.zeroCopy ? "напрямую" : "копия COG"}</span>
                </td>
                <td className="tabular">
                  {ms(row.firstTileMs)}
                  <span className={styles.sub}>9 тайлов: {ms(row.blockMs)}</span>
                </td>
                <td className="tabular">
                  {formatBytes(row.bytes)}
                  <span className={styles.sub}>{share(row)} файла</span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <footer className={styles.actions}>
        <button
          type="button"
          className={`${ui.btn} ${ui.btnPrimary}`}
          disabled={running || rows.length === 0}
          onClick={() => onDownload("csv")}
        >
          Скачать CSV
        </button>
        <button
          type="button"
          className={ui.btn}
          disabled={running || rows.length === 0}
          onClick={() => onDownload("md")}
        >
          Скачать Markdown
        </button>
        <button type="button" className={ui.btn} onClick={onClose}>
          Закрыть
        </button>
      </footer>
    </section>
  );
}
