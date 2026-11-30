import { useMemo, useState } from "react";

import { apiClient } from "./api/client";
import styles from "./App.module.css";
import { GlobeViewer, type GlobeLayerState } from "./components/GlobeViewer";
import { LayerCatalog } from "./components/LayerCatalog";
import { DEFAULT_VIEW_STATE } from "./components/layerView";
import { MetadataPanel } from "./components/MetadataPanel";
import { StyleControls } from "./components/StyleControls";
import { UploadDropzone } from "./components/UploadDropzone";
import { useLayerWorkspace } from "./hooks/useLayerWorkspace";
import { colormapLookup } from "./utils/colormap";
import { PENDING_STATUSES } from "./utils/format";

export function App() {
  const [mockMode, setMockMode] = useState<boolean>(apiClient.isMockMode);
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
        return [{ layer, params, visible: view.visible, opacity: view.opacity }];
      }),
    [ws.layers, ws.details, ws.renderParams, ws.viewState],
  );

  const handleToggleMock = (checked: boolean) => {
    apiClient.setMockMode(checked);
    setMockMode(checked);
  };

  const selected = ws.selectedDetail;
  const selectedParams = selected ? ws.renderParams[selected.id] : undefined;

  return (
    <div className={styles.shell}>
      <header className={styles.topbar}>
        <div className={styles.brand}>
          <span className={styles.brandMark} aria-hidden="true">
            3D
          </span>
          <h1 className={styles.brandTitle}>GeoScan 3D GIS</h1>
          <span className={styles.brandSubtitle}>CesiumJS × COG Dynamic Tiler</span>
        </div>

        <div className={styles.topbarActions}>
          <label className={styles.mockToggle}>
            <input
              type="checkbox"
              checked={mockMode}
              onChange={(e) => handleToggleMock(e.target.checked)}
            />
            <span>Mock API</span>
          </label>
          <span className={styles.statusPill} role="status">
            <span
              className={`${styles.statusDot} ${ws.health ? "" : styles.statusDotOffline}`}
              aria-hidden="true"
            />
            <span>
              {ws.health
                ? `${ws.health.status} · слоёв: ${ws.health.layers_ready}`
                : "Нет связи с API"}
            </span>
          </span>
        </div>
      </header>

      <div className={styles.workspace}>
        <aside className={styles.sidebar} aria-label="Каталог слоёв">
          {ws.error && (
            <div className={styles.errorBanner} role="alert">
              <span>
                <strong>Ошибка:</strong> {ws.error}
              </span>
              <button
                type="button"
                className={styles.bannerClose}
                aria-label="Скрыть ошибку"
                onClick={ws.dismissError}
              >
                ×
              </button>
            </div>
          )}

          <UploadDropzone onUploaded={ws.handleUploaded} />

          {ws.notice && <p className={styles.notice}>{ws.notice}</p>}

          <LayerCatalog
            layers={ws.layers}
            viewState={ws.viewState}
            selectedId={ws.selectedId}
            rescanning={ws.rescanning}
            onSelect={ws.selectLayer}
            onToggleVisible={ws.toggleVisible}
            onOpacityChange={ws.setOpacity}
            onMove={ws.moveLayer}
            onFlyTo={(id) => void ws.flyTo(id)}
            onDelete={(id) => void ws.deleteLayer(id)}
            onRescan={() => void ws.rescan()}
          />
        </aside>

        <main className={styles.viewport} aria-label="3D-глобус CesiumJS">
          <GlobeViewer
            layers={globeLayers}
            flyTarget={ws.flyTarget}
            apiBaseUrl={apiClient.getBaseUrl()}
            mockMode={mockMode}
            colormaps={colormapStops}
          />
        </main>

        <aside className={styles.inspector} aria-label="Свойства и рендеринг слоя">
          {selected && selectedParams ? (
            <>
              <p className={styles.inspectorTitle} title={selected.relative_path}>
                {selected.name}
              </p>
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
                    ? `Слой готовится (${Math.round(selected.progress)}%). Настройки станут доступны после подготовки COG.`
                    : (selected.status_message ?? "Слой недоступен")}
                </p>
              )}
              <MetadataPanel key={`meta-${selected.id}`} detail={selected} />
            </>
          ) : (
            <p className={styles.placeholder}>
              Выберите слой в каталоге или включите Mock API вверху справа.
            </p>
          )}
        </aside>
      </div>
    </div>
  );
}

export default App;
