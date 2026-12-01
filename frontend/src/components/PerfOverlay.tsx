import { useCallback, useEffect, useRef, useState } from "react";

import { apiClient, describeError } from "../api/client";
import type { LayerDetail, LayerSummary, RenderParams } from "../types/api";
import {
  CSV_BOM,
  runBenchmark,
  tileToBounds,
  toCsv,
  toMarkdown,
  type BenchmarkRow,
  type TileFetcher,
} from "../utils/benchmark";
import { renderMockTile } from "../utils/mockTiles";
import { BENCH_MARK } from "../utils/perf";
import { buildTileUrlTemplate } from "../utils/tileUrl";
import { BenchmarkTable } from "./BenchmarkTable";
import { PerfPanel } from "./PerfPanel";
import styles from "./PerfOverlay.module.css";
import ui from "./ui.module.css";

interface PerfOverlayProps {
  /** Layers drawn on the globe right now. */
  shown: LayerDetail[];
  /** The catalog: the benchmark measures every ready layer, loading missing details. */
  catalog: LayerSummary[];
  details: Record<string, LayerDetail>;
  renderParams: Record<string, RenderParams>;
  mockMode: boolean;
  apiBaseUrl: string;
  colormaps: Record<string, string[]>;
}

function download(name: string, text: string, type: string) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function PerfOverlay({
  shown,
  catalog,
  details,
  renderParams,
  mockMode,
  apiBaseUrl,
  colormaps,
}: PerfOverlayProps) {
  const [open, setOpen] = useState(false);
  const [bench, setBench] = useState<{
    rows: BenchmarkRow[];
    running: boolean;
    total: number;
  } | null>(null);
  const runRef = useRef(0);
  // Closing the page part mid-run must stop the run: it would keep requesting every layer.
  useEffect(
    () => () => {
      runRef.current += 1;
    },
    [],
  );

  const fetcher = useCallback<TileFetcher>(
    async (layer, z, x, y) => {
      const params = renderParams[layer.id] ?? layer.default_render_params;
      if (mockMode) {
        // No tiler in demo mode: time drawing the tile in the browser, nothing is downloaded.
        const [west, south, east, north] = tileToBounds(z, x, y);
        renderMockTile({ west, south, east, north }, { layer, params, colormaps });
        return 0;
      }
      const template = buildTileUrlTemplate(layer.id, params, apiBaseUrl);
      const url =
        template.replace("{z}", String(z)).replace("{x}", String(x)).replace("{y}", String(y)) +
        (template.includes("?") ? "&" : "?") +
        BENCH_MARK;
      const response = await fetch(url, { cache: "no-store" });
      if (!response.ok) throw new Error(`Сервер ответил ${response.status}`);
      return (await response.arrayBuffer()).byteLength;
    },
    [renderParams, mockMode, apiBaseUrl, colormaps],
  );

  const startBenchmark = async () => {
    const run = ++runRef.current;
    setOpen(false);
    const targets = catalog.filter((layer) => layer.status === "ready" && layer.bounds_wgs84);
    setBench({ rows: [], running: true, total: targets.length });
    const rows: BenchmarkRow[] = [];
    // One layer at a time, so each row shows up as soon as it is measured.
    for (const summary of targets) {
      let detail = details[summary.id];
      if (!detail) {
        try {
          detail = await apiClient.getLayerDetail(summary.id);
          if (run !== runRef.current) return;
        } catch (err) {
          if (run !== runRef.current) return;
          rows.push({
            id: summary.id,
            name: summary.name,
            kind: summary.raster_kind,
            tier: summary.complexity_tier,
            processingMs: summary.processing_time_ms,
            zeroCopy: false,
            firstTileMs: null,
            blockMs: null,
            tiles: 0,
            bytes: 0,
            fileBytes: summary.file_size_bytes,
            ok: false,
            error: describeError(err, "Не удалось получить сведения о слое"),
          });
          setBench({ rows: [...rows], running: true, total: targets.length });
          continue;
        }
      }
      const [row] = await runBenchmark([detail], fetcher);
      if (run !== runRef.current) return;
      if (!row) continue;
      rows.push(row);
      setBench({ rows: [...rows], running: true, total: targets.length });
    }
    if (run === runRef.current) setBench({ rows, running: false, total: targets.length });
  };

  return (
    <>
      <div className={styles.dock}>
        {open && (
          <div className={styles.card} id="perf-panel">
            <PerfPanel layers={shown} onBenchmark={() => void startBenchmark()} />
          </div>
        )}
        <button
          type="button"
          className={`${ui.btn} ${open ? ui.btnActive : ""}`}
          aria-expanded={open}
          aria-controls="perf-panel"
          onClick={() => setOpen((value) => !value)}
        >
          Скорость
        </button>
      </div>
      {bench && (
        <BenchmarkTable
          rows={bench.rows}
          running={bench.running}
          total={bench.total}
          onDownload={(format) =>
            format === "csv"
              ? download(
                  "geoscan-benchmark.csv",
                  CSV_BOM + toCsv(bench.rows),
                  "text/csv;charset=utf-8",
                )
              : download("geoscan-benchmark.md", toMarkdown(bench.rows), "text/markdown")
          }
          onClose={() => {
            runRef.current += 1;
            setBench(null);
          }}
        />
      )}
    </>
  );
}
