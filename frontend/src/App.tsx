import { Component, lazy, Suspense, useEffect, useMemo, useState, type ReactNode } from "react";

import { apiClient } from "./api/client";
import styles from "./App.module.css";
import ui from "./components/ui.module.css";
import { ClassificationTree } from "./components/ClassificationTree";
import { CrsPanel } from "./components/CrsPanel";
import { DemoTour } from "./components/DemoTour";
import type { GlobeLayerState, GlobeOutline, GlobeTerrain } from "./components/GlobeViewer";
import { LayerCatalog } from "./components/LayerCatalog";
import { DEFAULT_VIEW_STATE } from "./components/layerView";
import { MetadataPanel } from "./components/MetadataPanel";
import { PerfOverlay } from "./components/PerfOverlay";
import { StyleControls } from "./components/StyleControls";
import { TerrainControls, type TerrainState } from "./components/TerrainControls";
import { Toasts } from "./components/Toasts";
import { UploadDropzone } from "./components/UploadDropzone";
import { useLayerWorkspace } from "./hooks/useLayerWorkspace";
import type { HealthResponse } from "./types/api";
import { colormapLookup } from "./utils/colormap";
import { hasNoValidPixels } from "./utils/datum";
import { buildQuickPresets } from "./utils/spectral";
import type { ResolvedStep } from "./utils/tour";
import { PENDING_STATUSES, formatPercent } from "./utils/format";
import { applyTheme, initialTheme, type Theme } from "./utils/theme";

// Cesium is ~4 MB of JavaScript: load it in parallel so the panels are usable right away.
const GlobeViewer = lazy(() =>
  import("./components/GlobeViewer").then((module) => ({ default: module.GlobeViewer })),
);

/** A failed chunk download (network, stale tab after a release) must not blank the whole page. */
class GlobeErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: unknown) {
    // Without WebGL the Viewer constructor throws: keep the real cause visible in the console.
    console.error("3D globe failed", error);
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <p className={styles.globeLoading} role="alert">
        Не удалось загрузить 3D-глобус. Обновите страницу.
      </p>
    );
  }
}

function connectionStatus(
  health: HealthResponse | null,
  offline: boolean,
  mockMode: boolean,
): string {
  if (health) {
    return `${mockMode ? "Демо-данные" : "Сервер на связи"}, готово слоёв: ${health.layers_ready}`;
  }
  if (offline) return "Сервер не отвечает, переподключаюсь…";
  return "Подключаюсь к серверу…";
}

export function App() {
  const [mockMode, setMockMode] = useState<boolean>(apiClient.isMockMode);
  /** Only matters below 1000 px, where the inspector is a drawer over the globe. */
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [theme, setTheme] = useState<Theme>(initialTheme);

  // The drawer covers the globe overlays on narrow screens: Esc gets them back at once.
  useEffect(() => {
    if (!inspectorOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setInspectorOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [inspectorOpen]);

  const toggleTheme = () => {
    const next = theme === "dark" ? "light" : "dark";
    applyTheme(next);
    setTheme(next);
  };
  const ws = useLayerWorkspace(mockMode);
  /** The DEM shown as 3D relief: one at a time, the globe has a single surface. */
  const [terrain, setTerrain] = useState<{ layerId: string; exaggeration: number } | null>(null);

  const colormaps = useMemo(() => ws.presets?.colormaps ?? [], [ws.presets]);
  const colormapStops = useMemo(() => colormapLookup(colormaps), [colormaps]);

  const globeLayers = useMemo<GlobeLayerState[]>(
    () =>
      ws.layers.flatMap((summary) => {
        const layer = ws.details[summary.id];
        const params = ws.renderParams[summary.id];
        if (!layer || !params) return [];
        const view = ws.viewState[summary.id] ?? DEFAULT_VIEW_STATE;
        const mock = ws.detailMock[summary.id] === true;
        return [{ layer, params, visible: view.visible, opacity: view.opacity, mock }];
      }),
    [ws.layers, ws.details, ws.detailMock, ws.renderParams, ws.viewState],
  );

  // The selected layer gets a footprint frame (small rasters are easy to lose on a globe);
  // layers without a single valid pixel get one always, since there is nothing else to see.
  const outlines = useMemo<GlobeOutline[]>(
    () =>
      ws.layers.flatMap((summary) => {
        const layer = ws.details[summary.id];
        if (!layer?.bounds_wgs84 || layer.status !== "ready") return [];
        const empty = hasNoValidPixels(layer.bands_stats);
        if (!empty && summary.id !== ws.selectedId) return [];
        // A frame clamped to the ground would paint the side walls of the 3D relief.
        if (summary.id === terrain?.layerId) return [];
        return [{ id: layer.id, bounds: layer.bounds_wgs84, empty }];
      }),
    [ws.layers, ws.details, ws.selectedId, terrain?.layerId],
  );

  const globeTerrain = useMemo<GlobeTerrain | null>(() => {
    if (!terrain) return null;
    const layer = ws.details[terrain.layerId];
    const visible = ws.viewState[terrain.layerId]?.visible ?? false;
    if (!layer?.bounds_wgs84 || layer.status !== "ready" || !visible) return null;
    return {
      layer,
      exaggeration: terrain.exaggeration,
      mock: ws.detailMock[terrain.layerId] === true,
    };
  }, [terrain, ws.details, ws.viewState, ws.detailMock]);

  /** A tour step asked for a preset: applied once the layer's details have arrived. */
  const [pendingPreset, setPendingPreset] = useState<{ layerId: string; preset: string } | null>(
    null,
  );
  const { details, renderParams, presets, updateRenderParams } = ws;
  useEffect(() => {
    if (!pendingPreset) return;
    const detail = details[pendingPreset.layerId];
    const current = renderParams[pendingPreset.layerId];
    if (!detail || !current) return;
    const quick = buildQuickPresets(detail, presets?.expressions ?? []).find(
      (item) => item.id === pendingPreset.preset,
    );
    if (quick?.params) updateRenderParams(detail.id, { ...current, ...quick.params });
    setPendingPreset(null);
  }, [pendingPreset, details, renderParams, presets, updateRenderParams]);

  const showTourStep = ({ step, layerId }: ResolvedStep) => {
    // One layer at a time: the jury looks at exactly what the caption talks about.
    for (const layer of ws.layers) {
      if (layer.id !== layerId && ws.viewState[layer.id]?.visible)
        ws.toggleVisible(layer.id, false);
    }
    setPendingPreset(step.preset ? { layerId, preset: step.preset } : null);
    if (step.terrain) {
      ws.toggleVisible(layerId, true);
      ws.selectLayer(layerId);
      setTerrain({ layerId, exaggeration: step.terrain });
    } else {
      setTerrain(null);
      void ws.flyTo(layerId);
    }
  };

  const changeTerrain = (layerId: string, next: TerrainState) => {
    if (!next.active) {
      setTerrain(null);
      return;
    }
    // The relief is draped with the layer itself: make sure it is on.
    if (!(ws.viewState[layerId]?.visible ?? false)) ws.toggleVisible(layerId, true);
    setTerrain({ layerId, exaggeration: next.exaggeration });
  };

  const handleToggleMock = (checked: boolean) => {
    apiClient.setMockMode(checked);
    setMockMode(checked);
  };

  const selected = ws.selectedDetail;
  const selectedParams = selected ? ws.renderParams[selected.id] : undefined;

  return (
    <div className={styles.shell}>
      <aside className={styles.sidebar} aria-label="Каталог слоёв">
        <header className={styles.brand}>
          <span className={styles.wordmark}>GeoScan 3D</span>
          <span className={styles.headerActions}>
            <DemoTour layers={ws.layers} onStep={showTourStep} onStop={() => setTerrain(null)} />
            <button
              type="button"
              className={`${ui.btn} ${styles.themeToggle}`}
              aria-pressed={theme === "dark"}
              onClick={toggleTheme}
            >
              Тёмная тема
            </button>
          </span>
        </header>
        {/* Above the scroll area, so the error stays in sight when the list is scrolled. */}
        {ws.error && (
          <div className={styles.errorBanner} role="alert">
            <span>{ws.error}</span>
            <span className={styles.bannerActions}>
              {(ws.offline || !ws.health) && (
                <button type="button" className={ui.btn} onClick={() => void ws.retry()}>
                  Повторить
                </button>
              )}
              <button
                type="button"
                className={styles.bannerClose}
                aria-label="Скрыть ошибку"
                onClick={ws.dismissError}
              >
                ×
              </button>
            </span>
          </div>
        )}

        <div className={styles.sidebarScroll}>
          <LayerCatalog
            layers={ws.layers}
            viewState={ws.viewState}
            selectedId={ws.selectedId}
            rescanning={ws.rescanning}
            loading={!ws.listLoaded}
            offline={ws.offline}
            deletingIds={ws.deletingIds}
            // A new key per API mode unmounts the dropzone, which aborts a running upload.
            upload={<UploadDropzone key={String(mockMode)} onUploaded={ws.handleUploaded} />}
            onSelect={ws.selectLayer}
            onToggleVisible={ws.toggleVisible}
            onOpacityChange={ws.setOpacity}
            onMove={ws.moveLayer}
            onFlyTo={(id) => void ws.flyTo(id)}
            onDelete={(id) => void ws.deleteLayer(id)}
            onRescan={() => void ws.rescan()}
            onRetry={() => void ws.retry()}
          />
        </div>

        <footer className={styles.footer}>
          <span className={styles.status} role="status">
            <span
              className={`${styles.statusDot} ${ws.health ? "" : styles.statusDotOffline}`}
              aria-hidden="true"
            />
            {connectionStatus(ws.health, ws.offline, mockMode)}
          </span>
          <label className={styles.mockToggle}>
            <input
              type="checkbox"
              checked={mockMode}
              onChange={(e) => handleToggleMock(e.target.checked)}
            />
            Демо без сервера
          </label>
        </footer>
      </aside>

      <main className={styles.viewport} aria-label="3D-глобус">
        <GlobeErrorBoundary>
          <Suspense fallback={<p className={styles.globeLoading}>Загружаю 3D-глобус…</p>}>
            <GlobeViewer
              layers={globeLayers}
              flyTarget={ws.flyTarget}
              apiBaseUrl={apiClient.getBaseUrl()}
              mockMode={mockMode}
              colormaps={colormapStops}
              outlines={outlines}
              terrain={globeTerrain}
            />
          </Suspense>
        </GlobeErrorBoundary>
        <PerfOverlay
          shown={globeLayers.filter((entry) => entry.visible).map((entry) => entry.layer)}
          catalog={ws.layers}
          details={ws.details}
          renderParams={ws.renderParams}
          mockMode={mockMode}
          apiBaseUrl={apiClient.getBaseUrl()}
          colormaps={colormapStops}
        />
        <Toasts toasts={ws.toasts} onDismiss={ws.dismissToast} />
        <button
          type="button"
          className={`${ui.btn} ${styles.inspectorToggle}`}
          aria-expanded={inspectorOpen}
          aria-controls="inspector"
          onClick={() => setInspectorOpen((open) => !open)}
        >
          Свойства слоя
        </button>
      </main>

      <aside
        id="inspector"
        className={`${styles.inspector} ${inspectorOpen ? styles.inspectorOpen : ""}`}
        aria-label="Свойства слоя"
      >
        <button
          type="button"
          className={`${ui.iconBtn} ${styles.inspectorClose}`}
          aria-label="Закрыть панель свойств"
          onClick={() => setInspectorOpen(false)}
        >
          ×
        </button>
        {selected && selectedParams ? (
          <>
            <header className={styles.inspectorHeader}>
              <h2 className={styles.inspectorTitle} title={selected.relative_path}>
                {selected.name}
              </h2>
              <p className={styles.inspectorPath}>{selected.relative_path}</p>
            </header>
            {selected.status === "ready" &&
              selected.raster_kind === "dem_elevation" &&
              !hasNoValidPixels(selected.bands_stats) && (
                <TerrainControls
                  active={globeTerrain?.layer.id === selected.id}
                  exaggeration={terrain?.layerId === selected.id ? terrain.exaggeration : 3}
                  onChange={(next) => changeTerrain(selected.id, next)}
                />
              )}
            {selected.status === "ready" && <ClassificationTree detail={selected} />}
            {selected.status === "ready" ? (
              <StyleControls
                key={selected.id}
                detail={selected}
                params={selectedParams}
                colormaps={colormaps}
                expressionPresets={ws.presets?.expressions ?? []}
                onChange={(params) => ws.updateRenderParams(selected.id, params)}
              />
            ) : (
              <p className={styles.placeholder}>
                {PENDING_STATUSES.has(selected.status)
                  ? `Слой обрабатывается (${formatPercent(selected.progress)}). Настройки отображения появятся, когда обработка закончится.`
                  : (selected.status_message ?? "Слой недоступен")}
              </p>
            )}
            <CrsPanel
              detail={selected}
              onApply={(towgs84) => ws.updateDatum(selected.id, towgs84)}
            />
            <MetadataPanel key={`meta-${selected.id}`} detail={selected} params={selectedParams} />
          </>
        ) : ws.selectedId ? (
          <p className={styles.placeholder} aria-busy="true">
            Загружаю сведения о слое…
          </p>
        ) : (
          <p className={styles.placeholder}>
            Выберите слой в списке слева, чтобы настроить его отображение и посмотреть сведения о
            файле.
          </p>
        )}
      </aside>
    </div>
  );
}

export default App;
