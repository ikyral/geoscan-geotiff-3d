import { useMemo, useState } from "react";

import type { ComplexityTier, LayerSummary } from "../types/api";
import {
  KIND_LABEL,
  PENDING_STATUSES,
  STATUS_LABEL,
  TIER_LABEL,
  formatBytes,
} from "../utils/format";
import styles from "./LayerCatalog.module.css";
import { DEFAULT_VIEW_STATE, type LayerViewState, type MoveDirection } from "./layerView";
import ui from "./ui.module.css";

interface LayerCatalogProps {
  /** Layers in stacking order: index 0 is drawn on top of the globe. */
  layers: LayerSummary[];
  viewState: Record<string, LayerViewState>;
  selectedId: string | null;
  rescanning?: boolean;
  onSelect: (id: string) => void;
  onToggleVisible: (id: string, visible: boolean) => void;
  onOpacityChange: (id: string, opacity: number) => void;
  onMove: (id: string, direction: MoveDirection) => void;
  onFlyTo: (id: string) => void;
  onDelete: (id: string) => void;
  onRescan: () => void;
}

type TierFilter = ComplexityTier | "all";

const TIER_FILTERS: TierFilter[] = ["all", "simple", "medium", "complex"];

const TIER_CLASS: Record<ComplexityTier, string> = {
  simple: styles.tierSimple,
  medium: styles.tierMedium,
  complex: styles.tierComplex,
};

export function LayerCatalog({
  layers,
  viewState,
  selectedId,
  rescanning = false,
  onSelect,
  onToggleVisible,
  onOpacityChange,
  onMove,
  onFlyTo,
  onDelete,
  onRescan,
}: LayerCatalogProps) {
  const [query, setQuery] = useState("");
  const [tier, setTier] = useState<TierFilter>("all");

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return layers.filter(
      (layer) =>
        (tier === "all" || layer.complexity_tier === tier) &&
        (!needle ||
          layer.name.toLowerCase().includes(needle) ||
          layer.relative_path.toLowerCase().includes(needle)),
    );
  }, [layers, query, tier]);

  const deleteButton = (layer: LayerSummary) => (
    <button
      type="button"
      className={`${ui.btn} ${ui.btnDanger}`}
      aria-label={`Удалить слой ${layer.name}`}
      onClick={() => {
        if (window.confirm(`Удалить слой «${layer.name}»?`)) onDelete(layer.id);
      }}
    >
      Удалить
    </button>
  );

  return (
    <section className={ui.section} aria-label="Список слоёв">
      <div className={ui.sectionHeader}>
        <h2 className={ui.sectionTitle}>
          Каталог GeoTIFF <span className={ui.badge}>{layers.length}</span>
        </h2>
        <button type="button" className={ui.btn} onClick={onRescan} disabled={rescanning}>
          {rescanning ? "Сканирование…" : "Обновить папку"}
        </button>
      </div>

      <input
        type="search"
        className={ui.input}
        placeholder="Поиск по имени или пути"
        aria-label="Поиск слоёв"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />

      <div className={ui.segmented} role="group" aria-label="Фильтр по уровню сложности">
        {TIER_FILTERS.map((item) => (
          <button
            key={item}
            type="button"
            className={`${ui.segment} ${tier === item ? ui.segmentActive : ""}`}
            aria-pressed={tier === item}
            onClick={() => setTier(item)}
          >
            {item === "all" ? "Все" : TIER_LABEL[item]}
          </button>
        ))}
      </div>

      {filtered.length === 0 && (
        <p className={ui.hint}>
          {layers.length === 0 ? "Слоёв пока нет — загрузите GeoTIFF." : "Ничего не найдено."}
        </p>
      )}

      <ul className={styles.list}>
        {filtered.map((layer) => {
          const state = viewState[layer.id] ?? DEFAULT_VIEW_STATE;
          const position = layers.indexOf(layer);
          const pending = PENDING_STATUSES.has(layer.status);
          const ready = layer.status === "ready";
          const selected = layer.id === selectedId;
          return (
            <li
              key={layer.id}
              className={`${styles.card} ${selected ? styles.cardSelected : ""}`}
              data-testid={`layer-card-${layer.id}`}
            >
              <div className={styles.row}>
                <input
                  type="checkbox"
                  checked={state.visible}
                  disabled={!ready}
                  aria-label={`Показать слой ${layer.name}`}
                  onChange={(e) => onToggleVisible(layer.id, e.target.checked)}
                />
                <button
                  type="button"
                  className={styles.nameButton}
                  title={layer.relative_path}
                  aria-current={selected ? "true" : undefined}
                  onClick={() => onSelect(layer.id)}
                >
                  {layer.name}
                </button>
              </div>

              <div className={styles.meta}>
                <span className={`${styles.tier} ${TIER_CLASS[layer.complexity_tier]}`}>
                  {TIER_LABEL[layer.complexity_tier]}
                </span>
                <span>{KIND_LABEL[layer.raster_kind]}</span>
                <span className="tabular">{formatBytes(layer.file_size_bytes)}</span>
                {layer.source === "uploaded" && <span className={ui.badge}>загружен</span>}
              </div>

              {pending && (
                <div className={styles.pending} aria-live="polite">
                  <div className={styles.pendingHeader}>
                    <span>{layer.status_message ?? STATUS_LABEL[layer.status]}</span>
                    <span className="tabular">{Math.round(layer.progress)}%</span>
                  </div>
                  <progress
                    className={styles.progress}
                    max={100}
                    value={layer.progress}
                    aria-label={`Подготовка COG: ${STATUS_LABEL[layer.status]}`}
                  />
                </div>
              )}

              {layer.status === "error" && (
                <p className={ui.errorText}>{layer.status_message ?? "Ошибка обработки"}</p>
              )}

              {ready && (
                <div className={styles.controls}>
                  <label className={styles.opacity}>
                    <span className={ui.hint}>Прозрачность</span>
                    <input
                      type="range"
                      className={ui.range}
                      min={0}
                      max={1}
                      step={0.05}
                      value={state.opacity}
                      aria-label={`Непрозрачность слоя ${layer.name}`}
                      onChange={(e) => onOpacityChange(layer.id, Number(e.target.value))}
                    />
                    <span className={`${styles.opacityValue} tabular`}>
                      {Math.round(state.opacity * 100)}%
                    </span>
                  </label>
                  <div className={styles.actions}>
                    <button
                      type="button"
                      className={ui.iconBtn}
                      title="Выше"
                      aria-label={`Поднять слой ${layer.name}`}
                      disabled={position <= 0}
                      onClick={() => onMove(layer.id, "up")}
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      className={ui.iconBtn}
                      title="Ниже"
                      aria-label={`Опустить слой ${layer.name}`}
                      disabled={position >= layers.length - 1}
                      onClick={() => onMove(layer.id, "down")}
                    >
                      ↓
                    </button>
                    <button
                      type="button"
                      className={`${ui.btn} ${ui.btnPrimary}`}
                      disabled={!layer.bounds_wgs84}
                      onClick={() => onFlyTo(layer.id)}
                    >
                      Перелёт
                    </button>
                    {layer.source === "uploaded" && deleteButton(layer)}
                  </div>
                </div>
              )}

              {layer.status === "error" && layer.source === "uploaded" && deleteButton(layer)}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
