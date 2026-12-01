import type { LayerDetail } from "../types/api";
import { formatNumber } from "../utils/format";
import styles from "./CrsPanel.module.css";
import ui from "./ui.module.css";

interface CrsPanelProps {
  detail: LayerDetail;
}

const SOURCE_TEXT = {
  file: "Параметры записаны в самом файле",
  default: "В файле параметров нет: подставлены стандартные",
  // Layers saved before the manual editor was removed may still carry this source.
  user: "Параметры заданы вручную",
  none: "Параметры неизвестны, сдвиг не применён",
} as const;

/** Georeferencing summary: the CRS and the datum shift chosen for it. */
export function CrsPanel({ detail }: CrsPanelProps) {
  const shift = detail.datum_shift ?? null;
  const custom = detail.processing_flags.is_custom_crs;
  if (!custom && !shift) return null;

  return (
    <section className={ui.section} aria-label="Привязка и сдвиг датума">
      <div className={ui.sectionHeader}>
        <h2 className={ui.sectionTitle}>Привязка и датум</h2>
        {custom ? (
          <span className={styles.customBadge} title="Система координат без кода EPSG">
            Custom CRS
          </span>
        ) : (
          detail.crs_epsg !== null && (
            <span className={`${ui.badge} tabular`}>EPSG:{detail.crs_epsg}</span>
          )
        )}
      </div>

      <p className={styles.crsName}>{detail.crs_name}</p>

      {shift && (
        <dl className={styles.kv}>
          <dt>Сдвиг датума</dt>
          <dd>{shift.label}</dd>
          <dt>Откуда</dt>
          <dd>{SOURCE_TEXT[shift.source]}</dd>
          {shift.shift_meters !== null && (
            <>
              <dt>Без сдвига слой съехал бы на</dt>
              <dd className="tabular">{formatNumber(shift.shift_meters, 0)} м</dd>
            </>
          )}
          {shift.towgs84 && (
            <>
              <dt>TOWGS84</dt>
              <dd className={`${ui.mono} tabular`}>{shift.towgs84.join(", ")}</dd>
            </>
          )}
        </dl>
      )}

      {shift?.warning && (
        <p className={styles.warning} role="note">
          {shift.warning}
        </p>
      )}
    </section>
  );
}
