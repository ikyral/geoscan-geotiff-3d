import { useState } from "react";

import type { BandStats, LayerDetail } from "../types/api";
import {
  KIND_LABEL,
  STATUS_LABEL,
  TIER_LABEL,
  formatBytes,
  formatDuration,
  formatGsd,
  formatNumber,
} from "../utils/format";
import styles from "./MetadataPanel.module.css";
import ui from "./ui.module.css";

interface MetadataPanelProps {
  detail: LayerDetail;
}

export function MetadataPanel({ detail }: MetadataPanelProps) {
  const [bandIndex, setBandIndex] = useState<number | null>(
    detail.bands_stats[0]?.band_index ?? null,
  );
  const stat =
    detail.bands_stats.find((s) => s.band_index === bandIndex) ?? detail.bands_stats[0] ?? null;
  const flags = detail.processing_flags;

  const badges: Array<[string, boolean]> = [
    ["Zero-Copy", flags.is_zero_copy],
    ["BigTIFF", flags.is_bigtiff],
    ["Custom CRS", flags.is_custom_crs],
    ["Reprojected", flags.needs_reprojection],
    ["Alpha", flags.has_alpha],
  ];

  return (
    <section className={ui.section} aria-label="Метаданные слоя">
      <h2 className={ui.sectionTitle}>Метаданные</h2>

      <div className={styles.badges}>
        <span className={`${ui.badge} ${ui.badgeOn}`}>
          {TIER_LABEL[detail.complexity_tier]} · {KIND_LABEL[detail.raster_kind]}
          {detail.sub_kind ? ` (${detail.sub_kind})` : ""}
        </span>
        {badges.map(([label, on]) => (
          <span
            key={label}
            className={`${ui.badge} ${on ? ui.badgeOn : styles.badgeOff}`}
            title={on ? "Да" : "Нет"}
          >
            {label}
          </span>
        ))}
      </div>

      <dl className={styles.kv}>
        <dt>Статус</dt>
        <dd>{STATUS_LABEL[detail.status]}</dd>
        <dt>CRS</dt>
        <dd>{detail.crs_name}</dd>
        <dt>EPSG</dt>
        <dd className="tabular">{detail.crs_epsg ?? "нет (WKT)"}</dd>
        <dt>Размер</dt>
        <dd className="tabular">
          {formatNumber(detail.width)} × {formatNumber(detail.height)} px
        </dd>
        <dt>Каналы</dt>
        <dd className="tabular">
          {detail.band_count} × {detail.dtype}
          {detail.alpha_band ? ` (alpha: b${detail.alpha_band})` : ""}
        </dd>
        <dt>NoData</dt>
        <dd className="tabular">{detail.nodata ?? "—"}</dd>
        <dt>GSD</dt>
        <dd className="tabular">{formatGsd(detail.gsd_meters)}</dd>
        <dt>Зум</dt>
        <dd className="tabular">
          {detail.min_zoom}–{detail.max_zoom}
        </dd>
        <dt>Файл</dt>
        <dd className="tabular">{formatBytes(detail.file_size_bytes)}</dd>
        <dt>COG</dt>
        <dd className="tabular">
          {detail.cog_size_bytes !== null
            ? formatBytes(detail.cog_size_bytes)
            : flags.is_zero_copy
              ? "исходный файл (Zero-Copy)"
              : "—"}
        </dd>
        <dt>Обработка</dt>
        <dd className="tabular">{formatDuration(detail.processing_time_ms)}</dd>
      </dl>

      {stat && (
        <div className={ui.card}>
          <div className={ui.sectionHeader}>
            <p className={ui.subTitle}>Гистограмма</p>
            {detail.bands_stats.length > 1 && (
              <select
                className={`${ui.select} ${styles.bandSelect}`}
                aria-label="Канал гистограммы"
                value={stat.band_index}
                onChange={(e) => setBandIndex(Number(e.target.value))}
              >
                {detail.bands_stats.map((s) => (
                  <option key={s.band_index} value={s.band_index}>
                    b{s.band_index}
                    {s.description ? ` · ${s.description}` : ""}
                  </option>
                ))}
              </select>
            )}
          </div>
          <Histogram stat={stat} />
          <dl className={styles.statGrid}>
            <dt>min</dt>
            <dd>{formatNumber(stat.min)}</dd>
            <dt>max</dt>
            <dd>{formatNumber(stat.max)}</dd>
            <dt>mean</dt>
            <dd>{formatNumber(stat.mean)}</dd>
            <dt>std</dt>
            <dd>{formatNumber(stat.std)}</dd>
            <dt>p2</dt>
            <dd>{formatNumber(stat.p2)}</dd>
            <dt>p98</dt>
            <dd>{formatNumber(stat.p98)}</dd>
            <dt>valid</dt>
            <dd>{formatNumber(stat.valid_percent, 1)}%</dd>
          </dl>
        </div>
      )}
    </section>
  );
}

const WIDTH = 280;
const HEIGHT = 90;

function Histogram({ stat }: { stat: BandStats }) {
  const counts = stat.histogram_counts;
  const bins = stat.histogram_bins;
  if (counts.length === 0 || bins.length < 2) {
    return <p className={ui.hint}>Нет данных гистограммы.</p>;
  }
  const lo = bins[0];
  const hi = bins[bins.length - 1];
  const span = hi - lo || 1;
  const peak = Math.max(...counts, 1);
  const x = (value: number) => ((value - lo) / span) * WIDTH;
  const markers: Array<[string, number]> = [
    ["p2", stat.p2],
    ["p98", stat.p98],
  ];

  return (
    <svg
      className={styles.histogram}
      viewBox={`0 0 ${WIDTH} ${HEIGHT + 14}`}
      role="img"
      aria-label={`Гистограмма канала b${stat.band_index}, p2 = ${stat.p2}, p98 = ${stat.p98}`}
    >
      {counts.map((count, i) => {
        const left = x(bins[i] ?? lo);
        const right = x(bins[i + 1] ?? hi);
        const h = (count / peak) * (HEIGHT - 12);
        return (
          <rect
            key={i}
            className={styles.bar}
            x={left + 0.5}
            y={HEIGHT - h}
            width={Math.max(1, right - left - 1)}
            height={h}
          />
        );
      })}
      {markers.map(([label, value]) => {
        const mx = Math.min(WIDTH - 1, Math.max(1, x(value)));
        return (
          <g key={label} className={styles.marker}>
            <line x1={mx} x2={mx} y1={0} y2={HEIGHT} />
            <text
              x={mx}
              y={9}
              textAnchor={label === "p2" ? "start" : "end"}
              dx={label === "p2" ? 3 : -3}
            >
              {label}
            </text>
          </g>
        );
      })}
      <text className={styles.axis} x={0} y={HEIGHT + 12}>
        {formatNumber(lo)}
      </text>
      <text className={styles.axis} x={WIDTH} y={HEIGHT + 12} textAnchor="end">
        {formatNumber(hi)}
      </text>
    </svg>
  );
}
