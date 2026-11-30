import { useCallback, useEffect, useRef, useState } from "react";
import {
  Cartesian2,
  Cartographic,
  Color,
  ImageryLayer,
  Math as CesiumMath,
  NeverTileDiscardPolicy,
  OpenStreetMapImageryProvider,
  Rectangle,
  ScreenSpaceEventHandler,
  ScreenSpaceEventType,
  TextureMagnificationFilter,
  TextureMinificationFilter,
  UrlTemplateImageryProvider,
  Viewer,
  type ImageryProvider,
} from "cesium";
import "cesium/Build/Cesium/Widgets/widgets.css";

import { apiClient } from "../api/client";
import type { LayerDetail, PointQueryResponse, RenderParams } from "../types/api";
import { formatCoordinates, formatNumber, pluralTiles } from "../utils/format";
import { renderMockTile } from "../utils/mockTiles";
import { buildTileUrlTemplate } from "../utils/tileUrl";
import styles from "./GlobeViewer.module.css";
import ui from "./ui.module.css";

export interface GlobeLayerState {
  layer: LayerDetail;
  visible: boolean;
  opacity: number;
  params: RenderParams;
}

export interface FlyTarget {
  layer: LayerDetail;
  /** Increments on every request so flying to the same layer twice still triggers. */
  seq: number;
}

interface GlobeViewerProps {
  /** Ordered stack: index 0 is drawn on top. */
  layers: GlobeLayerState[];
  flyTarget: FlyTarget | null;
  apiBaseUrl?: string;
  mockMode: boolean;
  colormaps: Record<string, string[]>;
}

type BasemapId = "osm" | "carto-light" | "carto-dark";

/** Failed tile counts are pushed to React at most this often, not once per tile. */
const TILE_ERROR_FLUSH_MS = 300;

/** A replaced layer stays under its successor until the tile queue drains, at most this long. */
const RETIRE_FALLBACK_MS = 4000;

const OSM_CREDIT = "© участники OpenStreetMap";
const CARTO_CREDIT = `${OSM_CREDIT} © CARTO`;

const BASEMAPS: Array<{ id: BasemapId; label: string; create: () => ImageryProvider }> = [
  {
    id: "osm",
    label: "OpenStreetMap",
    create: () =>
      new OpenStreetMapImageryProvider({
        url: "https://tile.openstreetmap.org/",
        maximumLevel: 19,
        credit: OSM_CREDIT,
      }),
  },
  {
    id: "carto-light",
    label: "Carto, светлая",
    create: () =>
      new UrlTemplateImageryProvider({
        url: "https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}.png",
        subdomains: ["a", "b", "c", "d"],
        maximumLevel: 19,
        credit: CARTO_CREDIT,
      }),
  },
  {
    id: "carto-dark",
    label: "Carto, тёмная",
    create: () =>
      new UrlTemplateImageryProvider({
        url: "https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}.png",
        subdomains: ["a", "b", "c", "d"],
        maximumLevel: 19,
        credit: CARTO_CREDIT,
      }),
  },
];

interface HudState {
  lon: number;
  lat: number;
  layer: LayerDetail | null;
  loading: boolean;
  result: PointQueryResponse | null;
  error: string | null;
}

function containsPoint(layer: LayerDetail, lon: number, lat: number): boolean {
  if (!layer.bounds_wgs84) return false;
  const [west, south, east, north] = layer.bounds_wgs84;
  return lon >= west && lon <= east && lat >= south && lat <= north;
}

function createLayerProvider(
  { layer, params }: GlobeLayerState,
  tileUrl: string,
  mockMode: boolean,
  colormapsRef: { current: Record<string, string[]> },
): UrlTemplateImageryProvider {
  const [west, south, east, north] = layer.bounds_wgs84 ?? [-180, -90, 180, 90];
  const provider = new UrlTemplateImageryProvider({
    url: tileUrl,
    rectangle: Rectangle.fromDegrees(west, south, east, north),
    minimumLevel: Math.max(0, layer.min_zoom - 2),
    maximumLevel: Math.min(24, layer.max_zoom),
    tileDiscardPolicy: new NeverTileDiscardPolicy(),
  });
  if (mockMode) {
    // No tiler in mock mode: draw tiles procedurally instead of fetching the URL template.
    provider.requestImage = (x, y, level) => {
      const rect = provider.tilingScheme.tileXYToRectangle(x, y, level);
      const canvas = renderMockTile(
        {
          west: CesiumMath.toDegrees(rect.west),
          south: CesiumMath.toDegrees(rect.south),
          east: CesiumMath.toDegrees(rect.east),
          north: CesiumMath.toDegrees(rect.north),
        },
        { layer, params, colormaps: colormapsRef.current },
      );
      return Promise.resolve(canvas);
    };
  }
  return provider;
}

export function GlobeViewer({
  layers,
  flyTarget,
  apiBaseUrl = "",
  mockMode,
  colormaps,
}: GlobeViewerProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const viewerRef = useRef<Viewer | null>(null);
  const basemapLayerRef = useRef<ImageryLayer | null>(null);
  const imageryMapRef = useRef<Map<string, { imagery: ImageryLayer; key: string }>>(new Map());
  const layersRef = useRef(layers);
  const colormapsRef = useRef(colormaps);
  const querySeqRef = useRef(0);
  const pointAbortRef = useRef<AbortController | null>(null);
  /** Old imagery kept under its replacement so a style change does not blank the layer. */
  const retiringRef = useRef<Array<{ imagery: ImageryLayer; replacement: ImageryLayer }>>([]);
  const retireTimerRef = useRef<number | null>(null);
  const [basemap, setBasemap] = useState<BasemapId>("osm");
  const [hud, setHud] = useState<HudState | null>(null);
  // A boolean, not the queue length: React then skips the per-frame updates while tiles load.
  const [tilesLoading, setTilesLoading] = useState(false);
  const [tileErrors, setTileErrors] = useState<Record<string, number>>({});
  const tileErrorCountsRef = useRef<Record<string, number>>({});
  const tileErrorTimerRef = useRef<number | null>(null);

  const setTileErrorCount = (id: string, count: number | null) => {
    const counts = { ...tileErrorCountsRef.current };
    if (count === null) delete counts[id];
    else counts[id] = count;
    tileErrorCountsRef.current = counts;
    if (tileErrorTimerRef.current !== null) return;
    tileErrorTimerRef.current = window.setTimeout(() => {
      tileErrorTimerRef.current = null;
      setTileErrors(tileErrorCountsRef.current);
    }, TILE_ERROR_FLUSH_MS);
  };
  const setTileErrorCountRef = useRef(setTileErrorCount);
  setTileErrorCountRef.current = setTileErrorCount;

  useEffect(() => {
    layersRef.current = layers;
    colormapsRef.current = colormaps;
  });

  const flushRetiring = useCallback(() => {
    if (retireTimerRef.current !== null) window.clearTimeout(retireTimerRef.current);
    retireTimerRef.current = null;
    const viewer = viewerRef.current;
    const retiring = retiringRef.current.splice(0);
    if (!viewer || viewer.isDestroyed() || retiring.length === 0) return;
    for (const { imagery } of retiring) viewer.imageryLayers.remove(imagery, true);
    viewer.scene.requestRender();
  }, []);

  const handleClickRef = useRef<(position: Cartesian2) => void>(() => undefined);
  handleClickRef.current = (position: Cartesian2) => {
    const viewer = viewerRef.current;
    if (!viewer || viewer.isDestroyed()) return;
    const cartesian = viewer.camera.pickEllipsoid(position, viewer.scene.globe.ellipsoid);
    if (!cartesian) return;
    const carto = Cartographic.fromCartesian(cartesian);
    const lon = CesiumMath.toDegrees(carto.longitude);
    const lat = CesiumMath.toDegrees(carto.latitude);

    const active = layersRef.current.filter(
      (entry) => entry.visible && entry.layer.status === "ready" && entry.layer.bounds_wgs84,
    );
    const target = active.find((entry) => containsPoint(entry.layer, lon, lat));
    const seq = ++querySeqRef.current;
    // The server would still read the previous point from disk: cancel it.
    pointAbortRef.current?.abort();
    pointAbortRef.current = null;
    if (!target) {
      setHud({
        lon,
        lat,
        layer: null,
        loading: false,
        result: null,
        error: active.length
          ? "В этой точке нет данных включённых слоёв"
          : "Включите слой в списке, чтобы узнать значение в точке",
      });
      return;
    }

    setHud({ lon, lat, layer: target.layer, loading: true, result: null, error: null });
    const controller = new AbortController();
    pointAbortRef.current = controller;
    apiClient
      .queryPoint(
        target.layer.id,
        lon,
        lat,
        target.params.expression ?? undefined,
        controller.signal,
      )
      .then((result) => {
        if (seq === querySeqRef.current) {
          setHud((prev) => prev && { ...prev, loading: false, result });
        }
      })
      .catch((err: unknown) => {
        if (seq === querySeqRef.current) {
          const message = err instanceof Error ? err.message : "Ошибка запроса значения";
          setHud((prev) => prev && { ...prev, loading: false, error: message });
        }
      });
  };

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const viewer = new Viewer(container, {
      baseLayer: false,
      baseLayerPicker: false,
      geocoder: false,
      animation: false,
      timeline: false,
      fullscreenButton: false,
      homeButton: false,
      infoBox: false,
      navigationHelpButton: false,
      sceneModePicker: false,
      selectionIndicator: false,
      scene3DOnly: true,
      // Draw a frame only when something changed (camera, tiles, layers) instead of 60 times
      // a second: an idle globe then costs almost no CPU/GPU. Layer edits call requestRender().
      requestRenderMode: true,
      maximumRenderTimeChange: Infinity,
      // A raster viewer does not need the star box (6 extra textures) or 4x MSAA buffers.
      skyBox: false,
      msaaSamples: 1,
    });
    viewerRef.current = viewer;
    viewer.scene.backgroundColor = Color.fromCssColorString("#0d1210");
    const removeProgressListener = viewer.scene.globe.tileLoadProgressEvent.addEventListener(
      (queued: number) => {
        setTilesLoading(queued > 0);
        // The replacement layers have their tiles: the old ones underneath can go.
        if (queued === 0) flushRetiring();
      },
    );
    // Cesium has no localization: translate the only visible caption of the credit bar.
    const expandLink = viewer.bottomContainer.querySelector(".cesium-credit-expand-link");
    if (expandLink) expandLink.textContent = "Источники данных";

    const handler = new ScreenSpaceEventHandler(viewer.scene.canvas);
    handler.setInputAction(
      (click: ScreenSpaceEventHandler.PositionedEvent) => handleClickRef.current(click.position),
      ScreenSpaceEventType.LEFT_CLICK,
    );

    const registry = imageryMapRef.current;
    return () => {
      if (tileErrorTimerRef.current !== null) window.clearTimeout(tileErrorTimerRef.current);
      tileErrorTimerRef.current = null;
      if (retireTimerRef.current !== null) window.clearTimeout(retireTimerRef.current);
      retireTimerRef.current = null;
      retiringRef.current = [];
      removeProgressListener();
      handler.destroy();
      registry.clear();
      basemapLayerRef.current = null;
      if (!viewer.isDestroyed()) viewer.destroy();
      viewerRef.current = null;
    };
  }, [flushRetiring]);

  // Answers from the other API mode are meaningless: close the HUD and drop the query.
  useEffect(() => {
    querySeqRef.current += 1;
    pointAbortRef.current?.abort();
    pointAbortRef.current = null;
    setHud(null);
  }, [mockMode]);

  // The HUD describes a layer that was hidden or deleted since the click.
  useEffect(() => {
    const id = hud?.layer?.id;
    if (id && !layers.some((entry) => entry.visible && entry.layer.id === id)) setHud(null);
  }, [layers, hud]);

  useEffect(() => {
    const viewer = viewerRef.current;
    if (!viewer || viewer.isDestroyed()) return;
    const config = BASEMAPS.find((item) => item.id === basemap) ?? BASEMAPS[0];
    if (basemapLayerRef.current) {
      viewer.imageryLayers.remove(basemapLayerRef.current, true);
    }
    const imagery = new ImageryLayer(config.create());
    viewer.imageryLayers.add(imagery, 0);
    basemapLayerRef.current = imagery;
    viewer.scene.requestRender();
  }, [basemap]);

  const colormapsVersion = Object.keys(colormaps).join(",");
  const closeHud = useCallback(() => setHud(null), []);

  useEffect(() => {
    const viewer = viewerRef.current;
    if (!viewer || viewer.isDestroyed()) return;
    const collection = viewer.imageryLayers;
    const registry = imageryMapRef.current;

    const renderable = layers.filter(
      (entry) => entry.layer.status === "ready" && entry.layer.bounds_wgs84,
    );
    const renderableIds = new Set(renderable.map((entry) => entry.layer.id));

    for (const [id, entry] of registry.entries()) {
      if (!renderableIds.has(id)) {
        collection.remove(entry.imagery, true);
        registry.delete(id);
        setTileErrorCountRef.current(id, null);
      }
    }

    for (const entry of renderable) {
      const { layer, visible, opacity, params } = entry;
      const tileUrl = buildTileUrlTemplate(layer.id, params, apiBaseUrl);
      const key = mockMode ? `mock|${tileUrl}|${colormapsVersion}` : tileUrl;
      const current = registry.get(layer.id);

      if (current && current.key === key) {
        current.imagery.show = visible;
        current.imagery.alpha = opacity;
        continue;
      }
      // Hidden layers are created lazily on first show, so they do not request tiles.
      if (!current && !visible) continue;

      const categorical = layer.raster_kind === "categorical";
      const imagery = new ImageryLayer(
        createLayerProvider(entry, tileUrl, mockMode, colormapsRef),
        {
          alpha: opacity,
          show: visible,
          ...(categorical && {
            magnificationFilter: TextureMagnificationFilter.NEAREST,
            minificationFilter: TextureMinificationFilter.NEAREST,
          }),
        },
      );
      collection.add(imagery);
      registry.set(layer.id, { imagery, key });
      if (current) {
        if (visible) {
          // A slider drag replaces the layer again before the last one loaded. Keep only the
          // old, fully drawn layer under the newest one; the half-loaded middle one goes now,
          // otherwise every step of the drag would keep requesting its own tiles.
          const waiting = retiringRef.current.find(
            (entry) => entry.replacement === current.imagery,
          );
          if (waiting) {
            waiting.replacement = imagery;
            collection.remove(current.imagery, true);
          } else {
            retiringRef.current.push({ imagery: current.imagery, replacement: imagery });
          }
          // The fallback counts from the latest change, not from the first one in a drag.
          if (retireTimerRef.current !== null) window.clearTimeout(retireTimerRef.current);
          retireTimerRef.current = window.setTimeout(flushRetiring, RETIRE_FALLBACK_MS);
        } else {
          collection.remove(current.imagery, true);
        }
      }
      // New render parameters may fix the problem: count failures of this provider afresh.
      setTileErrorCountRef.current(layer.id, null);
      let failed = 0;
      imagery.imageryProvider.errorEvent.addEventListener(() => {
        // Late answers for a replaced or removed layer must not resurrect its warning.
        if (registry.get(layer.id)?.imagery !== imagery) return;
        failed += 1;
        setTileErrorCountRef.current(layer.id, failed);
      });
    }

    // Old imagery of a layer that is gone or hidden has nothing left to cover for.
    retiringRef.current = retiringRef.current.filter(({ imagery, replacement }) => {
      const owner = [...registry.values()].find((entry) => entry.imagery === replacement);
      if (owner && owner.imagery.show) return true;
      collection.remove(imagery, true);
      return false;
    });

    // Enforce stacking order: basemap at 0, then the stack from bottom to top.
    const bottomUp = [...renderable]
      .reverse()
      .map((entry) => registry.get(entry.layer.id)?.imagery)
      .filter((imagery): imagery is ImageryLayer => Boolean(imagery));
    const offset = basemapLayerRef.current && collection.contains(basemapLayerRef.current) ? 1 : 0;
    bottomUp.forEach((imagery, i) => {
      const target = offset + i;
      let index = collection.indexOf(imagery);
      while (index > target) {
        collection.lower(imagery);
        index -= 1;
      }
      while (index < target) {
        collection.raise(imagery);
        index += 1;
      }
    });
    // Each retiring layer sits right under its replacement, so it never covers other layers.
    for (const { imagery, replacement } of retiringRef.current) {
      while (collection.indexOf(imagery) > collection.indexOf(replacement)) {
        collection.lower(imagery);
      }
      while (collection.indexOf(imagery) < collection.indexOf(replacement) - 1) {
        collection.raise(imagery);
      }
    }
    // Opacity, visibility and order changes do not trigger a frame by themselves.
    viewer.scene.requestRender();
  }, [layers, apiBaseUrl, mockMode, colormapsVersion, flushRetiring]);

  useEffect(() => {
    const viewer = viewerRef.current;
    const bounds = flyTarget?.layer.bounds_wgs84;
    if (!viewer || viewer.isDestroyed() || !bounds) return;
    const [west, south, east, north] = bounds;
    const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    viewer.camera.flyTo({
      destination: Rectangle.fromDegrees(west, south, east, north),
      duration: reduceMotion ? 0 : 1.2,
    });
  }, [flyTarget]);

  return (
    <div className={styles.root}>
      <div ref={containerRef} className={styles.canvas} />

      <label className={styles.basemap}>
        <span className={ui.hint}>Подложка</span>
        <select
          className={ui.select}
          value={basemap}
          onChange={(e) => setBasemap(e.target.value as BasemapId)}
        >
          {BASEMAPS.map((item) => (
            <option key={item.id} value={item.id}>
              {item.label}
            </option>
          ))}
        </select>
      </label>

      {mockMode && <span className={styles.mockBadge}>Демо: тайлы нарисованы в браузере</span>}

      <div className={styles.statusStack}>
        {Object.entries(tileErrors).map(([id, count]) => {
          const name = layers.find((entry) => entry.layer.id === id)?.layer.name ?? id;
          return (
            <div key={id} className={styles.tileError} role="status">
              <span>
                «{name}»: сервер не отдал {formatNumber(count)} {pluralTiles(count)}. Часть слоя
                может быть пустой. Проверьте, что бэкенд работает, или измените настройки
                отображения.
              </span>
              <button
                type="button"
                className={ui.iconBtn}
                aria-label="Скрыть предупреждение"
                onClick={() => setTileErrorCount(id, null)}
              >
                ×
              </button>
            </div>
          );
        })}
        {tilesLoading && <span className={styles.tilesBadge}>Загружаю тайлы…</span>}
      </div>

      {hud && <PointHud hud={hud} onClose={closeHud} />}
    </div>
  );
}

/** `b3` from the API becomes "Канал 3". */
function bandName(key: string): string {
  const match = /^b(\d+)$/.exec(key);
  return match ? `Канал ${match[1]}` : key;
}

function PointHud({ hud, onClose }: { hud: HudState; onClose: () => void }) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const category = hud.result?.category_label
    ? hud.layer?.categories?.find((c) => c.label === hud.result?.category_label)
    : undefined;
  const bandEntries = Object.entries(hud.result?.band_values ?? {});

  return (
    <aside className={styles.hud} aria-label="Значение в точке" aria-live="polite">
      <div className={styles.hudHeader}>
        <span className={styles.hudTitle}>Значение в точке</span>
        <button type="button" className={ui.iconBtn} aria-label="Закрыть" onClick={onClose}>
          ×
        </button>
      </div>
      <p className={`${styles.coords} tabular`}>{formatCoordinates(hud.lat, hud.lon)}</p>
      {hud.layer && (
        <p className={styles.hudLayer} title={hud.layer.name}>
          {hud.layer.name}
        </p>
      )}
      {hud.loading && <p className={ui.hint}>Запрашиваю значение…</p>}
      {hud.error && <p className={ui.errorText}>{hud.error}</p>}
      {hud.result && (
        <dl className={styles.values}>
          {bandEntries.map(([band, value]) => (
            <div key={band} className={styles.valueRow}>
              <dt>{bandName(band)}</dt>
              <dd className="tabular">{value === null ? "нет данных" : formatNumber(value, 4)}</dd>
            </div>
          ))}
          {hud.result.expression_value !== null && (
            <div className={styles.valueRow}>
              <dt>Индекс</dt>
              <dd className="tabular">{formatNumber(hud.result.expression_value, 4)}</dd>
            </div>
          )}
          {hud.result.category_label && (
            <div className={styles.valueRow}>
              <dt>Класс</dt>
              <dd>
                {category && (
                  <span
                    className={styles.swatch}
                    style={{ background: category.color_hex }}
                    aria-hidden="true"
                  />
                )}
                {hud.result.category_label}
              </dd>
            </div>
          )}
        </dl>
      )}
    </aside>
  );
}
