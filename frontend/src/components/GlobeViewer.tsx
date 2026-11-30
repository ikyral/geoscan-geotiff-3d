import { useEffect, useRef, useState } from "react";
import {
  Cartesian2,
  Cartographic,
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
import { formatNumber } from "../utils/format";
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

const CARTO_CREDIT = "© OpenStreetMap contributors © CARTO";

const BASEMAPS: Array<{ id: BasemapId; label: string; create: () => ImageryProvider }> = [
  {
    id: "osm",
    label: "OpenStreetMap",
    create: () =>
      new OpenStreetMapImageryProvider({
        url: "https://tile.openstreetmap.org/",
        maximumLevel: 19,
      }),
  },
  {
    id: "carto-light",
    label: "Carto Positron Light",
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
    label: "Carto Dark",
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
  const [basemap, setBasemap] = useState<BasemapId>("osm");
  const [hud, setHud] = useState<HudState | null>(null);

  useEffect(() => {
    layersRef.current = layers;
    colormapsRef.current = colormaps;
  });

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
    if (!target) {
      setHud({
        lon,
        lat,
        layer: null,
        loading: false,
        result: null,
        error: active.length ? "Точка вне экстента активных слоёв" : "Нет активных слоёв",
      });
      return;
    }

    setHud({ lon, lat, layer: target.layer, loading: true, result: null, error: null });
    apiClient
      .queryPoint(target.layer.id, lon, lat, target.params.expression ?? undefined)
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
    });
    viewerRef.current = viewer;

    const handler = new ScreenSpaceEventHandler(viewer.scene.canvas);
    handler.setInputAction(
      (click: ScreenSpaceEventHandler.PositionedEvent) => handleClickRef.current(click.position),
      ScreenSpaceEventType.LEFT_CLICK,
    );

    const registry = imageryMapRef.current;
    return () => {
      handler.destroy();
      registry.clear();
      basemapLayerRef.current = null;
      if (!viewer.isDestroyed()) viewer.destroy();
      viewerRef.current = null;
    };
  }, []);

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
  }, [basemap]);

  const colormapsVersion = Object.keys(colormaps).join(",");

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
      if (current) collection.remove(current.imagery, true);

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
    }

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
  }, [layers, apiBaseUrl, mockMode, colormapsVersion]);

  useEffect(() => {
    const viewer = viewerRef.current;
    const bounds = flyTarget?.layer.bounds_wgs84;
    if (!viewer || viewer.isDestroyed() || !bounds) return;
    const [west, south, east, north] = bounds;
    viewer.camera.flyTo({
      destination: Rectangle.fromDegrees(west, south, east, north),
      duration: 1.2,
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

      {mockMode && <span className={styles.mockBadge}>Mock-тайлы</span>}

      {hud && <PointHud hud={hud} onClose={() => setHud(null)} />}
    </div>
  );
}

function PointHud({ hud, onClose }: { hud: HudState; onClose: () => void }) {
  const category = hud.result?.category_label
    ? hud.layer?.categories?.find((c) => c.label === hud.result?.category_label)
    : undefined;
  const bandEntries = Object.entries(hud.result?.band_values ?? {});

  return (
    <aside className={styles.hud} aria-label="Значение в точке" aria-live="polite">
      <div className={styles.hudHeader}>
        <span className={ui.subTitle}>Значение в точке</span>
        <button type="button" className={ui.iconBtn} aria-label="Закрыть" onClick={onClose}>
          ×
        </button>
      </div>
      <p className={`${styles.coords} tabular`}>
        {hud.lat.toFixed(6)}°, {hud.lon.toFixed(6)}°
      </p>
      {hud.layer && (
        <p className={styles.hudLayer} title={hud.layer.name}>
          {hud.layer.name}
        </p>
      )}
      {hud.loading && <p className={ui.hint}>Запрос…</p>}
      {hud.error && <p className={ui.errorText}>{hud.error}</p>}
      {hud.result && (
        <dl className={styles.values}>
          {bandEntries.map(([band, value]) => (
            <div key={band} className={styles.valueRow}>
              <dt>{band}</dt>
              <dd className="tabular">{value === null ? "NoData" : formatNumber(value, 4)}</dd>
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
