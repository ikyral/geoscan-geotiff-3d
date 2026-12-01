import { memo, useCallback, useEffect, useRef, useState } from "react";
import {
  BoundingSphere,
  Cartesian2,
  Cartesian3,
  Cartographic,
  Color,
  EllipsoidTerrainProvider,
  type Entity,
  HeadingPitchRange,
  LabelStyle,
  ImageryLayer,
  OpenStreetMapImageryProvider,
  Math as CesiumMath,
  NeverTileDiscardPolicy,
  Rectangle,
  RequestScheduler,
  Resource,
  ScreenSpaceEventHandler,
  ScreenSpaceEventType,
  ShadowMode,
  TextureMagnificationFilter,
  TextureMinificationFilter,
  UrlTemplateImageryProvider,
  VerticalOrigin,
  Viewer,
  type ImageryProvider,
} from "cesium";
import "cesium/Build/Cesium/Widgets/widgets.css";

import { apiClient, describeError, isAbortError } from "../api/client";
import type { LayerDetail, LayerSummary, PointQueryResponse, RenderParams } from "../types/api";
import {
  computeDemElevationStats,
  computeLayerCameraFraming,
  DEFAULT_TERRAIN_TILE_SIZE,
  DemTerrainProvider,
  GLOBAL_TERRAIN_ID,
  hasValidElevationData,
  isTerrainCapable,
  LOCAL_DEM_NODATA_SENTINEL,
  splitLonIntervals,
} from "../utils/demTerrainProvider";
import { formatCoordinates, formatNumber, pluralTiles } from "../utils/format";
import { TerrariumTileSource } from "../utils/globalTerrainSource";
import {
  createMockGlobalTerrainSource,
  renderMockTerrainTile,
  renderMockTile,
} from "../utils/mockTiles";
import type { Theme } from "../utils/theme";
import { buildTerrainTileUrlTemplate, buildTileUrlTemplate } from "../utils/tileUrl";
import {
  collectLocalDemPreloadUrls,
  computePreloadLevels,
  estimateGeoLevelForRect,
  preloadLocalDemTiles,
} from "../utils/terrainPreloader";
import type { DegreeRectangle } from "../utils/mockTiles";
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
  oblique?: boolean;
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
  /** Picks the default basemap: OSM for light, dimmed OSM for dark. */
  theme?: Theme;
  globalTerrain?: boolean;
  terrainLayerId?: string | null;
  terrainLayer?: LayerDetail | null;
  terrainCandidates?: LayerSummary[];
  terrainExaggeration?: number;
  onSelectTerrain?: (id: string | null) => void;
  onTerrainExaggerationChange?: (value: number) => void;
}

type BasemapId = "esri-satellite" | "osm" | "topo" | "osm-dim";

/** Failed tile counts are pushed to React at most this often, not once per tile. */
const TILE_ERROR_FLUSH_MS = 300;

/** A replaced layer stays under its successor until the tile queue drains, at most this long. */
const RETIRE_FALLBACK_MS = 4000;

/** Debounce before background 3D terrain preloading starts when flat globe is active. */
const PRELOAD_DEBOUNCE_MS = 400;

const OSM_CREDIT = "© участники OpenStreetMap";
const ESRI_CREDIT = "Esri, Maxar, Earthstar Geographics";

const createOsm = () =>
  new OpenStreetMapImageryProvider({
    url: "https://tile.openstreetmap.org/",
    maximumLevel: 19,
    credit: OSM_CREDIT,
  });

/**
 * Only basemaps that need no API key: checked on 2026-12-01, Carto (light_all, dark_all) answers
 * HTTP 200 with an "API KEY REQUIRED" placeholder tile. The dark variant is OSM dimmed by Cesium
 * itself, so the dark theme does not depend on another server.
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
  {
    id: "esri-satellite",
    label: "Спутник (Esri)",
    create: () =>
      new UrlTemplateImageryProvider({
        url: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
        maximumLevel: 19,
        credit: ESRI_CREDIT,
        hasAlphaChannel: false,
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

interface FlyClearanceGuard {
  centerCarto: Cartographic;
  rect: Rectangle;
  range: number;
  headingRad: number;
  pitchRad: number;
  appliedSurfaceHeight: number;
  minClearanceM: number;
  flightFinished: boolean;
  active: boolean;
}

function containsPoint(layer: LayerDetail, lon: number, lat: number): boolean {
  if (!layer.bounds_wgs84) return false;
  const [west, south, east, north] = layer.bounds_wgs84;
  if (lat < south || lat > north) return false;
  return splitLonIntervals(west, east).some(([w, e]) => lon >= w && lon <= e);
}

function boundsOverlap(
  a: [number, number, number, number],
  b: [number, number, number, number],
): boolean {
  if (a[3] < b[1] || a[1] > b[3]) return false;
  const aIntervals = splitLonIntervals(a[0], a[2]);
  const bIntervals = splitLonIntervals(b[0], b[2]);
  return aIntervals.some(([aw, ae]) => bIntervals.some(([bw, be]) => ae >= bw && aw <= be));
}

function parseNodata(nodata: number | string | null | undefined): number | null {
  if (typeof nodata === "number") return Number.isFinite(nodata) ? nodata : null;
  if (typeof nodata === "string" && nodata.trim() !== "") {
    const parsed = Number(nodata);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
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
  // Demo tiles are painted in the browser: no content negotiation for them.
  const url =
    !mock && layer.raster_kind !== "categorical"
      ? new Resource({
          url: tileUrl,
          headers: { Accept: "image/webp,image/png,*/*" },
        })
      : tileUrl;
  const provider = new UrlTemplateImageryProvider({
    url,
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

export const GlobeViewer = memo(function GlobeViewer({
  layers,
  flyTarget,
  apiBaseUrl = "",
  mockMode,
  colormaps,
  outlines = [],
  theme = "light",
  globalTerrain = false,
  terrainLayerId,
  terrainLayer = null,
  terrainCandidates = [],
  terrainExaggeration = 1,
  onSelectTerrain,
  onTerrainExaggerationChange,
}: GlobeViewerProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const viewerRef = useRef<Viewer | null>(null);
  const basemapLayerRef = useRef<ImageryLayer | null>(null);
  const imageryMapRef = useRef<Map<string, { imagery: ImageryLayer; key: string }>>(new Map());
  const layersRef = useRef(layers);
  const colormapsRef = useRef(colormaps);
  const globalTerrainRef = useRef(globalTerrain);
  const terrainLayerRef = useRef(terrainLayer);
  const terrainExaggerationRef = useRef(terrainExaggeration);
  const apiBaseUrlRef = useRef(apiBaseUrl);
  const mockModeRef = useRef(mockMode);
  const terrainCandidatesRef = useRef(terrainCandidates);
  const terrariumSourceRef = useRef<TerrariumTileSource | null>(null);
  const terrainProviderRef = useRef<DemTerrainProvider | null>(null);
  const localDemCacheRef = useRef<Map<string, Float32Array>>(new Map());
  const preloadAbortRef = useRef<AbortController | null>(null);
  const preloadTimerRef = useRef<number | null>(null);
  const tilesLoadingRef = useRef(false);
  const activeFlyGuardRef = useRef<FlyClearanceGuard | null>(null);
  const terrainLiftPendingRef = useRef(false);
  const tileReadyRafRef = useRef<number | null>(null);
  const flySeqRef = useRef(0);
  const querySeqRef = useRef(0);
  const pointAbortRef = useRef<AbortController | null>(null);
  /** Old imagery kept under its replacement so a style change does not blank the layer. */
  const retiringRef = useRef<Array<{ imagery: ImageryLayer; replacement: ImageryLayer }>>([]);
  const retireTimerRef = useRef<number | null>(null);
  // Only an explicit pick of the viewer is kept: a theme change moves just the default.
  const [manualBasemap, setManualBasemap] = useState<BasemapId | null>(null);
  const basemap: BasemapId = manualBasemap ?? (theme === "dark" ? "osm-dim" : "osm");
  const [isOblique, setIsOblique] = useState(false);
  const [hud, setHud] = useState<HudState | null>(null);
  // A boolean, not the queue length: React then skips the per-frame updates while tiles load.
  const [tilesLoading, setTilesLoading] = useState(false);
  const [tileErrors, setTileErrors] = useState<Record<string, number>>({});
  const tileErrorCountsRef = useRef<Record<string, number>>({});
  const tileErrorTimerRef = useRef<number | null>(null);
  /** Warnings the user closed: they stay closed until the layer gets new render parameters. */
  const dismissedTileErrorsRef = useRef<Set<string>>(new Set());
  const unmountedRef = useRef(false);

  const setTileErrorCount = (id: string, count: number | null) => {
    const counts = { ...tileErrorCountsRef.current };
    if (count === null) delete counts[id];
    else counts[id] = count;
    tileErrorCountsRef.current = counts;
    if (unmountedRef.current || tileErrorTimerRef.current !== null) return;
    tileErrorTimerRef.current = window.setTimeout(() => {
      tileErrorTimerRef.current = null;
      if (!unmountedRef.current) setTileErrors(tileErrorCountsRef.current);
    }, TILE_ERROR_FLUSH_MS);
  };
  const setTileErrorCountRef = useRef(setTileErrorCount);
  setTileErrorCountRef.current = setTileErrorCount;

  useEffect(() => {
    layersRef.current = layers;
    colormapsRef.current = colormaps;
    globalTerrainRef.current = globalTerrain;
    terrainLayerRef.current = terrainLayer;
    terrainExaggerationRef.current = terrainExaggeration;
    apiBaseUrlRef.current = apiBaseUrl;
    mockModeRef.current = mockMode;
    terrainCandidatesRef.current = terrainCandidates;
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

  const ensureTerrainClearance = useCallback(() => {
    const viewer = viewerRef.current;
    if (!viewer || viewer.isDestroyed()) return;
    const exaggeration = terrainExaggerationRef.current;
    const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const guard = activeFlyGuardRef.current;

    if (guard?.active && guard.flightFinished) {
      const actualGroundH = viewer.scene.globe.getHeight(guard.centerCarto);
      if (
        actualGroundH !== undefined &&
        Number.isFinite(actualGroundH) &&
        Math.abs(actualGroundH) > 1
      ) {
        const targetSurfaceH = actualGroundH * exaggeration;
        const camCarto = viewer.camera.positionCartographic;
        const camGroundH = viewer.scene.globe.getHeight(camCarto);
        const camTooClose =
          camGroundH !== undefined &&
          Number.isFinite(camGroundH) &&
          Math.abs(camGroundH) > 1 &&
          camCarto.height < camGroundH * exaggeration + guard.minClearanceM * 0.6;

        if (targetSurfaceH > guard.appliedSurfaceHeight + 80 || camTooClose) {
          guard.active = false;
          terrainLiftPendingRef.current = false;
          const sphere = BoundingSphere.fromRectangle3D(
            guard.rect,
            viewer.scene.globe.ellipsoid,
            targetSurfaceH,
          );
          viewer.camera.flyToBoundingSphere(sphere, {
            offset: new HeadingPitchRange(guard.headingRad, guard.pitchRad, guard.range),
            duration: reduceMotion ? 0 : 0.45,
          });
          viewer.scene.requestRender();
          return;
        }
        guard.active = false;
      }
    }

    if (terrainLiftPendingRef.current && (globalTerrainRef.current || terrainLayerRef.current)) {
      const camCarto = viewer.camera.positionCartographic;
      const camGroundH = viewer.scene.globe.getHeight(camCarto);
      if (camGroundH !== undefined && Number.isFinite(camGroundH) && Math.abs(camGroundH) > 1) {
        terrainLiftPendingRef.current = false;
        const scaledGround = camGroundH * exaggeration;
        if (camCarto.height < scaledGround + 300) {
          viewer.camera.flyTo({
            destination: Cartesian3.fromRadians(
              camCarto.longitude,
              camCarto.latitude,
              scaledGround + 600,
              viewer.scene.globe.ellipsoid,
            ),
            orientation: {
              heading: viewer.camera.heading,
              pitch: viewer.camera.pitch,
              roll: viewer.camera.roll,
            },
            duration: reduceMotion ? 0 : 0.45,
          });
          viewer.scene.requestRender();
        }
      }
    }
  }, []);

  const handleClickRef = useRef<(position: Cartesian2) => void>(() => undefined);
  handleClickRef.current = (position: Cartesian2) => {
    const viewer = viewerRef.current;
    if (!viewer || viewer.isDestroyed()) return;
    const ray = viewer.camera.getPickRay(position);
    const cartesian =
      (ray ? viewer.scene.globe.pick(ray, viewer.scene) : undefined) ??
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
    const setHostLimit = (urlOrOrigin: string) => {
      try {
        const parsed = new URL(urlOrOrigin, window.location.href);
        const port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
        RequestScheduler.requestsByServer[parsed.host] = 6;
        RequestScheduler.requestsByServer[`${parsed.hostname}:${port}`] = 6;
      } catch {
        // Ignore malformed custom base URLs
      }
    };
    setHostLimit(window.location.href);
    if (apiBaseUrl) {
      setHostLimit(apiBaseUrl);
    }
  }, [apiBaseUrl]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    unmountedRef.current = false;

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
      skyAtmosphere: false,
      orderIndependentTranslucency: false,
      terrainShadows: ShadowMode.DISABLED,
      msaaSamples: 1,
    });
    viewerRef.current = viewer;
    viewer.scene.backgroundColor = Color.fromCssColorString("#000000");
    viewer.scene.globe.showGroundAtmosphere = false;
    viewer.scene.globe.maximumScreenSpaceError = 2.0;
    viewer.scene.globe.tileCacheSize = 256;
    viewer.scene.globe.preloadAncestors = true;
    viewer.scene.globe.loadingDescendantLimit = 20;
    const removeProgressListener = viewer.scene.globe.tileLoadProgressEvent.addEventListener(
      (queued: number) => {
        tilesLoadingRef.current = queued > 0;
        setTilesLoading(queued > 0);
        // The replacement layers have their tiles: the old ones underneath can go.
        if (queued === 0) flushRetiring();
      },
    );
    const removeCameraListener = viewer.camera.moveEnd.addEventListener(() => {
      setIsOblique(viewer.camera.pitch > CesiumMath.toRadians(-70));
      scheduleBackgroundPreloadRef.current();
    });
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

    const handler = new ScreenSpaceEventHandler(viewer.scene.canvas);
    handler.setInputAction(
      (click: ScreenSpaceEventHandler.PositionedEvent) => handleClickRef.current(click.position),
      ScreenSpaceEventType.LEFT_CLICK,
    );
    const cancelCameraGuard = () => {
      activeFlyGuardRef.current = null;
      terrainLiftPendingRef.current = false;
    };
    handler.setInputAction(cancelCameraGuard, ScreenSpaceEventType.LEFT_DOWN);
    handler.setInputAction(cancelCameraGuard, ScreenSpaceEventType.RIGHT_DOWN);
    handler.setInputAction(cancelCameraGuard, ScreenSpaceEventType.MIDDLE_DOWN);
    handler.setInputAction(cancelCameraGuard, ScreenSpaceEventType.WHEEL);
    handler.setInputAction(cancelCameraGuard, ScreenSpaceEventType.PINCH_START);

    const registry = imageryMapRef.current;
    const localDemCache = localDemCacheRef.current;
    return () => {
      // The answer would land in an unmounted component: let the server stop reading.
      unmountedRef.current = true;
      pointAbortRef.current?.abort();
      pointAbortRef.current = null;
      if (tileErrorTimerRef.current !== null) window.clearTimeout(tileErrorTimerRef.current);
      tileErrorTimerRef.current = null;
      if (retireTimerRef.current !== null) window.clearTimeout(retireTimerRef.current);
      retireTimerRef.current = null;
      if (tileReadyRafRef.current !== null) window.cancelAnimationFrame(tileReadyRafRef.current);
      tileReadyRafRef.current = null;
      if (preloadTimerRef.current !== null) window.clearTimeout(preloadTimerRef.current);
      preloadTimerRef.current = null;
      preloadAbortRef.current?.abort();
      preloadAbortRef.current = null;
      retiringRef.current = [];
      removeCameraListener();
      removeProgressListener();
      removeLogoLabel();
      handler.destroy();
      registry.clear();
      basemapLayerRef.current = null;
      terrariumSourceRef.current?.clear();
      terrariumSourceRef.current = null;
      localDemCache.clear();
      terrainProviderRef.current = null;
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
    let changed = false;

    const renderable = layers.filter(
      (entry) => entry.layer.status === "ready" && entry.layer.bounds_wgs84,
    );
    const renderableIds = new Set(renderable.map((entry) => entry.layer.id));

    for (const [id, entry] of registry.entries()) {
      if (!renderableIds.has(id)) {
        collection.remove(entry.imagery, true);
        registry.delete(id);
        setTileErrorCountRef.current(id, null);
        changed = true;
      }
    }

    for (const entry of renderable) {
      const { layer, visible, opacity, params } = entry;
      const tileUrl = buildTileUrlTemplate(layer.id, params, apiBaseUrl);
      // New bounds (the file was re-read after a rescan) need a new provider rectangle too.
      const boundsKey = (layer.bounds_wgs84 ?? []).join(",");
      const key = entry.mock
        ? `mock|${tileUrl}|${colormapsVersion}|${boundsKey}`
        : `${tileUrl}|${boundsKey}`;
      const current = registry.get(layer.id);

      if (current && current.key === key) {
        if (current.imagery.show !== visible) {
          current.imagery.show = visible;
          changed = true;
        }
        if (current.imagery.alpha !== opacity) {
          current.imagery.alpha = opacity;
          changed = true;
        }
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
      changed = true;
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
      changed = true;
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
        changed = true;
      }
      while (index < target) {
        collection.raise(imagery);
        index += 1;
        changed = true;
      }
    });
    // Each retiring layer sits right under its replacement, so it never covers other layers.
    for (const { imagery, replacement } of retiringRef.current) {
      while (collection.indexOf(imagery) > collection.indexOf(replacement)) {
        collection.lower(imagery);
        changed = true;
      }
      while (collection.indexOf(imagery) < collection.indexOf(replacement) - 1) {
        collection.raise(imagery);
        changed = true;
      }
    }
    // Opacity, visibility and order changes do not trigger a frame by themselves.
    if (changed) viewer.scene.requestRender();
  }, [layers, apiBaseUrl, mockMode, colormapsVersion, flushRetiring]);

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

  const cancelBackgroundPreload = useCallback(() => {
    if (preloadTimerRef.current !== null) {
      window.clearTimeout(preloadTimerRef.current);
      preloadTimerRef.current = null;
    }
    preloadAbortRef.current?.abort();
    preloadAbortRef.current = null;
    terrariumSourceRef.current?.cancelPreloads();
  }, []);

  const runBackgroundPreload = useCallback(() => {
    const viewer = viewerRef.current;
    if (!viewer || viewer.isDestroyed()) return;
    if (mockModeRef.current || globalTerrainRef.current || terrainLayerRef.current) return;
    if (tilesLoadingRef.current) {
      // Wait for flat-globe imagery to finish before using network/CPU for 3D terrain warming.
      if (preloadTimerRef.current !== null) window.clearTimeout(preloadTimerRef.current);
      preloadTimerRef.current = window.setTimeout(() => {
        preloadTimerRef.current = null;
        scheduleBackgroundPreloadRef.current();
      }, PRELOAD_DEBOUNCE_MS);
      return;
    }

    preloadAbortRef.current?.abort();
    const controller = new AbortController();
    preloadAbortRef.current = controller;

    let rect: DegreeRectangle | null = null;
    const viewRect = viewer.camera.computeViewRectangle(viewer.scene.globe.ellipsoid);
    if (viewRect) {
      rect = {
        west: CesiumMath.toDegrees(viewRect.west),
        south: CesiumMath.toDegrees(viewRect.south),
        east: CesiumMath.toDegrees(viewRect.east),
        north: CesiumMath.toDegrees(viewRect.north),
      };
    } else {
      const fallbackLayer =
        layersRef.current.find((entry) => entry.visible && entry.layer.bounds_wgs84)?.layer ??
        layersRef.current.find((entry) => entry.layer.bounds_wgs84)?.layer;
      if (fallbackLayer?.bounds_wgs84) {
        const [west, south, east, north] = fallbackLayer.bounds_wgs84;
        rect = { west, south, east, north };
      }
    }
    if (!rect) return;

    const targetLevel = estimateGeoLevelForRect(rect);
    const levels = computePreloadLevels(targetLevel);
    const source = (terrariumSourceRef.current ??= new TerrariumTileSource());

    void (async () => {
      for (const lvl of levels) {
        if (controller.signal.aborted) return;
        await source.preloadRect(rect, lvl, controller.signal);
      }
      if (controller.signal.aborted) return;

      const visibleIds = new Set(
        layersRef.current.filter((entry) => entry.visible).map((entry) => entry.layer.id),
      );
      const overlappingDem =
        layersRef.current.find(
          (entry) =>
            entry.visible &&
            isTerrainCapable(entry.layer) &&
            entry.layer.bounds_wgs84 &&
            boundsOverlap(entry.layer.bounds_wgs84, [rect.west, rect.south, rect.east, rect.north]),
        )?.layer ??
        terrainCandidatesRef.current
          .filter(
            (cand) =>
              cand.bounds_wgs84 &&
              boundsOverlap(cand.bounds_wgs84, [rect.west, rect.south, rect.east, rect.north]),
          )
          .sort((a, b) => Number(visibleIds.has(b.id)) - Number(visibleIds.has(a.id)))
          .map((cand) => layersRef.current.find((entry) => entry.layer.id === cand.id)?.layer)
          .find((layer): layer is LayerDetail => Boolean(layer));

      if (!overlappingDem) return;
      const demNodata = parseNodata(overlappingDem.nodata);
      const urlTemplate = buildTerrainTileUrlTemplate(
        overlappingDem.id,
        {
          size: DEFAULT_TERRAIN_TILE_SIZE,
          resampling: "bilinear",
          nodata: demNodata,
          fill: LOCAL_DEM_NODATA_SENTINEL,
        },
        apiBaseUrlRef.current,
      );
      const urls = collectLocalDemPreloadUrls(
        overlappingDem,
        rect,
        targetLevel,
        urlTemplate,
        12,
        DEFAULT_TERRAIN_TILE_SIZE,
      );
      if (urls.length > 0 && !controller.signal.aborted) {
        await preloadLocalDemTiles(
          urls,
          localDemCacheRef.current,
          DEFAULT_TERRAIN_TILE_SIZE,
          controller.signal,
        );
      }
    })();
  }, []);

  const scheduleBackgroundPreload = useCallback(() => {
    if (mockModeRef.current || globalTerrainRef.current || terrainLayerRef.current) return;
    if (preloadTimerRef.current !== null) window.clearTimeout(preloadTimerRef.current);
    preloadTimerRef.current = window.setTimeout(() => {
      preloadTimerRef.current = null;
      runBackgroundPreload();
    }, PRELOAD_DEBOUNCE_MS);
  }, [runBackgroundPreload]);
  const scheduleBackgroundPreloadRef = useRef(scheduleBackgroundPreload);
  scheduleBackgroundPreloadRef.current = scheduleBackgroundPreload;

  const terrainId = terrainLayer?.id ?? null;
  const terrainStatus = terrainLayer?.status ?? null;
  const terrainBoundsKey = terrainLayer?.bounds_wgs84 ? terrainLayer.bounds_wgs84.join(",") : "";
  const terrainWidth = terrainLayer?.width ?? 0;
  const terrainHeight = terrainLayer?.height ?? 0;
  const terrainNodata = parseNodata(terrainLayer?.nodata);

  // Reset terrain caches only when switching API modes or backend origin, keeping warmed
  // tiles alive across flat <-> 3D terrain toggles.
  useEffect(() => {
    cancelBackgroundPreload();
    terrariumSourceRef.current?.clear();
    localDemCacheRef.current.clear();
  }, [mockMode, apiBaseUrl, cancelBackgroundPreload]);

  useEffect(() => {
    const viewer = viewerRef.current;
    if (!viewer || viewer.isDestroyed()) return;
    const activeTerrain = terrainLayerRef.current;
    const hasLocalTerrain = Boolean(
      activeTerrain && terrainStatus === "ready" && activeTerrain.bounds_wgs84,
    );

    if (globalTerrain || hasLocalTerrain) {
      cancelBackgroundPreload();
      const globalSource = globalTerrain
        ? mockMode
          ? createMockGlobalTerrainSource()
          : (terrariumSourceRef.current ??= new TerrariumTileSource())
        : null;
      const fillValue = globalTerrain ? LOCAL_DEM_NODATA_SENTINEL : 0;
      const urlTemplate =
        hasLocalTerrain && activeTerrain
          ? buildTerrainTileUrlTemplate(
              activeTerrain.id,
              {
                size: DEFAULT_TERRAIN_TILE_SIZE,
                resampling: "bilinear",
                nodata: terrainNodata,
                fill: fillValue,
              },
              apiBaseUrl,
            )
          : undefined;
      const provider = new DemTerrainProvider({
        layer: hasLocalTerrain ? activeTerrain : null,
        urlTemplate,
        globalSource,
        localTileCache: !mockMode ? localDemCacheRef.current : undefined,
        size: DEFAULT_TERRAIN_TILE_SIZE,
        mockTileGenerator:
          mockMode && hasLocalTerrain && activeTerrain
            ? (rect, size) => renderMockTerrainTile(rect, activeTerrain, size, fillValue)
            : undefined,
        onTileReady: () => {
          if (viewer.isDestroyed() || tileReadyRafRef.current !== null) return;
          tileReadyRafRef.current = window.requestAnimationFrame(() => {
            tileReadyRafRef.current = null;
            if (viewer.isDestroyed()) return;
            viewer.scene.requestRender();
            ensureTerrainClearance();
          });
        },
      });
      terrainProviderRef.current = provider;

      let removeListener: (() => void) | undefined;
      const errorKey = hasLocalTerrain && activeTerrain ? `terrain:${activeTerrain.id}` : null;
      if (errorKey) {
        // A new provider (another DEM, new nodata) counts its failures afresh.
        setTileErrorCountRef.current(errorKey, null);
        dismissedTileErrorsRef.current.delete(errorKey);
        let failed = 0;
        removeListener = provider.errorEvent.addEventListener(() => {
          if (dismissedTileErrorsRef.current.has(errorKey)) return;
          failed += 1;
          setTileErrorCountRef.current(errorKey, failed);
        });
      }

      viewer.terrainProvider = provider;
      viewer.scene.globe.depthTestAgainstTerrain = true;
      viewer.scene.globe.showSkirts = true;
      terrainLiftPendingRef.current = true;
      ensureTerrainClearance();
      viewer.scene.requestRender();

      return () => {
        removeListener?.();
        if (errorKey && !unmountedRef.current) {
          setTileErrorCountRef.current(errorKey, null);
        }
      };
    }

    terrainProviderRef.current = null;
    terrainLiftPendingRef.current = false;
    if (!(viewer.terrainProvider instanceof EllipsoidTerrainProvider)) {
      viewer.terrainProvider = new EllipsoidTerrainProvider();
    }
    viewer.scene.globe.depthTestAgainstTerrain = false;
    viewer.scene.requestRender();
    scheduleBackgroundPreload();
  }, [
    globalTerrain,
    terrainId,
    terrainStatus,
    terrainBoundsKey,
    terrainWidth,
    terrainHeight,
    terrainNodata,
    apiBaseUrl,
    mockMode,
    ensureTerrainClearance,
    cancelBackgroundPreload,
    scheduleBackgroundPreload,
  ]);

  const terrainCandidateIds = terrainCandidates.map((c) => c.id).join(",");
  const visibleLayerIds = layers
    .filter((entry) => entry.visible)
    .map((entry) => entry.layer.id)
    .join(",");

  useEffect(() => {
    if (!globalTerrain && !terrainLayer && !mockMode) {
      scheduleBackgroundPreload();
    }
  }, [
    globalTerrain,
    terrainLayer,
    mockMode,
    terrainCandidateIds,
    visibleLayerIds,
    scheduleBackgroundPreload,
  ]);

  useEffect(() => {
    const viewer = viewerRef.current;
    if (!viewer || viewer.isDestroyed()) return;
    viewer.scene.verticalExaggeration = globalTerrain || terrainLayer ? terrainExaggeration : 1.0;
    viewer.scene.verticalExaggerationRelativeHeight = 0.0;
    viewer.scene.requestRender();
  }, [globalTerrain, terrainLayer, terrainExaggeration]);

  useEffect(() => {
    const viewer = viewerRef.current;
    const bounds = flyTarget?.layer.bounds_wgs84;
    if (!viewer || viewer.isDestroyed() || !bounds) return;
    const flySeq = ++flySeqRef.current;
    activeFlyGuardRef.current = null;
    terrainLiftPendingRef.current = false;
    const [west, south, east, north] = bounds;
    const rect = Rectangle.fromDegrees(west, south, east, north);
    const centerCarto = Rectangle.center(rect);
    const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const duration = reduceMotion ? 0 : 1.2;
    const activeTerrain = terrainLayerRef.current;
    const exaggeration = terrainExaggerationRef.current;
    const isGlobalActive = globalTerrainRef.current;
    const overlapsActiveTerrain = Boolean(
      activeTerrain &&
      (activeTerrain.id === flyTarget.layer.id ||
        (activeTerrain.bounds_wgs84 && boundsOverlap(activeTerrain.bounds_wgs84, bounds))),
    );
    const baseSphere = BoundingSphere.fromRectangle3D(rect, viewer.scene.globe.ellipsoid, 0);
    const framing = computeLayerCameraFraming(
      flyTarget.layer,
      baseSphere.radius,
      Boolean(flyTarget.oblique || overlapsActiveTerrain),
    );

    if (flyTarget.oblique || overlapsActiveTerrain || isGlobalActive) {
      void (async () => {
        let surfaceHeight = 0;
        if (activeTerrain && overlapsActiveTerrain && hasValidElevationData(activeTerrain)) {
          surfaceHeight = computeDemElevationStats(activeTerrain).mean * exaggeration;
        } else if (
          !activeTerrain &&
          flyTarget.oblique &&
          isTerrainCapable(flyTarget.layer) &&
          hasValidElevationData(flyTarget.layer)
        ) {
          surfaceHeight = computeDemElevationStats(flyTarget.layer).mean * exaggeration;
        } else if (isGlobalActive) {
          const globeHeight = viewer.scene.globe.getHeight(centerCarto);
          if (globeHeight !== undefined && Number.isFinite(globeHeight)) {
            surfaceHeight = globeHeight * exaggeration;
          } else if (terrainProviderRef.current) {
            let timeoutId: number | undefined;
            const sampled = await Promise.race([
              terrainProviderRef.current.sampleElevation(
                CesiumMath.toDegrees(centerCarto.longitude),
                CesiumMath.toDegrees(centerCarto.latitude),
              ),
              new Promise<null>((resolve) => {
                timeoutId = window.setTimeout(() => resolve(null), 700);
              }),
            ]);
            if (timeoutId !== undefined) window.clearTimeout(timeoutId);
            if (flySeq !== flySeqRef.current || viewer.isDestroyed()) return;
            if (typeof sampled === "number" && Number.isFinite(sampled)) {
              surfaceHeight = sampled * exaggeration;
            }
          }
        }

        if (flySeq !== flySeqRef.current || viewer.isDestroyed()) return;

        const headingRad = CesiumMath.toRadians(25);
        const pitchRad = CesiumMath.toRadians(framing.pitchDeg);
        const guard: FlyClearanceGuard | null = isGlobalActive
          ? {
              centerCarto,
              rect,
              range: framing.range,
              headingRad,
              pitchRad,
              appliedSurfaceHeight: surfaceHeight,
              minClearanceM: framing.minClearanceM,
              flightFinished: false,
              active: true,
            }
          : null;
        activeFlyGuardRef.current = guard;

        const sphere = BoundingSphere.fromRectangle3D(
          rect,
          viewer.scene.globe.ellipsoid,
          surfaceHeight,
        );
        viewer.camera.flyToBoundingSphere(sphere, {
          offset: new HeadingPitchRange(headingRad, pitchRad, framing.range),
          duration,
          complete: () => {
            if (guard) guard.flightFinished = true;
            if (flySeq === flySeqRef.current) ensureTerrainClearance();
          },
        });
        setIsOblique(true);
        viewer.scene.requestRender();
      })();
      return;
    }

    if (
      !framing.hasValidPixels ||
      framing.isNarrowStrip ||
      framing.range > baseSphere.radius * 2.6
    ) {
      viewer.camera.flyToBoundingSphere(baseSphere, {
        offset: new HeadingPitchRange(0, CesiumMath.toRadians(-89.5), framing.range),
        duration,
      });
    } else {
      viewer.camera.flyTo({
        destination: rect,
        duration,
      });
    }
    setIsOblique(false);
    viewer.scene.requestRender();
  }, [flyTarget, ensureTerrainClearance]);

  const toggleCameraTilt = useCallback(() => {
    const viewer = viewerRef.current;
    if (!viewer || viewer.isDestroyed()) return;
    const canvas = viewer.scene.canvas;
    const centerPx = new Cartesian2(canvas.clientWidth / 2, canvas.clientHeight / 2);
    const ray = viewer.camera.getPickRay(centerPx);
    let targetCenter =
      (ray ? viewer.scene.globe.pick(ray, viewer.scene) : undefined) ??
      viewer.camera.pickEllipsoid(centerPx, viewer.scene.globe.ellipsoid);

    let range = 0;
    if (targetCenter) {
      range = Cartesian3.distance(viewer.camera.positionWC, targetCenter);
    } else {
      const fallbackLayer = terrainLayer?.bounds_wgs84
        ? terrainLayer
        : layersRef.current.find((entry) => entry.visible && entry.layer.bounds_wgs84)?.layer;
      if (fallbackLayer?.bounds_wgs84) {
        const [west, south, east, north] = fallbackLayer.bounds_wgs84;
        const rect = Rectangle.fromDegrees(west, south, east, north);
        const elev =
          terrainLayer?.id === fallbackLayer.id && hasValidElevationData(fallbackLayer)
            ? computeDemElevationStats(fallbackLayer).mean * terrainExaggeration
            : 0;
        const sphere = BoundingSphere.fromRectangle3D(rect, viewer.scene.globe.ellipsoid, elev);
        targetCenter = sphere.center;
        range = computeLayerCameraFraming(fallbackLayer, sphere.radius, true).range;
      }
    }
    if (!targetCenter) return;

    const nextOblique = !isOblique;
    const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    viewer.camera.flyToBoundingSphere(new BoundingSphere(targetCenter, 0), {
      offset: new HeadingPitchRange(
        nextOblique ? CesiumMath.toRadians(25) : 0,
        nextOblique ? CesiumMath.toRadians(-32) : CesiumMath.toRadians(-89.5),
        Math.max(range, 500),
      ),
      duration: reduceMotion ? 0 : 0.6,
    });
    setIsOblique(nextOblique);
    viewer.scene.requestRender();
  }, [isOblique, terrainLayer, terrainExaggeration]);

  const isTerrainEnabled = globalTerrain || Boolean(terrainLayer);
  const showTerrainBar = Boolean(
    onSelectTerrain || terrainCandidates.length > 0 || terrainLayer || globalTerrain,
  );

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

      <div className={styles.topBar}>
        <label className={styles.basemap}>
          <span className={ui.hint}>Подложка</span>
          <select
            className={ui.select}
            value={basemap}
            onChange={(e) => setManualBasemap(e.target.value as BasemapId)}
          >
            {BASEMAPS.map((item) => (
              <option key={item.id} value={item.id}>
                {item.label}
              </option>
            ))}
          </select>
        </label>

        {showTerrainBar && (
          <div className={styles.terrainBar}>
            <label className={styles.terrainField}>
              <span className={ui.hint}>3D-рельеф</span>
              <select
                className={ui.select}
                value={
                  terrainLayerId ?? terrainLayer?.id ?? (globalTerrain ? GLOBAL_TERRAIN_ID : "")
                }
                onChange={(e) => onSelectTerrain?.(e.target.value || null)}
              >
                <option value="">Плоский глобус</option>
                <option value={GLOBAL_TERRAIN_ID}>Глобальный (весь мир)</option>
                {terrainCandidates.length > 0 && (
                  <optgroup label="Локальный DEM поверх мирового">
                    {terrainCandidates.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.name}
                      </option>
                    ))}
                  </optgroup>
                )}
              </select>
            </label>
            {isTerrainEnabled && (
              <>
                <label className={styles.terrainField}>
                  <span className={ui.hint}>Высоты</span>
                  <input
                    type="range"
                    className={styles.exaggerationSlider}
                    aria-label="Масштаб высот 3D"
                    aria-valuetext={`${formatNumber(terrainExaggeration, 1)}×`}
                    min={1}
                    max={10}
                    step={0.5}
                    value={terrainExaggeration}
                    onChange={(e) => onTerrainExaggerationChange?.(Number(e.target.value))}
                  />
                  <span className={`${styles.exaggerationValue} tabular`}>
                    {formatNumber(terrainExaggeration, 1)}×
                  </span>
                </label>
                <button
                  type="button"
                  className={ui.btn}
                  aria-pressed={isOblique}
                  onClick={toggleCameraTilt}
                >
                  {isOblique ? "Вид сверху" : "3D-ракурс"}
                </button>
              </>
            )}
          </div>
        )}

        {mockMode && <span className={styles.mockBadge}>Демо: тайлы нарисованы в браузере</span>}
      </div>

      <div className={styles.statusStack}>
        {Object.entries(tileErrors).map(([id, count]) => {
          const terrainId = id.startsWith("terrain:") ? id.slice("terrain:".length) : null;
          const name = terrainId
            ? `${
                terrainLayer?.id === terrainId
                  ? terrainLayer.name
                  : (terrainCandidates.find((c) => c.id === terrainId)?.name ?? terrainId)
              } (3D-рельеф)`
            : (layers.find((entry) => entry.layer.id === id)?.layer.name ?? id);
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
});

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
