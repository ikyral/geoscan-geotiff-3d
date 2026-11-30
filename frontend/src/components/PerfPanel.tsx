import { useEffect, useRef, useState } from "react";

import type { LayerDetail } from "../types/api";
import { formatBytes, formatDuration, formatNumber, formatPercent } from "../utils/format";
import { perfStore, type PerfStore } from "../utils/perf";
import styles from "./PerfPanel.module.css";
import ui from "./ui.module.css";

const REFRESH_MS = 500;

interface PerfPanelProps {
  /** Layers currently shown on the globe. */
  layers: LayerDetail[];
  onBenchmark: () => void;
  store?: PerfStore;
  now?: () => number;
}

function formatMs(ms: number | null): string {
  return ms === null ? "—" : `${formatNumber(Math.round(ms))} мс`;
}

/** Share of the file that actually travelled to the browser: tiles are a tiny fraction. */
function shareOfFile(bytes: number, fileBytes: number): string {
  if (fileBytes <= 0 || bytes <= 0) return "—";
  const percent = (bytes / fileBytes) * 100;
  return formatPercent(percent, percent < 10 ? 1 : 0);
}

/** Live numbers for the jury: FPS, per-layer processing, first tile, bytes vs file size. */
export function PerfPanel({
  layers,
  onBenchmark,
  store = perfStore,
  now = () => performance.now(),
}: PerfPanelProps) {
  const nowRef = useRef(now);
  nowRef.current = now;
  const [snapshot, setSnapshot] = useState(() => store.snapshot(now()));

  useEffect(() => {
    const timer = window.setInterval(
      () => setSnapshot(store.snapshot(nowRef.current())),
      REFRESH_MS,
    );
    return () => window.clearInterval(timer);
  }, [store]);

  return (
    <section className={styles.panel} aria-label="Скорость обработки и отрисовки">
      <div className={styles.fps}>
        <span className={styles.fpsValue}>{snapshot.fps}</span>
        <span className={styles.fpsLabel}>
          кадров в секунду
          <span className={ui.hint}>в покое 0: глобус рисует кадр только при изменениях</span>
        </span>
      </div>

      {layers.length === 0 ? (
        <p className={ui.hint}>Включите слой, чтобы увидеть, сколько он грузится.</p>
      ) : (
        <table className={styles.table}>
          <thead>
            <tr>
              <th scope="col">Слой</th>
              <th scope="col">Обработка</th>
              <th scope="col">Первый тайл</th>
              <th scope="col">Скачано из файла</th>
            </tr>
          </thead>
          <tbody>
            {layers.map((layer) => {
              const perf = snapshot.layers[layer.id];
              const bytes = perf?.bytes ?? 0;
              return (
                <tr key={layer.id}>
                  <th scope="row" className={styles.name} title={layer.relative_path}>
                    {layer.name}
                  </th>
                  <td className="tabular">
                    {formatDuration(layer.processing_time_ms)}
                    <span className={styles.sub}>
                      {layer.processing_flags.is_zero_copy ? "напрямую" : "копия COG"}
                    </span>
                  </td>
                  <td className="tabular">{formatMs(perf?.firstTileMs ?? null)}</td>
                  <td className="tabular">
                    {formatBytes(bytes)}
                    <span className={styles.sub}>
                      {shareOfFile(bytes, layer.file_size_bytes)} из{" "}
                      {formatBytes(layer.file_size_bytes)}, {formatNumber(perf?.tiles ?? 0)} тайл.
                    </span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}

      <button type="button" className={`${ui.btn} ${ui.btnPrimary}`} onClick={onBenchmark}>
        Бенчмарк всех слоёв
      </button>
    </section>
  );
}
