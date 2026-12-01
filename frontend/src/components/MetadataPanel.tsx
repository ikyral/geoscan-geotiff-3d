import { memo } from "react";

import type { LayerDetail } from "../types/api";
import {
  KIND_LABEL,
  STATUS_LABEL,
  SUB_KIND_LABEL,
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

/** Size of the COG copy; a file that is already COG needs none. */
function cogCopyText(detail: LayerDetail): string {
  if (detail.cog_size_bytes !== null) return formatBytes(detail.cog_size_bytes);
  return detail.processing_flags.is_zero_copy ? "не нужна" : "—";
}

export const MetadataPanel = memo(function MetadataPanel({ detail }: MetadataPanelProps) {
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
    </>
  );
});
