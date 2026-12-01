import { memo, useState } from "react";

import type { BandStats, LayerDetail, RenderParams } from "../types/api";
import { parseRescale } from "../utils/colormap";
import {
  KIND_LABEL,
  STATUS_LABEL,
  SUB_KIND_LABEL,
  TIER_LABEL,
  formatBytes,
  formatDuration,
  formatGsd,
  formatNumber,
  formatPercent,
} from "../utils/format";
import styles from "./MetadataPanel.module.css";
import ui from "./ui.module.css";

interface MetadataPanelProps {
  detail: LayerDetail;
  /** Current render parameters: used to show the stretched range on the histogram. */
  params?: RenderParams;
}

/** Range of `band` that is currently stretched onto the colors, if any. */
function stretchedRange(
  detail: LayerDetail,
  params: RenderParams | undefined,
  band: number,
): [number, number] | null {
  if (!params || params.expression) return null;
  const ranges = parseRescale(params.rescale);
  if (ranges.length === 0) return null;
  const bands = params.bidx && params.bidx.length > 0 ? params.bidx : detail.data_bands;
  const slot = bands.indexOf(band);
  if (slot < 0) return null;
  return ranges[slot] ?? ranges[0];
}

/** Size of the COG copy; a file that is already COG needs none. */
function cogCopyText(detail: LayerDetail): string {
  if (detail.cog_size_bytes !== null) return formatBytes(detail.cog_size_bytes);
  return detail.processing_flags.is_zero_copy ? "не нужна" : "—";
}

export const MetadataPanel = memo(function MetadataPanel({ detail, params }: MetadataPanelProps) {
  const shownBand = params?.bidx?.[0];
  const [bandIndex, setBandIndex] = useState<number | null>(
    detail.bands_stats.find((s) => s.band_index === shownBand)?.band_index ??
      detail.bands_stats[0]?.band_index ??
      null,
  );
  const stat =
    detail.bands_stats.find((s) => s.band_index === bandIndex) ?? detail.bands_stats[0] ?? null;
  const flags = detail.processing_flags;
  const subKind = detail.sub_kind ? SUB_KIND_LABEL[detail.sub_kind] : null;

  const features = [
    flags.is_zero_copy && "Файл уже в формате COG и читается напрямую",
    flags.is_bigtiff && "Формат BigTIFF (файл больше 4 ГБ)",
    flags.is_custom_crs && "Нестандартная система координат",
    flags.needs_reprojection && "Перепроецируется для показа на глобусе",
    flags.has_alpha && "Есть канал прозрачности",
  ].filter((item): item is string => Boolean(item));

  return (
    <>
      <section className={ui.section} aria-label="Сведения о файле">
        <h2 className={ui.sectionTitle}>Сведения о файле</h2>

        <dl className={styles.kv}>
          <dt>Тип данных</dt>
          <dd>
            {KIND_LABEL[detail.raster_kind]}
            {subKind ? `, ${subKind}` : ""}
          </dd>
          <dt>Состояние</dt>
          <dd>{STATUS_LABEL[detail.status]}</dd>
          <dt>Сложность обработки</dt>
          <dd>{TIER_LABEL[detail.complexity_tier]}</dd>
          <dt>Система координат</dt>
          <dd>{detail.crs_name}</dd>
          <dt>Код EPSG</dt>
          <dd className="tabular">{detail.crs_epsg ?? "нет, задана описанием WKT"}</dd>
          <dt>Размер растра</dt>
          <dd className="tabular">
            {formatNumber(detail.width)} × {formatNumber(detail.height)} пикс.
          </dd>
          <dt>Каналы</dt>
          <dd className="tabular">
            {detail.band_count}, тип {detail.dtype}
            {detail.alpha_band ? `, прозрачность в канале ${detail.alpha_band}` : ""}
          </dd>
          <dt>Пустое значение</dt>
          <dd className="tabular">{detail.nodata ?? "не задано"}</dd>
          <dt>Разрешение на местности</dt>
          <dd className="tabular">{formatGsd(detail.gsd_meters)}</dd>
          <dt>Уровни масштаба</dt>
          <dd className="tabular">
            {detail.min_zoom}–{detail.max_zoom}
          </dd>
          <dt>Размер файла</dt>
          <dd className="tabular">{formatBytes(detail.file_size_bytes)}</dd>
          <dt>Копия в COG</dt>
          <dd className="tabular">{cogCopyText(detail)}</dd>
          <dt>Время обработки</dt>
          <dd className="tabular">{formatDuration(detail.processing_time_ms)}</dd>
        </dl>

        {features.length > 0 && (
          <ul className={styles.features} aria-label="Особенности файла">
            {features.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        )}
      </section>

      {stat && (
        <section className={ui.section} aria-label="Распределение значений">
          <div className={ui.sectionHeader}>
            <h2 className={ui.sectionTitle}>Распределение значений</h2>
          </div>
          {detail.bands_stats.length > 1 && (
            <select
              className={ui.select}
              aria-label="Канал гистограммы"
              value={stat.band_index}
              onChange={(e) => setBandIndex(Number(e.target.value))}
            >
              {detail.bands_stats.map((s) => (
                <option key={s.band_index} value={s.band_index}>
                  Канал {s.band_index}
                  {s.description ? `: ${s.description}` : ""}
                </option>
              ))}
            </select>
          )}
          <Histogram stat={stat} stretched={stretchedRange(detail, params, stat.band_index)} />
          <p className={ui.hint}>
            Сколько пикселей имеет каждое значение. Пунктир отсекает 2 % самых тёмных и 2 % самых
            светлых пикселей, заливка показывает диапазон, который сейчас растянут на цвета.
          </p>
          <dl className={styles.statGrid}>
            <dt>Минимум</dt>
            <dd>{formatNumber(stat.min)}</dd>
            <dt>Максимум</dt>
            <dd>{formatNumber(stat.max)}</dd>
            <dt>Среднее</dt>
            <dd>{formatNumber(stat.mean)}</dd>
            <dt>Разброс (σ)</dt>
            <dd>{formatNumber(stat.std)}</dd>
            <dt>Граница 2 %</dt>
            <dd>{formatNumber(stat.p2)}</dd>
            <dt>Граница 98 %</dt>
            <dd>{formatNumber(stat.p98)}</dd>
            <dt>Есть данные</dt>
            <dd>{formatPercent(stat.valid_percent, 1)}</dd>
          </dl>
        </section>
      )}
    </>
  );
});

const WIDTH = 300;
const HEIGHT = 90;

function Histogram({ stat, stretched }: { stat: BandStats; stretched: [number, number] | null }) {
  const counts = stat.histogram_counts;
  const bins = stat.histogram_bins;
  if (counts.length === 0 || bins.length < 2) {
    return <p className={ui.hint}>Для этого канала гистограмма не рассчитана.</p>;
  }
  const lo = bins[0];
  const hi = bins[bins.length - 1];
  const span = hi - lo || 1;
  const peak = Math.max(...counts, 1);
  const x = (value: number) => Math.min(WIDTH, Math.max(0, ((value - lo) / span) * WIDTH));
  const markers: Array<[string, number]> = [
    ["2 %", stat.p2],
    ["98 %", stat.p98],
  ];

  return (
    <svg
      className={styles.histogram}
      viewBox={`0 0 ${WIDTH} ${HEIGHT + 14}`}
      role="img"
      aria-label={`Гистограмма канала ${stat.band_index}: граница 2 % = ${formatNumber(stat.p2)}, граница 98 % = ${formatNumber(stat.p98)}`}
    >
      {stretched && (
        <rect
          className={styles.stretch}
          x={x(stretched[0])}
          y={0}
          width={Math.max(1, x(stretched[1]) - x(stretched[0]))}
          height={HEIGHT}
        />
      )}
      {counts.map((count, i) => {
        const left = x(bins[i] ?? lo);
        const right = x(bins[i + 1] ?? hi);
        const h = (count / peak) * (HEIGHT - 14);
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
      <line className={styles.baseline} x1={0} x2={WIDTH} y1={HEIGHT} y2={HEIGHT} />
      {markers.map(([label, value], i) => {
        const mx = Math.min(WIDTH - 1, Math.max(1, x(value)));
        const anchor = mx < 36 ? "start" : mx > WIDTH - 36 ? "end" : i === 0 ? "start" : "end";
        const dx = anchor === "start" ? 4 : -4;
        return (
          <g key={label} className={styles.marker}>
            <line x1={mx} x2={mx} y1={0} y2={HEIGHT} />
            <text x={mx} y={9} textAnchor={anchor} dx={dx}>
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
