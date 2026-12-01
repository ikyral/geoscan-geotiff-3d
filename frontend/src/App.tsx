import {
  Component,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { apiClient } from "./api/client";
import styles from "./App.module.css";
import ui from "./components/ui.module.css";
import { CrsPanel } from "./components/CrsPanel";
import type { GlobeLayerState, GlobeOutline } from "./components/GlobeViewer";
import { LayerCatalog } from "./components/LayerCatalog";
import { DEFAULT_VIEW_STATE } from "./components/layerView";
import { MetadataPanel } from "./components/MetadataPanel";
import { StyleControls } from "./components/StyleControls";
import { Toasts } from "./components/Toasts";
import { UploadDropzone } from "./components/UploadDropzone";
import { useLayerWorkspace } from "./hooks/useLayerWorkspace";
import type { HealthResponse, RenderParams } from "./types/api";
import { colormapLookup } from "./utils/colormap";
import { hasNoValidPixels } from "./utils/datum";
import { GLOBAL_TERRAIN_ID } from "./utils/terrainHelpers";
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
  const inspectorToggleRef = useRef<HTMLButtonElement | null>(null);
  const [theme, setTheme] = useState<Theme>(initialTheme);

  // The drawer covers the globe overlays on narrow screens: Esc gets them back at once.
  useEffect(() => {
    if (!inspectorOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setInspectorOpen(false);
        inspectorToggleRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [inspectorOpen]);

  const toggleTheme = () => {
    const next = theme === "dark" ? "light" : "dark";
    applyTheme(next);
    setTheme(next);
  };
  const ws = useLayerWorkspace(mockMode);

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
        if (summary.id === ws.terrainLayerId) return [];
        return [{ id: layer.id, bounds: layer.bounds_wgs84, empty }];
      }),
    [ws.layers, ws.details, ws.selectedId, ws.terrainLayerId],
  );

  const handleToggleMock = (checked: boolean) => {
    apiClient.setMockMode(checked);
    setMockMode(checked);
  };

  const selected = ws.selectedDetail;
  const selectedId = selected?.id ?? null;
  const selectedParams = selected ? ws.renderParams[selected.id] : undefined;
  const {
    flyTo,
    deleteLayer,
    rescan,
    retry,
    handleUploaded,
    setTerrainLayer,
    updateRenderParams,
    globalTerrain,
  } = ws;

  const handleFlyTo = useCallback(
    (id: string) => {
      void flyTo(id);
    },
    [flyTo],
  );
  const handleDelete = useCallback(
    (id: string) => {
      void deleteLayer(id);
    },
    [deleteLayer],
  );
  const handleRescan = useCallback(() => {
    void rescan();
  }, [rescan]);
  const handleRetry = useCallback(() => {
    void retry();
  }, [retry]);
  const handleSelectTerrain = useCallback(
    (id: string | null) => {
      setTerrainLayer(id);
    },
    [setTerrainLayer],
  );
  const handleStyleChange = useCallback(
    (params: RenderParams) => {
      if (selectedId) updateRenderParams(selectedId, params);
    },
    [selectedId, updateRenderParams],
  );
  const handleToggleTerrain = useCallback(
    (active: boolean) => {
      if (!selectedId) return;
      setTerrainLayer(active ? selectedId : globalTerrain ? GLOBAL_TERRAIN_ID : null);
    },
    [selectedId, globalTerrain, setTerrainLayer],
  );
  const uploadNode = useMemo(
    () => <UploadDropzone key={String(mockMode)} onUploaded={handleUploaded} />,
    [mockMode, handleUploaded],
  );

  const themeLabel = theme === "dark" ? "Светлая тема" : "Тёмная тема";

  return (
    <div className={styles.shell}>
      <header className={styles.brand}>
        <span className={styles.logoCrop}>
          {/* Dark letters vanish on the dark sheet: the same file with white letters, orange A kept. */}
          <img
            src={theme === "dark" ? "/brand/geoscan-white.png" : "/brand/geoscan.png"}
            alt="Geoscan"
            width={306}
            height={229}
          />
        </span>
        <button
          type="button"
          className={ui.iconBtn}
          title={themeLabel}
          aria-label={themeLabel}
          onClick={toggleTheme}
        >
          {theme === "dark" ? (
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <circle cx="12" cy="12" r="4" />
              <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41" />
            </svg>
          ) : (
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="currentColor"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" />
            </svg>
          )}
        </button>
      </header>
      <aside className={styles.sidebar} aria-label="Каталог слоёв">
        {/* Above the scroll area, so the error stays in sight when the list is scrolled. */}
        {ws.error && (
          <div className={styles.errorBanner} role="alert">
            <span>{ws.error}</span>
            <span className={styles.bannerActions}>
              {(ws.offline || !ws.health) && (
                <button type="button" className={ui.btn} onClick={handleRetry}>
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
            terrainLayerId={ws.terrainLayerId}
            rescanning={ws.rescanning}
            loading={!ws.listLoaded}
            offline={ws.offline}
            deletingIds={ws.deletingIds}
            // A new key per API mode unmounts the dropzone, which aborts a running upload.
            upload={uploadNode}
            onSelect={ws.selectLayer}
            onToggleVisible={ws.toggleVisible}
            onOpacityChange={ws.setOpacity}
            onMove={ws.moveLayer}
            onFlyTo={handleFlyTo}
            onDelete={handleDelete}
            onRescan={handleRescan}
            onRetry={handleRetry}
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
              theme={theme}
              globalTerrain={ws.globalTerrain}
              terrainLayerId={ws.terrainLayerId}
              terrainLayer={ws.terrainLayer}
              terrainCandidates={ws.terrainCandidates}
              onSelectTerrain={handleSelectTerrain}
            />
          </Suspense>
        </GlobeErrorBoundary>
        <Toasts toasts={ws.toasts} onDismiss={ws.dismissToast} />
        <button
          ref={inspectorToggleRef}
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
            {selected.status === "ready" ? (
              <StyleControls
                key={selected.id}
                detail={selected}
                params={selectedParams}
                colormaps={colormaps}
                expressionPresets={ws.presets?.expressions ?? []}
                onChange={handleStyleChange}
                isTerrainActive={ws.terrainLayerId === selected.id}
                onToggleTerrain={handleToggleTerrain}
              />
            ) : (
              <p className={styles.placeholder}>
                {PENDING_STATUSES.has(selected.status)
                  ? `Слой обрабатывается (${formatPercent(selected.progress)}). Настройки отображения появятся, когда обработка закончится.`
                  : (selected.status_message ?? "Слой недоступен")}
              </p>
            )}
            <CrsPanel detail={selected} />
            <MetadataPanel key={`meta-${selected.id}`} detail={selected} />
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
