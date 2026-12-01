import type { ComplexityTier, LayerDetail, RasterKind } from "../types/api";
import { KIND_LABEL, SUB_KIND_LABEL, TIER_LABEL, formatNumber } from "../utils/format";
import styles from "./ClassificationTree.module.css";
import ui from "./ui.module.css";

/** Steps that describe the file but do not branch the decision. */
const INFO_STEPS = new Set(["alpha_mask", "nir_rededge"]);

/** The taxonomy from simple to complex, in the order the classifier settles it. */
const SCALE: Array<{ tier: ComplexityTier; kinds: RasterKind[] }> = [
  { tier: "simple", kinds: ["rgb_ortho"] },
  { tier: "medium", kinds: ["dem_elevation", "single_band_continuous"] },
  { tier: "complex", kinds: ["multispectral", "categorical"] },
];

function crsText(detail: LayerDetail): string {
  if (detail.processing_flags.is_custom_crs) return `${detail.crs_name}, Custom CRS`;
  if (detail.crs_epsg !== null) return `EPSG:${detail.crs_epsg}`;
  return detail.crs_name;
}

function facts(detail: LayerDetail): Array<[string, string]> {
  const flags = detail.processing_flags;
  return [
    ["Тип пикселя", detail.dtype],
    ["Каналы данных", `${detail.data_bands.length} из ${detail.band_count}`],
    ["Прозрачность", detail.alpha_band ? `канал ${detail.alpha_band}` : "нет"],
    ["Пустое значение", detail.nodata === null ? "не задано" : String(detail.nodata)],
    ["Палитра в файле", flags.has_colormap ? "есть" : "нет"],
    ["Система координат", crsText(detail)],
    ["Размер", `${formatNumber(detail.width)} × ${formatNumber(detail.height)} пикс.`],
    [
      "Пирамида и тайлы",
      flags.is_zero_copy ? "есть, читается напрямую" : "нет, сделана копия в COG",
    ],
  ];
}

/** Why the layer got its kind: file facts, the classifier's path and the taxonomy scale. */
export function ClassificationTree({ detail }: { detail: LayerDetail }) {
  const trace = detail.classification_trace ?? [];
  const decisions = trace.filter((step) => !INFO_STEPS.has(step.id));
  const extras = trace.filter((step) => INFO_STEPS.has(step.id));
  const subKind = detail.sub_kind ? SUB_KIND_LABEL[detail.sub_kind] : null;

  return (
    <section className={ui.section} aria-label="Почему такой тип">
      <div className={ui.sectionHeader}>
        <h2 className={ui.sectionTitle}>Почему такой тип</h2>
      </div>

      <ul className={styles.facts} aria-label="Признаки файла">
        {facts(detail).map(([label, value]) => (
          <li key={label}>
            <span className={styles.factLabel}>{label}</span>
            <span className={styles.factValue}>{value}</span>
          </li>
        ))}
      </ul>

      {decisions.length > 0 && (
        <div className={styles.path}>
          <ol className={styles.steps} aria-label="Путь классификатора">
            {decisions.map((step) => (
              <li
                key={step.id}
                data-step={step.id}
                className={`${styles.station} ${step.passed ? styles.stepYes : styles.stepNo}`}
              >
                <span className={styles.question}>
                  {step.question}{" "}
                  <strong className={styles.answer}>{step.passed ? "да" : "нет"}</strong>
                </span>
                <span className={styles.evidence}>{step.evidence}</span>
              </li>
            ))}
          </ol>
          <p className={`${styles.station} ${styles.verdict}`}>
            {KIND_LABEL[detail.raster_kind]}
            {subKind ? `, ${subKind}` : ""}
            <span className={styles.verdictTier}>{TIER_LABEL[detail.complexity_tier]}</span>
          </p>
        </div>
      )}

      {extras.length > 0 && (
        <ul className={styles.extras} aria-label="Дополнительные проверки">
          {extras.map((step) => (
            <li key={step.id}>
              <span className={styles.question}>{step.question}</span>{" "}
              <span className={styles.evidence}>{step.evidence}</span>
            </li>
          ))}
        </ul>
      )}

      <ol className={styles.scale} aria-label="Типы от простого к сложному">
        {SCALE.flatMap(({ tier, kinds }) =>
          kinds.map((kind, i) => {
            const current = kind === detail.raster_kind;
            return (
              <li
                key={kind}
                aria-current={current ? "true" : undefined}
                className={`${styles.kind} ${current ? styles.kindCurrent : ""}`}
                data-tier={tier}
              >
                {i === 0 && <span className={styles.tierName}>{TIER_LABEL[tier]}</span>}
                <span>{KIND_LABEL[kind]}</span>
              </li>
            );
          }),
        )}
      </ol>
    </section>
  );
}
