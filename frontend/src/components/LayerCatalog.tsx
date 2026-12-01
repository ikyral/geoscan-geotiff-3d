import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import type { ComplexityTier, LayerSummary } from "../types/api";
import {
  KIND_LABEL,
  PENDING_STATUSES,
  STATUS_LABEL,
  TIER_LABEL,
  formatBytes,
  formatPercent,
} from "../utils/format";
import styles from "./LayerCatalog.module.css";
import { DEFAULT_VIEW_STATE, type LayerViewState, type MoveDirection } from "./layerView";
import ui from "./ui.module.css";

interface LayerCatalogProps {
  /** Layers in stacking order: index 0 is drawn on top of the globe. */
  layers: LayerSummary[];
  viewState: Record<string, LayerViewState>;
  selectedId: string | null;
  terrainLayerId?: string | null;
  rescanning?: boolean;
  /** The first list has not arrived yet. */
  loading?: boolean;
  /** The server is unreachable: an empty list says nothing about the folder. */
  offline?: boolean;
  /** Layers with a delete request in flight. */
  deletingIds?: readonly string[];
  /** Upload control rendered under the header. */
  upload?: ReactNode;
  onSelect: (id: string) => void;
  onToggleVisible: (id: string, visible: boolean) => void;
  onOpacityChange: (id: string, opacity: number) => void;
  onMove: (id: string, direction: MoveDirection) => void;
  onFlyTo: (id: string) => void;
  onDelete: (id: string) => void;
  onRescan: () => void;
  onRetry?: () => void;
}

type TierFilter = ComplexityTier | "all";

const TIER_FILTERS: Array<[TierFilter, string]> = [
  ["all", "Все"],
  ["simple", "Простые"],
  ["medium", "Средние"],
  ["complex", "Сложные"],
];

const TIER_LEVEL: Record<ComplexityTier, number> = { simple: 1, medium: 2, complex: 3 };

/** Three-step gauge: how much processing the file needs before it can be shown. */
function TierGauge({ tier }: { tier: ComplexityTier }) {
  const level = TIER_LEVEL[tier];
  return (
    <span className={styles.tier} title={`Сложность обработки: ${TIER_LABEL[tier].toLowerCase()}`}>
      <span className={styles.gauge} aria-hidden="true">
        {[1, 2, 3].map((step) => (
          <span key={step} className={step <= level ? styles.gaugeOn : undefined} />
        ))}
      </span>
      {TIER_LABEL[tier]}
    </span>
  );
}

export const LayerCatalog = memo(function LayerCatalog({
  layers,
  viewState,
  selectedId,
  terrainLayerId = null,
  rescanning = false,
  loading = false,
  offline = false,
  deletingIds = [],
  upload,
  onSelect,
  onToggleVisible,
  onOpacityChange,
  onMove,
  onFlyTo,
  onDelete,
  onRescan,
  onRetry,
}: LayerCatalogProps) {
  const [query, setQuery] = useState("");
  const [tier, setTier] = useState<TierFilter>("all");
  const searchRef = useRef<HTMLInputElement | null>(null);
  const nameButtonsRef = useRef<Map<string, HTMLButtonElement>>(new Map());
  /** Where keyboard focus goes once a deleted card is gone: its neighbour, or the search field. */
  const focusAfterDeleteRef = useRef<{ deleted: string; next: string | null } | null>(null);
  const filterActive = query.trim().length > 0 || tier !== "all";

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

  useEffect(() => {
    const pending = focusAfterDeleteRef.current;
    if (!pending || layers.some((l) => l.id === pending.deleted)) return;
    focusAfterDeleteRef.current = null;
    const next = pending.next ? nameButtonsRef.current.get(pending.next) : undefined;
    (next ?? searchRef.current)?.focus();
  }, [layers]);

  const deleteButton = (layer: LayerSummary) => {
    const deleting = deletingIds.includes(layer.id);
    return (
      <button
        type="button"
        className={`${ui.btn} ${ui.btnDanger}`}
        aria-label={`Удалить слой ${layer.name}`}
        disabled={deleting}
        onClick={() => {
          if (!window.confirm(`Удалить слой «${layer.name}»?`)) return;
          const index = filtered.findIndex((l) => l.id === layer.id);
          const neighbour = filtered[index + 1] ?? filtered[index - 1] ?? null;
          focusAfterDeleteRef.current = { deleted: layer.id, next: neighbour?.id ?? null };
          onDelete(layer.id);
        }}
      >
        {deleting ? "Удаляю…" : "Удалить"}
      </button>
    );
  };

  const emptyState = () => {
    if (loading && !offline) {
      return (
        <ul
          className={styles.skeleton}
          aria-busy="true"
          aria-label="Загружаю список слоёв"
          data-testid="catalog-skeleton"
        >
          {[0, 1, 2].map((i) => (
            <li key={i} />
          ))}
        </ul>
      );
    }
    if (layers.length === 0 && offline) {
      return (
        <div className={styles.empty}>
          <p>Список слоёв недоступен: сервер не отвечает.</p>
          {onRetry && (
            <button type="button" className={ui.btn} onClick={onRetry}>
              Повторить
            </button>
          )}
        </div>
      );
    }
    if (filtered.length > 0) return null;
    return (
      <p className={styles.empty}>
        {layers.length === 0
          ? "Слоёв пока нет. Добавьте GeoTIFF или положите файлы в папку и нажмите «Обновить папку»."
          : "Под условия поиска ничего не подходит."}
      </p>
    );
  };

  return (
    <>
      <section className={ui.section} aria-label="Список слоёв">
        <div className={ui.sectionHeader}>
          <h2 className={ui.sectionTitle}>
            Слои <span className={ui.badge}>{layers.length}</span>
          </h2>
          <button type="button" className={ui.btn} onClick={onRescan} disabled={rescanning}>
            {rescanning ? "Обновляю…" : "Обновить папку"}
          </button>
        </div>

        {upload}

        <input
          ref={searchRef}
          type="search"
          className={ui.input}
          placeholder="Найти по имени или пути"
          aria-label="Поиск слоёв"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />

        <div className={ui.segmented} role="group" aria-label="Фильтр по сложности обработки">
          {TIER_FILTERS.map(([item, label]) => (
            <button
              key={item}
              type="button"
              className={`${ui.segment} ${tier === item ? ui.segmentActive : ""}`}
              aria-pressed={tier === item}
              onClick={() => setTier(item)}
            >
              {label}
            </button>
          ))}
        </div>
      </section>

      {emptyState()}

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
              className={`${styles.item} ${selected ? styles.itemSelected : ""}`}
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
                  ref={(el) => {
                    if (el) nameButtonsRef.current.set(layer.id, el);
                    else nameButtonsRef.current.delete(layer.id);
                  }}
                  type="button"
                  className={styles.nameButton}
                  title={layer.relative_path}
                  aria-current={selected ? "true" : undefined}
                  onClick={() => onSelect(layer.id)}
                >
                  {layer.name}
                </button>
                {layer.id === terrainLayerId && (
                  <span className={styles.terrainBadge} title="Активная 3D-поверхность рельефа">
                    3D
                  </span>
                )}
              </div>

              <div className={styles.meta}>
                <span>
                  {KIND_LABEL[layer.raster_kind]}, {formatBytes(layer.file_size_bytes)}
                  {layer.source === "uploaded" ? ", загружен" : ""}
                </span>
                <TierGauge tier={layer.complexity_tier} />
              </div>

              {pending && (
                <div className={styles.pending}>
                  <div className={styles.pendingHeader}>
                    {/* Only the stage is announced, not every percent of every layer. */}
                    <span aria-live="polite">{STATUS_LABEL[layer.status]}</span>
                    <span className="tabular">{formatPercent(layer.progress)}</span>
                  </div>
                  <progress
                    className={styles.progress}
                    max={100}
                    value={layer.progress}
                    aria-label={`Обработка: ${STATUS_LABEL[layer.status]}`}
                  />
                </div>
              )}

              {layer.status === "error" && (
                <p className={ui.errorText}>
                  {layer.status_message ?? "Не удалось обработать файл"}
                </p>
              )}

              {ready && selected && (
                <div className={styles.controls}>
                  <label className={styles.opacity}>
                    <span>Непрозрачность</span>
                    <input
                      type="range"
                      className={ui.range}
                      min={0}
                      max={1}
                      step={0.05}
                      value={state.opacity}
                      aria-label={`Непрозрачность слоя ${layer.name}`}
                      aria-valuetext={formatPercent(state.opacity * 100)}
                      onChange={(e) => onOpacityChange(layer.id, Number(e.target.value))}
                    />
                    <span className={`${styles.opacityValue} tabular`}>
                      {formatPercent(state.opacity * 100)}
                    </span>
                  </label>
                  <div className={styles.actions}>
                    <button
                      type="button"
                      className={`${ui.btn} ${ui.btnPrimary}`}
                      disabled={!layer.bounds_wgs84}
                      onClick={() => onFlyTo(layer.id)}
                    >
                      Перейти к слою
                    </button>
                    <button
                      type="button"
                      className={ui.iconBtn}
                      title={
                        filterActive
                          ? "Сбросьте фильтр, чтобы менять порядок слоёв"
                          : "Поднять над другими слоями"
                      }
                      aria-label={`Поднять слой ${layer.name}`}
                      disabled={filterActive || position <= 0}
                      onClick={() => onMove(layer.id, "up")}
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      className={ui.iconBtn}
                      title={
                        filterActive
                          ? "Сбросьте фильтр, чтобы менять порядок слоёв"
                          : "Опустить под другие слои"
                      }
                      aria-label={`Опустить слой ${layer.name}`}
                      disabled={filterActive || position >= layers.length - 1}
                      onClick={() => onMove(layer.id, "down")}
                    >
                      ↓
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
    </>
  );
});
