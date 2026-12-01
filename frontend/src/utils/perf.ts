/**
 * Live rendering metrics for the performance overlay: frames per second of the globe and,
 * per layer, how many tiles came from the tiler, how many bytes, and how long the first one
 * took after the layer appeared. Tile sizes come from Resource Timing: tiles go through the
 * same origin (Vite proxy, nginx), so the browser exposes their body size.
 */

const TILE_RE = /\/tiles\/([^/?#]+)\/(terrain\/)?(\d+)\/\d+\/\d+\.(png|f32)(?:[?#]|$)/;
const FPS_WINDOW_MS = 1000;
/** Query flag on benchmark tile requests (the tiler ignores unknown parameters). */
export const BENCH_MARK = "bench=1";
const BENCH_MARK_RE = /[?&]bench=1(?:&|#|$)/;
/** At most this many frame timestamps are kept; FPS only looks one second back. */
const FRAME_HISTORY = 240;

export interface TileUrlInfo {
  layerId: string;
  kind: "imagery" | "terrain";
  z: number;
}

export function parseTileUrl(url: string): TileUrlInfo | null {
  const match = TILE_RE.exec(url);
  if (!match) return null;
  let layerId: string;
  try {
    layerId = decodeURIComponent(match[1]);
  } catch {
    return null; // A malformed %-sequence is not one of our tiles.
  }
  return {
    layerId,
    kind: match[2] ? "terrain" : "imagery",
    z: Number(match[3]),
  };
}

export interface LayerPerf {
  tiles: number;
  bytes: number;
  /** From `markLayerShown` to the end of the first tile answer after it; null until then. */
  firstTileMs: number | null;
}

export interface PerfSnapshot {
  fps: number;
  layers: Record<string, LayerPerf>;
}

export interface PerfStore {
  markLayerShown(layerId: string, at: number): void;
  recordTile(layerId: string, bytes: number, responseEnd: number): void;
  recordFrame(at: number): void;
  snapshot(now: number): PerfSnapshot;
}

export function createPerfStore(): PerfStore {
  const layers = new Map<string, LayerPerf & { shownAt: number | null }>();
  const frames: number[] = [];

  const entry = (id: string) => {
    let layer = layers.get(id);
    if (!layer) {
      layer = { tiles: 0, bytes: 0, firstTileMs: null, shownAt: null };
      layers.set(id, layer);
    }
    return layer;
  };

  return {
    markLayerShown(layerId, at) {
      const layer = entry(layerId);
      layer.shownAt = at;
      layer.firstTileMs = null;
    },
    recordTile(layerId, bytes, responseEnd) {
      const layer = entry(layerId);
      layer.tiles += 1;
      layer.bytes += Math.max(0, bytes);
      if (layer.shownAt !== null && responseEnd >= layer.shownAt) {
        const elapsed = responseEnd - layer.shownAt;
        if (layer.firstTileMs === null || elapsed < layer.firstTileMs) {
          layer.firstTileMs = elapsed;
        }
      }
    },
    recordFrame(at) {
      frames.push(at);
      if (frames.length > FRAME_HISTORY) frames.splice(0, frames.length - FRAME_HISTORY);
    },
    snapshot(now) {
      const fps = frames.filter((t) => t > now - FPS_WINDOW_MS && t <= now).length;
      const out: Record<string, LayerPerf> = {};
      for (const [id, { tiles, bytes, firstTileMs }] of layers) {
        out[id] = { tiles, bytes, firstTileMs };
      }
      return { fps, layers: out };
    },
  };
}

type ResourceLike = Pick<PerformanceResourceTiming, "name" | "encodedBodySize" | "responseEnd">;

export function ingestEntries(store: PerfStore, entries: Iterable<ResourceLike>): void {
  for (const item of entries) {
    // Benchmark downloads are measured by the benchmark itself, not as globe traffic.
    if (BENCH_MARK_RE.test(item.name)) continue;
    const info = parseTileUrl(item.name);
    if (info) store.recordTile(info.layerId, item.encodedBodySize, item.responseEnd);
  }
}

/** One store for the whole page: the globe writes into it, the overlay reads from it. */
export const perfStore = createPerfStore();

/** Watch tile downloads; returns the function that stops watching. */
export function observeTileResources(store: PerfStore = perfStore): () => void {
  if (typeof PerformanceObserver === "undefined") return () => undefined;
  const observer = new PerformanceObserver((list) =>
    ingestEntries(store, list.getEntries() as PerformanceResourceTiming[]),
  );
  try {
    observer.observe({ type: "resource", buffered: false });
  } catch {
    return () => undefined;
  }
  return () => observer.disconnect();
}
