import { useCallback, useEffect, useRef, useState } from "react";
import {
  BoundingSphere,
  Cartesian2,
  Cartesian3,
  Cartographic,
  Color,
  CustomHeightmapTerrainProvider,
  EllipsoidTerrainProvider,
  type Entity,
  HeadingPitchRange,
  LabelStyle,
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
  VerticalOrigin,
  Viewer,
  WebMercatorTilingScheme,
  type ImageryProvider,
} from "cesium";
import "cesium/Build/Cesium/Widgets/widgets.css";

import { apiClient, describeError, isAbortError } from "../api/client";
import type { LayerDetail, PointQueryResponse, RenderParams } from "../types/api";
import { formatCoordinates, formatNumber, pluralTiles } from "../utils/format";
import { boundsContain } from "../utils/geo";
import { observeTileResources, perfStore } from "../utils/perf";
import { HEIGHTMAP_SIZE, makeHeightCallback, mockHeights, terrainBase } from "../utils/terrain";
import { renderMockTile } from "../utils/mockTiles";
import { buildTileUrlTemplate } from "../utils/tileUrl";
import styles from "./GlobeViewer.module.css";
import ui from "./ui.module.css";

export interface GlobeLayerState {
  layer: LayerDetail;
  visible: boolean;
  opacity: number;
  params: RenderParams;
  /** Loaded from demo data: tiles are painted in the browser, never requested from the server. */
  mock: boolean;
}

export interface FlyTarget {
  layer: LayerDetail;
  /** Increments on every request so flying to the same layer twice still triggers. */
  seq: number;
}

/** A footprint frame on the globe: the selected layer, or a layer with no valid pixels. */
export interface GlobeOutline {
  id: string;
  bounds: [number, number, number, number];
  /** The file holds only NoData: the frame is all there is to show, so it gets a caption. */
  empty: boolean;
}

/** A DEM shown as the globe surface. */
export interface GlobeTerrain {
  layer: LayerDetail;
  exaggeration: number;
  /** Demo data: heights are drawn in the browser instead of fetched. */
  mock: boolean;
}

interface GlobeViewerProps {
  /** Ordered stack: index 0 is drawn on top. */
  layers: GlobeLayerState[];
  flyTarget: FlyTarget | null;
  apiBaseUrl?: string;
  mockMode: boolean;
  colormaps: Record<string, string[]>;
  outlines?: GlobeOutline[];
  terrain?: GlobeTerrain | null;
}

type BasemapId = "osm" | "topo" | "osm-dim";

/** Failed tile counts are pushed to React at most this often, not once per tile. */
const TILE_ERROR_FLUSH_MS = 300;

/** A replaced layer stays under its successor until the tile queue drains, at most this long. */
const RETIRE_FALLBACK_MS = 4000;

const OSM_CREDIT = "© участники OpenStreetMap";

const createOsm = () =>
  new OpenStreetMapImageryProvider({
    url: "https://tile.openstreetmap.org/",
    maximumLevel: 19,
    credit: OSM_CREDIT,
  });

/**
 * Only basemaps that need no API key (Carto now answers "API KEY REQUIRED" tiles). The dark
 * variant is OSM dimmed by Cesium itself, so the dark theme does not depend on another server.
 */
const BASEMAPS: Array<{
  id: BasemapId;
  label: string;
  create: () => ImageryProvider;
  options?: ConstructorParameters<typeof ImageryLayer>[1];
}> = [
  { id: "osm", label: "OpenStreetMap", create: createOsm },
  {
    id: "topo",
    label: "Топографическая",
    create: () =>
      new UrlTemplateImageryProvider({
        url: "https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png",
        subdomains: ["a", "b", "c"],
        maximumLevel: 17,
        credit: `${OSM_CREDIT}, SRTM © OpenTopoMap (CC-BY-SA)`,
      }),
  },
  {
    id: "osm-dim",
    label: "OpenStreetMap, приглушённая",
    create: createOsm,
    options: { brightness: 0.45, contrast: 1.2, saturation: 0.25, gamma: 1.1 },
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

/**
 * Manual TOWGS84 changes the pixels behind the same tile URL: tag the URL with the parameters
 * so neither the browser cache nor Cesium serves tiles placed with the old datum.
 */
function withDatumVersion(url: string, layer: LayerDetail): string {
  const shift = layer.datum_shift;
  if (shift?.source !== "user" || !shift.towgs84) return url;
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}datum=${encodeURIComponent(shift.towgs84.join(","))}`;
}

function containsPoint(layer: LayerDetail, lon: number, lat: number): boolean {
  return layer.bounds_wgs84 !== null && boundsContain(layer.bounds_wgs84, lon, lat);
}

/** Esc typed into a form field belongs to that field, not to the overlays. */
function isTypingTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable || ["INPUT", "SELECT", "TEXTAREA"].includes(target.tagName))
  );
}

function createLayerProvider(
  { layer, params, mock }: GlobeLayerState,
  tileUrl: string,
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
  if (mock) {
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
  outlines = [],
  terrain = null,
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
  /** Warnings the user closed: they stay closed until the layer gets new render parameters. */
  const dismissedTileErrorsRef = useRef<Set<string>>(new Set());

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
    // With relief on, the click hits the terrain surface, not the ellipsoid under it.
    const ray = terrainRef.current ? viewer.camera.getPickRay(position) : undefined;
    const cartesian =
      (ray && viewer.scene.globe.pick(ray, viewer.scene)) ??
      viewer.camera.pickEllipsoid(position, viewer.scene.globe.ellipsoid);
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
        if (seq === querySeqRef.current && !isAbortError(err)) {
          const message = describeError(err, "Не удалось получить значение в точке");
          setHud((prev) => prev && { ...prev, loading: false, error: message });
        }
      });
  };

  /** Keyboard route to the point query: Enter asks for the value under the screen center. */
  const onGlobeKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    if (event.target !== event.currentTarget) return;
    const canvas = viewerRef.current?.scene.canvas;
    if (!canvas) return;
    event.preventDefault();
    handleClickRef.current(new Cartesian2(canvas.clientWidth / 2, canvas.clientHeight / 2));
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
    viewer.scene.backgroundColor = Color.fromCssColorString("#000000");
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
    // The engine logo is an image link without alt text: a screen reader would read nothing.
    // It appears with the first frame, not with the viewer.
    const removeLogoLabel = viewer.scene.postRender.addEventListener(() => {
      const logo = viewer.bottomContainer.querySelector(".cesium-credit-logoContainer a");
      if (!logo) return;
      logo.setAttribute("aria-label", "CesiumJS, движок глобуса");
      removeLogoLabel();
    });

    // Performance overlay: frames actually drawn and tile downloads, measured by the browser.
    const removeFrameCounter = viewer.scene.postRender.addEventListener(() =>
      perfStore.recordFrame(performance.now()),
    );
    const stopObservingTiles = observeTileResources();

    const handler = new ScreenSpaceEventHandler(viewer.scene.canvas);
    handler.setInputAction(
      (click: ScreenSpaceEventHandler.PositionedEvent) => handleClickRef.current(click.position),
      ScreenSpaceEventType.LEFT_CLICK,
    );

    const registry = imageryMapRef.current;
    return () => {
      // The answer would land in an unmounted component: let the server stop reading.
      pointAbortRef.current?.abort();
      pointAbortRef.current = null;
      if (tileErrorTimerRef.current !== null) window.clearTimeout(tileErrorTimerRef.current);
      tileErrorTimerRef.current = null;
      if (retireTimerRef.current !== null) window.clearTimeout(retireTimerRef.current);
      retireTimerRef.current = null;
      retiringRef.current = [];
      removeProgressListener();
      removeLogoLabel();
      removeFrameCounter();
      stopObservingTiles();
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
    const imagery = new ImageryLayer(config.create(), config.options);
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
      const tileUrl = withDatumVersion(buildTileUrlTemplate(layer.id, params, apiBaseUrl), layer);
      // New bounds (a datum shift moved the layer) need a new provider rectangle too.
      const boundsKey = (layer.bounds_wgs84 ?? []).join(",");
      const key = entry.mock
        ? `mock|${tileUrl}|${colormapsVersion}|${boundsKey}`
        : `${tileUrl}|${boundsKey}`;
      const current = registry.get(layer.id);

      if (current && current.key === key) {
        current.imagery.show = visible;
        current.imagery.alpha = opacity;
        continue;
      }
      // Hidden layers are created lazily on first show, so they do not request tiles.
      if (!current && !visible) continue;

      const categorical = layer.raster_kind === "categorical";
      const imagery = new ImageryLayer(createLayerProvider(entry, tileUrl, colormapsRef), {
        alpha: opacity,
        show: visible,
        ...(categorical && {
          magnificationFilter: TextureMagnificationFilter.NEAREST,
          minificationFilter: TextureMinificationFilter.NEAREST,
        }),
      });
      collection.add(imagery);
      registry.set(layer.id, { imagery, key });
      if (visible) perfStore.markLayerShown(layer.id, performance.now());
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
      dismissedTileErrorsRef.current.delete(layer.id);
      let failed = 0;
      imagery.imageryProvider.errorEvent.addEventListener(() => {
        // Late answers for a replaced or removed layer must not resurrect its warning.
        if (registry.get(layer.id)?.imagery !== imagery) return;
        if (dismissedTileErrorsRef.current.has(layer.id)) return;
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
  }, [layers, apiBaseUrl, colormapsVersion, flushRetiring]);

  const terrainRef = useRef(terrain);
  terrainRef.current = terrain;
  const terrainKey = terrain
    ? `${terrain.layer.id}|${(terrain.layer.bounds_wgs84 ?? []).join(",")}|${terrain.mock}`
    : "";
  useEffect(() => {
    const viewer = viewerRef.current;
    const current = terrainRef.current;
    if (!viewer || viewer.isDestroyed() || !current?.layer.bounds_wgs84) return;
    const { layer, mock } = current;
    const bounds = layer.bounds_wgs84 as [number, number, number, number];
    const tilingScheme = new WebMercatorTilingScheme();
    const tileRect = (x: number, y: number, level: number): [number, number, number, number] => {
      const r = tilingScheme.tileXYToRectangle(x, y, level);
      return [
        CesiumMath.toDegrees(r.west),
        CesiumMath.toDegrees(r.south),
        CesiumMath.toDegrees(r.east),
        CesiumMath.toDegrees(r.north),
      ];
    };
    let warned = false;
    const base = terrainBase(layer);
    viewer.terrainProvider = new CustomHeightmapTerrainProvider({
      width: HEIGHTMAP_SIZE,
      height: HEIGHTMAP_SIZE,
      tilingScheme,
      callback: makeHeightCallback({
        bounds,
        base,
        tileRect,
        fetchHeights: mock
          ? async (level, x, y) => mockHeights(tileRect(x, y, level), layer)
          : async (level, x, y) => {
              const url = `${apiBaseUrl.replace(/\/+$/, "")}/tiles/${encodeURIComponent(
                layer.id,
              )}/terrain/${level}/${x}/${y}.f32`;
              const response = await fetch(url);
              if (!response.ok) throw new Error(`HTTP ${response.status}`);
              return new Float32Array(await response.arrayBuffer());
            },
        onError: (error) => {
          // One line per layer is enough: the failed tiles stay flat, the globe keeps working.
          if (!warned) console.warn(`Relief tiles of ${layer.name} failed`, error);
          warned = true;
        },
      }),
    });

    // Look at the relief from the side: straight down a DEM looks like a flat picture.
    const [west, south, east, north] = bounds;
    const radius = Math.max(
      Cartesian3.distance(
        Cartesian3.fromDegrees(west, south),
        Cartesian3.fromDegrees(east, north),
      ) / 2,
      50,
    );
    const stat = layer.bands_stats[0];
    const relief = stat ? Math.max(0, stat.max - base) * current.exaggeration : 0;
    const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    viewer.camera.flyToBoundingSphere(
      new BoundingSphere(
        Cartesian3.fromDegrees((west + east) / 2, (south + north) / 2, relief / 2),
        radius,
      ),
      {
        offset: new HeadingPitchRange(0, CesiumMath.toRadians(-35), radius * 2.4),
        duration: reduceMotion ? 0 : 1.6,
      },
    );
    viewer.scene.requestRender();
    return () => {
      if (viewer.isDestroyed()) return;
      viewer.terrainProvider = new EllipsoidTerrainProvider();
      viewer.scene.verticalExaggeration = 1;
      viewer.scene.requestRender();
    };
  }, [terrainKey, apiBaseUrl]);

  const exaggeration = terrain?.exaggeration ?? 1;
  useEffect(() => {
    const viewer = viewerRef.current;
    if (!viewer || viewer.isDestroyed() || !terrainKey) return;
    viewer.scene.verticalExaggeration = exaggeration;
    viewer.scene.requestRender();
  }, [exaggeration, terrainKey]);

  const outlineKey = outlines
    .map((o) => `${o.id}:${o.empty ? 1 : 0}:${o.bounds.join(",")}`)
    .join("|");
  const outlinesRef = useRef(outlines);
  outlinesRef.current = outlines;
  useEffect(() => {
    const viewer = viewerRef.current;
    if (!viewer || viewer.isDestroyed()) return;
    const added: Entity[] = [];
    for (const { bounds, empty } of outlinesRef.current) {
      const [west, south, east, north] = bounds;
      const color = Color.fromCssColorString(empty ? "#e0452b" : "#f26b1d");
      added.push(
        viewer.entities.add({
          polyline: {
            positions: Cartesian3.fromDegreesArray([
              west,
              south,
              east,
              south,
              east,
              north,
              west,
              north,
              west,
              south,
            ]),
            width: empty ? 3 : 2,
            material: color,
            clampToGround: true,
          },
        }),
      );
      if (empty) {
        added.push(
          viewer.entities.add({
            position: Cartesian3.fromDegrees((west + east) / 2, (south + north) / 2),
            label: {
              text: "Нет данных: только экстент",
              font: "600 14px Golos Text Variable, sans-serif",
              fillColor: Color.WHITE,
              outlineColor: Color.BLACK,
              outlineWidth: 3,
              style: LabelStyle.FILL_AND_OUTLINE,
              verticalOrigin: VerticalOrigin.BOTTOM,
              pixelOffset: new Cartesian2(0, -10),
              disableDepthTestDistance: Number.POSITIVE_INFINITY,
            },
          }),
        );
      }
    }
    viewer.scene.requestRender();
    return () => {
      if (viewer.isDestroyed()) return;
      for (const entity of added) viewer.entities.remove(entity);
      viewer.scene.requestRender();
    };
  }, [outlineKey]);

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
      <div
        ref={containerRef}
        className={styles.canvas}
        tabIndex={0}
        role="application"
        aria-label="3D-глобус. Enter: значение в точке в центре экрана"
        onKeyDown={onGlobeKeyDown}
      />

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
                onClick={() => {
                  dismissedTileErrorsRef.current.add(id);
                  setTileErrorCount(id, null);
                }}
              >
                ×
              </button>
            </div>
          );
        })}
        {tilesLoading && <span className={styles.tilesBadge}>Загружаю тайлы…</span>}
      </div>

      {hud && <PointHud hud={hud} onClose={closeHud} returnFocus={containerRef} />}
    </div>
  );
}

/** `b3` from the API becomes "Канал 3". */
function bandName(key: string): string {
  const match = /^b(\d+)$/.exec(key);
  return match ? `Канал ${match[1]}` : key;
}

function PointHud({
  hud,
  onClose,
  returnFocus,
}: {
  hud: HudState;
  onClose: () => void;
  returnFocus: { current: HTMLElement | null };
}) {
  const rootRef = useRef<HTMLElement | null>(null);
  // Closing from the keyboard must not drop focus onto <body>: go back to the globe.
  const close = useCallback(() => {
    const root = rootRef.current;
    const focusInside = root !== null && root.contains(document.activeElement);
    onClose();
    if (focusInside) returnFocus.current?.focus({ preventScroll: true });
  }, [onClose, returnFocus]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !isTypingTarget(event.target)) close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [close]);

  const category = hud.result?.category_label
    ? hud.layer?.categories?.find((c) => c.label === hud.result?.category_label)
    : undefined;
  const bandEntries = Object.entries(hud.result?.band_values ?? {});

  return (
    <aside ref={rootRef} className={styles.hud} aria-label="Значение в точке" aria-live="polite">
      <div className={styles.hudHeader}>
        <span className={styles.hudTitle}>Значение в точке</span>
        <button type="button" className={ui.iconBtn} aria-label="Закрыть" onClick={close}>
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
