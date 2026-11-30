import { useCallback, useEffect, useMemo, useState } from "react";

import { apiClient } from "./api/client";
import styles from "./App.module.css";
import { GlobeViewer } from "./components/GlobeViewer";
import type { HealthResponse, LayerDetail, LayerSummary } from "./types/api";

const TIER_LABEL: Record<LayerSummary["complexity_tier"], string> = {
  simple: "Простой",
  medium: "Средний",
  complex: "Сложный",
};

const KIND_LABEL: Record<LayerSummary["raster_kind"], string> = {
  rgb_ortho: "RGB Ортофото",
  dem_elevation: "ЦМР / Рельеф",
  single_band_continuous: "Непрерывный 1-кан.",
  categorical: "Категориальный",
  multispectral: "Мультиспектр",
};

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} КБ`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`;
}

export function App() {
  const [mockMode, setMockMode] = useState<boolean>(apiClient.isMockMode);
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [summaries, setSummaries] = useState<LayerSummary[]>([]);
  const [selectedDetail, setSelectedDetail] = useState<LayerDetail | null>(null);
  const [visibleMap, setVisibleMap] = useState<Record<string, boolean>>({});
  const [flyTarget, setFlyTarget] = useState<LayerDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadWorkspace = useCallback(async () => {
    setError(null);
    try {
      const [h, list] = await Promise.all([apiClient.getHealth(), apiClient.listLayers()]);
      setHealth(h);
      setSummaries(list);
      if (list.length > 0) {
        const detail = await apiClient.getLayerDetail(list[0].id);
        setSelectedDetail(detail);
        setVisibleMap((prev) => ({ [detail.id]: true, ...prev }));
      } else {
        setSelectedDetail(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось подключиться к API");
    }
  }, []);

  useEffect(() => {
    void loadWorkspace();
  }, [loadWorkspace, mockMode]);

  const handleSelectLayer = async (layerId: string) => {
    try {
      const detail = await apiClient.getLayerDetail(layerId);
      setSelectedDetail(detail);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Ошибка загрузки деталей слоя");
    }
  };

  const handleFlyTo = async (layerId: string) => {
    try {
      const detail = await apiClient.getLayerDetail(layerId);
      setSelectedDetail(detail);
      setVisibleMap((prev) => ({ ...prev, [layerId]: true }));
      setFlyTarget(detail);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Ошибка перелёта к слою");
    }
  };

  const handleToggleMock = (checked: boolean) => {
    apiClient.setMockMode(checked);
    setMockMode(checked);
  };

  const activeGlobeLayers = useMemo(() => {
    if (!selectedDetail) return [];
    return [
      {
        layer: selectedDetail,
        visible: visibleMap[selectedDetail.id] ?? true,
        opacity: 1,
      },
    ];
  }, [selectedDetail, visibleMap]);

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
              className={`${styles.statusDot} ${health ? "" : styles.statusDotOffline}`}
              aria-hidden="true"
            />
            <span>
              {health ? `${health.status} · слоёв: ${health.layers_ready}` : "Нет связи с API"}
            </span>
          </span>
        </div>
      </header>

      <div className={styles.workspace}>
        <aside className={styles.sidebar} aria-label="Каталог слоёв">
          <div className={styles.sectionHeader}>
            <h2 className={styles.sectionTitle}>Каталог GeoTIFF</h2>
            <span className={styles.badgeCount}>{summaries.length}</span>
          </div>

          {error && (
            <div className={styles.errorBanner} role="alert">
              <strong>Ошибка:</strong> {error}
            </div>
          )}

          <div className={styles.slotBox}>
            <p className={styles.slotTitle}>Загрузка GeoTIFF (Зона Разработчика B)</p>
            <span>Слот под компонент UploadDropzone (drag-and-drop и прогресс).</span>
          </div>

          <ul className={styles.layerList}>
            {summaries.map((item) => {
              const isSelected = selectedDetail?.id === item.id;
              const tierClass =
                item.complexity_tier === "simple"
                  ? styles.tierSimple
                  : item.complexity_tier === "medium"
                    ? styles.tierMedium
                    : styles.tierComplex;
              return (
                <li
                  key={item.id}
                  className={`${styles.layerCard} ${isSelected ? styles.layerCardSelected : ""}`}
                  onClick={() => void handleSelectLayer(item.id)}
                >
                  <div className={styles.layerRow}>
                    <span className={styles.layerName} title={item.name}>
                      {item.name}
                    </span>
                    <button
                      type="button"
                      className={`${styles.btn} ${styles.btnPrimary}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleFlyTo(item.id);
                      }}
                    >
                      Перелёт
                    </button>
                  </div>
                  <div className={styles.layerMeta}>
                    <span className={`${styles.tierBadge} ${tierClass}`}>
                      {TIER_LABEL[item.complexity_tier]}
                    </span>
                    <span>{KIND_LABEL[item.raster_kind]}</span>
                    <span className="tabular">{formatBytes(item.file_size_bytes)}</span>
                  </div>
                </li>
              );
            })}
          </ul>
        </aside>

        <main className={styles.viewport} aria-label="3D-глобус CesiumJS">
          <GlobeViewer
            layers={activeGlobeLayers}
            flyToLayer={flyTarget}
            apiBaseUrl={apiClient.getBaseUrl()}
          />
        </main>

        <aside className={styles.inspector} aria-label="Свойства и рендеринг слоя">
          <div className={styles.sectionHeader}>
            <h2 className={styles.sectionTitle}>Параметры и метаданные</h2>
          </div>

          {selectedDetail ? (
            <>
              <dl className={styles.kvGrid}>
                <dt>Класс</dt>
                <dd>{KIND_LABEL[selectedDetail.raster_kind]}</dd>
                <dt>Проекция</dt>
                <dd>{selectedDetail.crs_name}</dd>
                <dt>Размер</dt>
                <dd>
                  {selectedDetail.width} × {selectedDetail.height}
                </dd>
                <dt>Каналы / Тип</dt>
                <dd>
                  {selectedDetail.band_count} × {selectedDetail.dtype}
                </dd>
                <dt>Режим COG</dt>
                <dd>
                  {selectedDetail.processing_flags.is_zero_copy ? "Zero-Copy" : "Конвертация COG"}
                </dd>
              </dl>

              <div className={styles.slotBox}>
                <p className={styles.slotTitle}>StyleControls & MetadataPanel (Разработчик B)</p>
                <span>
                  Слот для адаптивных настроек: colormap, min/max, hillshade, каналы, NDVI, легенда.
                </span>
              </div>
            </>
          ) : (
            <div className={styles.slotBox}>
              <span>Выберите слой в каталоге или включите Mock API вверху справа.</span>
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}

export default App;
