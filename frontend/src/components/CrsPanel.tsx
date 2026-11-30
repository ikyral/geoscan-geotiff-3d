import { useState, type FormEvent } from "react";

import type { LayerDetail } from "../types/api";
import { formatNumber } from "../utils/format";
import { TOWGS84_FIELDS, towgs84Error } from "../utils/datum";
import styles from "./CrsPanel.module.css";
import ui from "./ui.module.css";

interface CrsPanelProps {
  detail: LayerDetail;
  /** Resolves to an error text for the form, or null when the server accepted the values. */
  onApply: (towgs84: number[] | null) => Promise<string | null>;
}

const SOURCE_TEXT = {
  file: "Параметры записаны в самом файле",
  default: "В файле параметров нет: подставлены стандартные",
  user: "Параметры заданы вручную",
  none: "Параметры неизвестны, сдвиг не применён",
} as const;

/** Georeferencing summary plus a TOWGS84 editor for files in a custom CRS. */
export function CrsPanel({ detail, onApply }: CrsPanelProps) {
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

      {custom && (
        // A new key per server answer resets the inputs to the values now in effect.
        <TowgsForm
          key={`${detail.id}|${(shift?.towgs84 ?? []).join(",")}|${shift?.source ?? ""}`}
          initial={shift?.towgs84 ?? null}
          canReset={shift?.source === "user"}
          onApply={onApply}
        />
      )}
    </section>
  );
}

function TowgsForm({
  initial,
  canReset,
  onApply,
}: {
  initial: number[] | null;
  canReset: boolean;
  onApply: CrsPanelProps["onApply"];
}) {
  const [values, setValues] = useState<string[]>(() =>
    TOWGS84_FIELDS.map((_, i) => String(initial?.[i] ?? 0)),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const numbers = values.map((v) => Number(v.replace(",", ".")));
  const invalid = towgs84Error(numbers, values);

  const run = async (towgs84: number[] | null) => {
    setBusy(true);
    setError(null);
    const message = await onApply(towgs84);
    setBusy(false);
    if (message) setError(message);
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (invalid) return;
    void run(numbers);
  };

  return (
    <form className={styles.form} onSubmit={submit} aria-label="Параметры TOWGS84">
      <p className={ui.hint}>
        7 параметров Гельмерта для перехода к WGS 84 (как в PROJ: сдвиги в метрах, повороты в
        угловых секундах, масштаб в ppm). После применения слой и его границы пересчитаются.
      </p>
      <div className={styles.grid}>
        {TOWGS84_FIELDS.map((field, i) => (
          <label key={field.key} className={styles.cell}>
            <span className={styles.cellLabel}>
              {field.key} <span className={styles.unit}>{field.unit}</span>
            </span>
            <input
              className={`${ui.input} tabular`}
              inputMode="decimal"
              value={values[i]}
              aria-label={`${field.title}, ${field.unit}`}
              onChange={(e) =>
                setValues((prev) => prev.map((v, j) => (j === i ? e.target.value : v)))
              }
            />
          </label>
        ))}
      </div>
      {(invalid || error) && <p className={ui.errorText}>{invalid ?? error}</p>}
      <div className={styles.actions}>
        <button
          type="submit"
          className={`${ui.btn} ${ui.btnPrimary}`}
          disabled={busy || Boolean(invalid)}
        >
          {busy ? "Применяю…" : "Применить"}
        </button>
        {canReset && (
          <button type="button" className={ui.btn} disabled={busy} onClick={() => void run(null)}>
            Вернуть по умолчанию
          </button>
        )}
      </div>
    </form>
  );
}
