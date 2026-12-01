import { RequestState, type Request } from "cesium";
import type { DegreeRectangle } from "./mockTiles";

const TERRARIUM_URL_TEMPLATE =
  "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png";
export const TERRARIUM_MAX_ZOOM = 11;
export const TERRARIUM_TILE_SIZE = 256;
export const MAX_MERCATOR_LAT_DEG = 85.05112877980659;

const DEFAULT_CACHE_ENTRIES = 256;
const DEFAULT_MAX_CONCURRENT_FETCHES = 16;
const DEFAULT_MAX_BACKGROUND_FETCHES = 4;
const MAX_PRELOAD_TILES_PER_LEVEL = 16;
const DEFAULT_FETCH_TIMEOUT_MS = 3500;
const CIRCUIT_FAILURE_THRESHOLD = 3;
const CIRCUIT_COOLDOWN_MS = 20_000;

export interface GlobalTerrainSampleResult {
  heights: Float32Array;
  hasData: boolean;
}

export interface GlobalTerrainSource {
  readonly maxGeoLevel: number;
  sampleRect(
    rect: DegreeRectangle,
    geoLevel: number,
    size: number,
    request?: Request,
  ): Promise<GlobalTerrainSampleResult>;
  samplePoint(lonDeg: number, latDeg: number, zoom?: number): Promise<number | null>;
  preloadRect?(rect: DegreeRectangle, geoLevel: number, signal?: AbortSignal): Promise<void>;
  cancelPreloads?(): void;
  clear(): void;
}

export interface TerrariumTileBounds {
  zoom: number;
  minTx: number;
  maxTx: number;
  minTy: number;
  maxTy: number;
}

export type TerrariumTileLoader = (z: number, x: number, y: number) => Promise<Float32Array | null>;

export interface TerrariumTileSourceOptions {
  urlTemplate?: string;
  maxCacheEntries?: number;
  maxConcurrentFetches?: number;
  maxBackgroundFetches?: number;
  fetchTimeoutMs?: number;
  tileLoader?: TerrariumTileLoader;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Decode a Mapzen Terrarium RGB pixel into elevation in meters above sea level. */
export function decodeTerrariumRgb(r: number, g: number, b: number): number {
  return r * 256 + g + b / 256 - 32768;
}

/** Decode an RGBA pixel buffer (width × height × 4) into Float32 elevations in meters. */
export function decodeTerrariumRgbaBuffer(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
): Float32Array {
  const count = width * height;
  const heights = new Float32Array(count);
  for (let i = 0; i < count; i += 1) {
    const offset = i * 4;
    if (rgba[offset + 3] === 0) {
      heights[i] = 0;
      continue;
    }
    const elev = decodeTerrariumRgb(rgba[offset], rgba[offset + 1], rgba[offset + 2]);
    heights[i] = Number.isFinite(elev) ? elev : 0;
  }
  return heights;
}

/** Convert WGS84 longitude/latitude (degrees) to normalized WebMercator [0, 1] coordinates. */
function lonLatToMercatorNormalized(lonDeg: number, latDeg: number): { nx: number; ny: number } {
  const clampedLon = clamp(lonDeg, -180, 180);
  const clampedLat = clamp(latDeg, -MAX_MERCATOR_LAT_DEG, MAX_MERCATOR_LAT_DEG);
  const nx = (clampedLon + 180) / 360;
  const latRad = (clampedLat * Math.PI) / 180;
  const ny = (1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2;
  return {
    nx: clamp(nx, 0, 1),
    ny: clamp(ny, 0, 1),
  };
}

/** Compute overlapping WebMercator XYZ Terrarium tile range for a geographic rectangle. */
export function terrariumTilesForGeographicRect(
  rect: DegreeRectangle,
  geoLevel: number,
): TerrariumTileBounds | null {
  if (rect.north <= -MAX_MERCATOR_LAT_DEG || rect.south >= MAX_MERCATOR_LAT_DEG) {
    return null;
  }

  const zoom = Math.min(TERRARIUM_MAX_ZOOM, Math.max(1, Math.floor(geoLevel) - 1));
  const n = 1 << zoom;

  const minTx = clamp(Math.floor(((rect.west + 180) / 360) * n), 0, n - 1);
  const maxTx = clamp(Math.floor(((rect.east - 1e-9 + 180) / 360) * n), minTx, n - 1);

  const clampedNorth = clamp(rect.north, -MAX_MERCATOR_LAT_DEG, MAX_MERCATOR_LAT_DEG);
  const clampedSouth = clamp(rect.south, -MAX_MERCATOR_LAT_DEG, MAX_MERCATOR_LAT_DEG);
  const minTy = clamp(Math.floor(lonLatToMercatorNormalized(0, clampedNorth).ny * n), 0, n - 1);
  const maxTy = clamp(
    Math.floor(lonLatToMercatorNormalized(0, clampedSouth).ny * n - 1e-9),
    minTy,
    n - 1,
  );

  return { zoom, minTx, maxTx, minTy, maxTy };
}

function sampleTileBilinear(
  tile: Float32Array,
  gx: number,
  gy: number,
  tx: number,
  ty: number,
): number {
  const lx = clamp(gx - tx * TERRARIUM_TILE_SIZE - 0.5, 0, TERRARIUM_TILE_SIZE - 1);
  const ly = clamp(gy - ty * TERRARIUM_TILE_SIZE - 0.5, 0, TERRARIUM_TILE_SIZE - 1);
  const x0 = Math.floor(lx);
  const y0 = Math.floor(ly);
  const x1 = Math.min(TERRARIUM_TILE_SIZE - 1, x0 + 1);
  const y1 = Math.min(TERRARIUM_TILE_SIZE - 1, y0 + 1);
  const fx = lx - x0;
  const fy = ly - y0;

  const row0 = y0 * TERRARIUM_TILE_SIZE;
  const row1 = y1 * TERRARIUM_TILE_SIZE;
  const h00 = tile[row0 + x0];
  const h10 = tile[row0 + x1];
  const h01 = tile[row1 + x0];
  const h11 = tile[row1 + x1];

  const h0 = h00 + (h10 - h00) * fx;
  const h1 = h01 + (h11 - h01) * fx;
  const value = h0 + (h1 - h0) * fy;
  return Number.isFinite(value) ? value : 0;
}

function sampleTerrariumGridIndexed(
  rect: DegreeRectangle,
  size: number,
  zoom: number,
  gridTiles: ReadonlyArray<Float32Array | null>,
  bounds: Pick<TerrariumTileBounds, "minTx" | "maxTx" | "minTy" | "maxTy">,
): Float32Array {
  const heights = new Float32Array(size * size);
  if (size <= 0) return heights;

  const totalPx = TERRARIUM_TILE_SIZE * (1 << zoom);
  const denom = size > 1 ? size - 1 : 1;
  const spanX = bounds.maxTx - bounds.minTx + 1;

  // Precompute column coordinates once so the inner size*size loop avoids repeating lon/Mercator math.
  const gxByCol = new Float64Array(size);
  const txByCol = new Int32Array(size);
  for (let col = 0; col < size; col += 1) {
    const lon = rect.west + (col / denom) * (rect.east - rect.west);
    const nx = (clamp(lon, -180, 180) + 180) / 360;
    const gx = nx * totalPx;
    gxByCol[col] = gx;
    txByCol[col] = clamp(Math.floor(gx / TERRARIUM_TILE_SIZE), bounds.minTx, bounds.maxTx);
  }

  for (let row = 0; row < size; row += 1) {
    const lat = rect.north - (row / denom) * (rect.north - rect.south);
    if (lat > MAX_MERCATOR_LAT_DEG || lat < -MAX_MERCATOR_LAT_DEG) {
      continue;
    }
    const { ny } = lonLatToMercatorNormalized(rect.west, lat);
    const gy = ny * totalPx;
    const ty = clamp(Math.floor(gy / TERRARIUM_TILE_SIZE), bounds.minTy, bounds.maxTy);
    const tileRowOffset = (ty - bounds.minTy) * spanX;
    const outRowOffset = row * size;

    for (let col = 0; col < size; col += 1) {
      const tx = txByCol[col];
      const tile = gridTiles[tileRowOffset + (tx - bounds.minTx)];
      if (!tile) continue;
      heights[outRowOffset + col] = sampleTileBilinear(tile, gxByCol[col], gy, tx, ty);
    }
  }

  return heights;
}

/**
 * Sample a Cesium-ordered (`size × size`, north-to-south, west-to-east) elevation grid
 * from decoded WebMercator Terrarium tiles using bilinear interpolation.
 */
export function sampleTerrariumGrid(
  rect: DegreeRectangle,
  size: number,
  zoom: number,
  tiles: Map<string, Float32Array | null>,
  bounds: Pick<TerrariumTileBounds, "minTx" | "maxTx" | "minTy" | "maxTy">,
): Float32Array {
  if (size <= 0) return new Float32Array(0);
  const spanX = bounds.maxTx - bounds.minTx + 1;
  const spanY = bounds.maxTy - bounds.minTy + 1;
  const gridTiles: Array<Float32Array | null> = new Array(spanX * spanY).fill(null);

  for (let ty = bounds.minTy; ty <= bounds.maxTy; ty += 1) {
    const rowOffset = (ty - bounds.minTy) * spanX;
    for (let tx = bounds.minTx; tx <= bounds.maxTx; tx += 1) {
      gridTiles[rowOffset + (tx - bounds.minTx)] = tiles.get(`${zoom}/${tx}/${ty}`) ?? null;
    }
  }

  return sampleTerrariumGridIndexed(rect, size, zoom, gridTiles, bounds);
}

interface HighQueueEntry {
  priority: number;
  request?: Request;
  resolve: (granted: boolean) => void;
}

interface LowQueueEntry {
  signal?: AbortSignal;
  resolve: (granted: boolean) => void;
}

/**
 * Browser client for AWS Open Data Mapzen Terrarium elevation PNG tiles with LRU caching,
 * bounded fetch concurrency, priority scheduling, cancellation on `clear()`, and single-flight request deduplication.
 */
export class TerrariumTileSource implements GlobalTerrainSource {
  readonly maxGeoLevel = TERRARIUM_MAX_ZOOM + 1;

  private readonly urlTemplate: string;
  private readonly maxCacheEntries: number;
  private readonly maxConcurrentFetches: number;
  private readonly maxBackgroundFetches: number;
  private readonly fetchTimeoutMs: number;
  private readonly customLoader?: TerrariumTileLoader;
  private readonly cache = new Map<string, Float32Array>();
  private readonly inflight = new Map<string, Promise<Float32Array | null>>();
  private readonly highQueue: HighQueueEntry[] = [];
  private readonly lowQueue: LowQueueEntry[] = [];
  private readonly activeControllers = new Set<AbortController>();
  private generation = 0;
  private activeFetches = 0;
  private activeLowFetches = 0;
  private consecutiveFailures = 0;
  private circuitOpenUntil = 0;
  private scratchCtx:
    OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null | undefined;

  constructor(options: TerrariumTileSourceOptions = {}) {
    this.urlTemplate = options.urlTemplate ?? TERRARIUM_URL_TEMPLATE;
    this.maxCacheEntries = Math.max(16, options.maxCacheEntries ?? DEFAULT_CACHE_ENTRIES);
    this.maxConcurrentFetches = Math.max(
      1,
      options.maxConcurrentFetches ?? DEFAULT_MAX_CONCURRENT_FETCHES,
    );
    this.maxBackgroundFetches = Math.max(
      1,
      Math.min(
        this.maxConcurrentFetches,
        options.maxBackgroundFetches ?? DEFAULT_MAX_BACKGROUND_FETCHES,
      ),
    );
    this.fetchTimeoutMs = Math.max(0, options.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS);
    this.customLoader = options.tileLoader;
  }

  get isCircuitOpen(): boolean {
    return Date.now() < this.circuitOpenUntil;
  }

  async sampleRect(
    rect: DegreeRectangle,
    geoLevel: number,
    size: number,
    request?: Request,
  ): Promise<GlobalTerrainSampleResult> {
    const bounds = terrariumTilesForGeographicRect(rect, geoLevel);
    if (!bounds) {
      return { heights: new Float32Array(Math.max(0, size * size)), hasData: false };
    }

    const tileRequests: Array<Promise<Float32Array | null>> = [];
    for (let ty = bounds.minTy; ty <= bounds.maxTy; ty += 1) {
      for (let tx = bounds.minTx; tx <= bounds.maxTx; tx += 1) {
        tileRequests.push(this.getTile(bounds.zoom, tx, ty, { priority: "high", request }));
      }
    }

    const loaded = await Promise.all(tileRequests);
    const hasData = loaded.some((tile) => tile !== null);
    if (!hasData) {
      return { heights: new Float32Array(Math.max(0, size * size)), hasData: false };
    }

    return {
      heights: sampleTerrariumGridIndexed(rect, size, bounds.zoom, loaded, bounds),
      hasData: true,
    };
  }

  async preloadRect(rect: DegreeRectangle, geoLevel: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted || this.isCircuitOpen) return;
    const rawBounds = terrariumTilesForGeographicRect(rect, geoLevel);
    if (!rawBounds) return;

    const bounds = trimBoundsToBudget(rawBounds, rect, MAX_PRELOAD_TILES_PER_LEVEL);
    const pending: Array<Promise<Float32Array | null>> = [];
    for (let ty = bounds.minTy; ty <= bounds.maxTy; ty += 1) {
      for (let tx = bounds.minTx; tx <= bounds.maxTx; tx += 1) {
        if (signal?.aborted) break;
        const key = `${bounds.zoom}/${tx}/${ty}`;
        if (this.cache.has(key) || this.inflight.has(key)) continue;
        pending.push(this.getTile(bounds.zoom, tx, ty, { priority: "low", signal }));
      }
    }
    if (pending.length > 0) {
      await Promise.allSettled(pending);
    }
  }

  cancelPreloads(): void {
    for (const entry of this.lowQueue.splice(0)) {
      entry.resolve(false);
    }
  }

  async samplePoint(lonDeg: number, latDeg: number, zoom = 10): Promise<number | null> {
    if (latDeg > MAX_MERCATOR_LAT_DEG || latDeg < -MAX_MERCATOR_LAT_DEG) {
      return null;
    }
    const clampedZoom = clamp(Math.floor(zoom), 1, TERRARIUM_MAX_ZOOM);
    const n = 1 << clampedZoom;
    const { nx, ny } = lonLatToMercatorNormalized(lonDeg, latDeg);
    const totalPx = TERRARIUM_TILE_SIZE * n;
    const gx = nx * totalPx;
    const gy = ny * totalPx;
    const tx = clamp(Math.floor(gx / TERRARIUM_TILE_SIZE), 0, n - 1);
    const ty = clamp(Math.floor(gy / TERRARIUM_TILE_SIZE), 0, n - 1);

    const tile = await this.getTile(clampedZoom, tx, ty);
    if (!tile) return null;
    return sampleTileBilinear(tile, gx, gy, tx, ty);
  }

  clear(): void {
    this.generation += 1;
    this.consecutiveFailures = 0;
    this.circuitOpenUntil = 0;
    for (const controller of this.activeControllers) {
      controller.abort();
    }
    this.activeControllers.clear();
    for (const entry of this.highQueue.splice(0)) {
      entry.resolve(false);
    }
    for (const entry of this.lowQueue.splice(0)) {
      entry.resolve(false);
    }
    this.cache.clear();
    this.inflight.clear();
  }

  private acquireHighSlot(request?: Request): Promise<boolean> {
    const priority =
      request && typeof request.priority === "number" && Number.isFinite(request.priority)
        ? request.priority
        : Number.POSITIVE_INFINITY;
    return new Promise<boolean>((resolve) => {
      this.highQueue.push({ priority, request, resolve });
    });
  }

  private acquireLowSlot(signal?: AbortSignal): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      this.lowQueue.push({ signal, resolve });
    });
  }

  private releaseSlot(kind: "high" | "low"): void {
    if (this.activeFetches > 0) {
      this.activeFetches -= 1;
    }
    if (kind === "low" && this.activeLowFetches > 0) {
      this.activeLowFetches -= 1;
    }

    // Drain cancelled foreground requests without consuming a slot.
    while (this.highQueue.length > 0) {
      let bestIdx = -1;
      let bestPriority = Number.POSITIVE_INFINITY;
      for (let i = this.highQueue.length - 1; i >= 0; i -= 1) {
        const entry = this.highQueue[i];
        if (entry.request?.state === RequestState.CANCELLED) {
          this.highQueue.splice(i, 1);
          entry.resolve(false);
          if (bestIdx > i) bestIdx -= 1;
          continue;
        }
        if (bestIdx === -1 || entry.priority < bestPriority) {
          bestIdx = i;
          bestPriority = entry.priority;
        }
      }
      if (bestIdx !== -1) {
        const [chosen] = this.highQueue.splice(bestIdx, 1);
        this.activeFetches += 1;
        chosen.resolve(true);
        return;
      }
    }

    while (
      this.lowQueue.length > 0 &&
      this.activeFetches < this.maxConcurrentFetches &&
      this.activeLowFetches < this.maxBackgroundFetches
    ) {
      const nextLow = this.lowQueue.shift()!;
      if (nextLow.signal?.aborted) {
        nextLow.resolve(false);
        continue;
      }
      this.activeFetches += 1;
      this.activeLowFetches += 1;
      nextLow.resolve(true);
      return;
    }
  }

  private getTile(
    z: number,
    x: number,
    y: number,
    options: { priority?: "high" | "low"; request?: Request; signal?: AbortSignal } = {},
  ): Promise<Float32Array | null> {
    const { priority = "high", request, signal } = options;
    if (request?.state === RequestState.CANCELLED || signal?.aborted) {
      return Promise.resolve(null);
    }

    const key = `${z}/${x}/${y}`;
    const cached = this.cache.get(key);
    if (cached) {
      // Refresh recency for LRU eviction.
      this.cache.delete(key);
      this.cache.set(key, cached);
      return Promise.resolve(cached);
    }

    const active = this.inflight.get(key);
    if (active) return active;

    const gen = this.generation;
    const runLoad = async (slotKind: "high" | "low"): Promise<Float32Array | null> => {
      try {
        if (request?.state === RequestState.CANCELLED || signal?.aborted) {
          return null;
        }
        const heights = await this.loadTile(z, x, y, gen, signal);
        if (heights && gen === this.generation) {
          this.setCached(key, heights);
        }
        return gen === this.generation ? heights : null;
      } finally {
        this.releaseSlot(slotKind);
      }
    };

    let start: Promise<Float32Array | null>;
    if (priority === "low") {
      if (
        this.activeFetches < this.maxConcurrentFetches &&
        this.activeLowFetches < this.maxBackgroundFetches &&
        this.highQueue.length === 0
      ) {
        this.activeFetches += 1;
        this.activeLowFetches += 1;
        start = runLoad("low");
      } else {
        start = this.acquireLowSlot(signal).then((granted) => {
          if (!granted) return null;
          if (gen !== this.generation || signal?.aborted) {
            this.releaseSlot("low");
            return null;
          }
          return runLoad("low");
        });
      }
    } else if (this.activeFetches < this.maxConcurrentFetches) {
      this.activeFetches += 1;
      start = runLoad("high");
    } else {
      start = this.acquireHighSlot(request).then((granted) => {
        if (!granted) return null;
        if (gen !== this.generation || request?.state === RequestState.CANCELLED) {
          this.releaseSlot("high");
          return null;
        }
        return runLoad("high");
      });
    }

    const promise = start
      .catch(() => null)
      .finally(() => {
        if (this.inflight.get(key) === promise) {
          this.inflight.delete(key);
        }
      });

    this.inflight.set(key, promise);
    return promise;
  }

  private setCached(key: string, heights: Float32Array): void {
    if (this.cache.has(key)) {
      this.cache.delete(key);
    } else if (this.cache.size >= this.maxCacheEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) {
        this.cache.delete(oldest);
      }
    }
    this.cache.set(key, heights);
  }

  private recordNetworkFailure(): void {
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= CIRCUIT_FAILURE_THRESHOLD) {
      this.circuitOpenUntil = Date.now() + CIRCUIT_COOLDOWN_MS;
    }
  }

  private async loadTile(
    z: number,
    x: number,
    y: number,
    gen: number,
    externalSignal?: AbortSignal,
  ): Promise<Float32Array | null> {
    if (gen !== this.generation || externalSignal?.aborted) return null;
    if (this.customLoader) {
      return this.customLoader(z, x, y);
    }
    if (Date.now() < this.circuitOpenUntil) {
      return null;
    }
    const url = this.urlTemplate
      .replace("{z}", String(z))
      .replace("{x}", String(x))
      .replace("{y}", String(y));

    const controller = new AbortController();
    this.activeControllers.add(controller);
    const onExternalAbort = () => controller.abort();
    externalSignal?.addEventListener("abort", onExternalAbort, { once: true });
    let timedOut = false;
    const timeoutId =
      this.fetchTimeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            controller.abort();
          }, this.fetchTimeoutMs)
        : undefined;
    let response: Response;
    try {
      response = await fetch(url, { mode: "cors", signal: controller.signal });
      if (!response.ok) {
        if (response.status >= 500) {
          this.recordNetworkFailure();
        }
        return null;
      }
      this.consecutiveFailures = 0;
      this.circuitOpenUntil = 0;

      const blob = await response.blob();
      if (gen !== this.generation || typeof createImageBitmap !== "function") return null;

      let bitmap: ImageBitmap | null = null;
      try {
        bitmap = await createImageBitmap(blob);
        const ctx = this.getScratchContext();
        if (!ctx) return null;
        ctx.drawImage(bitmap, 0, 0, TERRARIUM_TILE_SIZE, TERRARIUM_TILE_SIZE);
        const imageData = ctx.getImageData(0, 0, TERRARIUM_TILE_SIZE, TERRARIUM_TILE_SIZE);
        return decodeTerrariumRgbaBuffer(imageData.data, TERRARIUM_TILE_SIZE, TERRARIUM_TILE_SIZE);
      } finally {
        bitmap?.close();
      }
    } catch {
      const callerAborted = Boolean(externalSignal?.aborted) && !timedOut;
      if (gen === this.generation && !callerAborted) {
        this.recordNetworkFailure();
      }
      return null;
    } finally {
      externalSignal?.removeEventListener("abort", onExternalAbort);
      if (timeoutId !== undefined) clearTimeout(timeoutId);
      this.activeControllers.delete(controller);
    }
  }

  private getScratchContext(): OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null {
    if (this.scratchCtx !== undefined) return this.scratchCtx;
    if (typeof OffscreenCanvas !== "undefined") {
      const canvas = new OffscreenCanvas(TERRARIUM_TILE_SIZE, TERRARIUM_TILE_SIZE);
      this.scratchCtx = canvas.getContext("2d", { willReadFrequently: true });
      if (this.scratchCtx) this.scratchCtx.globalCompositeOperation = "copy";
      return this.scratchCtx;
    }
    if (typeof document !== "undefined") {
      const canvas = document.createElement("canvas");
      canvas.width = TERRARIUM_TILE_SIZE;
      canvas.height = TERRARIUM_TILE_SIZE;
      this.scratchCtx = canvas.getContext("2d", { willReadFrequently: true });
      if (this.scratchCtx) this.scratchCtx.globalCompositeOperation = "copy";
      return this.scratchCtx;
    }
    this.scratchCtx = null;
    return null;
  }
}

function trimBoundsToBudget(
  bounds: TerrariumTileBounds,
  rect: DegreeRectangle,
  maxTiles: number,
): TerrariumTileBounds {
  const spanX = bounds.maxTx - bounds.minTx + 1;
  const spanY = bounds.maxTy - bounds.minTy + 1;
  if (spanX * spanY <= maxTiles) return bounds;

  const side = Math.max(1, Math.floor(Math.sqrt(maxTiles)));
  const n = 1 << bounds.zoom;
  const midLon = (rect.west + rect.east) * 0.5;
  const midLat = (rect.south + rect.north) * 0.5;
  const { nx, ny } = lonLatToMercatorNormalized(midLon, midLat);
  const centerTx = clamp(Math.floor(nx * n), bounds.minTx, bounds.maxTx);
  const centerTy = clamp(Math.floor(ny * n), bounds.minTy, bounds.maxTy);
  const half = Math.floor(side / 2);

  const minTx = clamp(
    centerTx - half,
    bounds.minTx,
    Math.max(bounds.minTx, bounds.maxTx - side + 1),
  );
  const maxTx = Math.min(bounds.maxTx, minTx + side - 1);
  const minTy = clamp(
    centerTy - half,
    bounds.minTy,
    Math.max(bounds.minTy, bounds.maxTy - side + 1),
  );
  const maxTy = Math.min(bounds.maxTy, minTy + side - 1);

  return { zoom: bounds.zoom, minTx, maxTx, minTy, maxTy };
}
