import { Cartographic, GeographicTilingScheme } from "cesium";

import type { LayerDetail } from "../types/api";
import type { DegreeRectangle } from "./mockTiles";
import { splitLonIntervals } from "./terrainHelpers";

const MIN_PRELOAD_GEO_LEVEL = 4;
const MAX_PRELOAD_GEO_LEVEL = 12;
const DEFAULT_MAX_LOCAL_CACHE_ENTRIES = 128;
const GEO_TILING_SCHEME = new GeographicTilingScheme();

function clampInt(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(value)));
}

/**
 * Estimate the GeographicTilingScheme LOD level matching the current viewport span,
 * clamped to `[4, 12]`.
 */
export function estimateGeoLevelForRect(rect: DegreeRectangle): number {
  const lonSpan = Math.max(1e-6, Math.abs(rect.east - rect.west));
  const latSpan = Math.max(1e-6, Math.abs(rect.north - rect.south));
  const span = Math.max(lonSpan, latSpan);
  // At level 0, one GeographicTilingScheme tile covers 180 deg x 180 deg.
  // Aim for ~2-4 tiles across the viewport span.
  const rawLevel = Math.log2(180 / span) + 1;
  if (!Number.isFinite(rawLevel)) return MIN_PRELOAD_GEO_LEVEL;
  return clampInt(rawLevel, MIN_PRELOAD_GEO_LEVEL, MAX_PRELOAD_GEO_LEVEL);
}

/**
 * Return ordered coarse-to-fine LOD levels to warm so ancestors and target tiles
 * are both present in cache when switching from flat globe to 3D terrain.
 */
export function computePreloadLevels(targetLevel: number): number[] {
  const clampedTarget = clampInt(targetLevel, MIN_PRELOAD_GEO_LEVEL, MAX_PRELOAD_GEO_LEVEL);
  const coarse = Math.max(MIN_PRELOAD_GEO_LEVEL, clampedTarget - 2);
  return coarse < clampedTarget ? [coarse, clampedTarget] : [clampedTarget];
}

/**
 * Compute overlapping GeographicTilingScheme `.f32` tile URLs for a local DEM layer
 * within `rect` at `targetLevel`, capped at `maxTiles` centered on the overlap.
 */
export function collectLocalDemPreloadUrls(
  layer: Pick<LayerDetail, "bounds_wgs84" | "width" | "height">,
  rect: DegreeRectangle,
  targetLevel: number,
  urlTemplate: string,
  maxTiles = 12,
  tileSize = 65,
): string[] {
  if (!layer.bounds_wgs84 || !urlTemplate || maxTiles <= 0) return [];

  const [layerWest, layerSouth, layerEast, layerNorth] = layer.bounds_wgs84;
  const clampedSouth = Math.max(-90, Math.min(90, layerSouth));
  const clampedNorth = Math.max(-90, Math.min(90, layerNorth));

  const overlapSouth = Math.max(clampedSouth, Math.max(-90, rect.south));
  const overlapNorth = Math.min(clampedNorth, Math.min(90, rect.north));
  if (overlapSouth >= overlapNorth) return [];

  const spanLon = Math.max(
    1e-9,
    layerWest <= layerEast ? layerEast - layerWest : 180 - layerWest + (layerEast + 180),
  );
  const spanLat = Math.max(1e-9, clampedNorth - clampedSouth);
  const pixelDeg = Math.min(
    spanLon / Math.max(1, layer.width),
    spanLat / Math.max(1, layer.height),
  );
  const intervals = Math.max(1, tileSize - 1);
  const rawMax = Math.ceil(Math.log2(180 / (intervals * pixelDeg)));
  const demMaxLevel = Math.min(16, Math.max(12, Number.isFinite(rawMax) ? rawMax : 15));
  const demSpan = Math.max(spanLon, spanLat);
  const rawMin = Math.floor(Math.log2(180 / (demSpan * 4))) - 2;
  const demMinFetchLevel = Math.min(demMaxLevel, Math.max(1, Number.isFinite(rawMin) ? rawMin : 1));
  const level = clampInt(targetLevel, demMinFetchLevel, demMaxLevel);

  const layerIntervals = splitLonIntervals(
    Math.max(-180, Math.min(180, layerWest)),
    Math.max(-180, Math.min(180, layerEast)),
  );
  const viewIntervals = splitLonIntervals(
    Math.max(-180, Math.min(180, rect.west)),
    Math.max(-180, Math.min(180, rect.east)),
  );

  const candidates: Array<{ x: number; y: number; dist2: number }> = [];
  const seen = new Set<string>();

  for (const [lw, le] of layerIntervals) {
    for (const [vw, ve] of viewIntervals) {
      const ow = Math.max(lw, vw);
      const oe = Math.min(le, ve);
      if (ow >= oe) continue;

      const sw = GEO_TILING_SCHEME.positionToTileXY(
        Cartographic.fromDegrees(ow, overlapSouth),
        level,
      );
      const ne = GEO_TILING_SCHEME.positionToTileXY(
        Cartographic.fromDegrees(oe, overlapNorth),
        level,
      );
      if (!sw || !ne) continue;

      const minX = Math.min(sw.x, ne.x);
      const maxX = Math.max(sw.x, ne.x);
      const minY = Math.min(sw.y, ne.y);
      const maxY = Math.max(sw.y, ne.y);
      const centerX = (minX + maxX) * 0.5;
      const centerY = (minY + maxY) * 0.5;

      for (let y = minY; y <= maxY; y += 1) {
        for (let x = minX; x <= maxX; x += 1) {
          const key = `${level}/${x}/${y}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const dx = x - centerX;
          const dy = y - centerY;
          candidates.push({ x, y, dist2: dx * dx + dy * dy });
        }
      }
    }
  }

  candidates.sort((a, b) => a.dist2 - b.dist2);
  return candidates
    .slice(0, maxTiles)
    .map(({ x, y }) =>
      urlTemplate.replace("{z}", String(level)).replace("{x}", String(x)).replace("{y}", String(y)),
    );
}

/**
 * Prefetch local DEM `.f32` tiles into an LRU `Map<string, Float32Array>` with bounded concurrency,
 * skipping URLs already cached and ignoring errors/aborts silently.
 */
export async function preloadLocalDemTiles(
  urls: string[],
  cache: Map<string, Float32Array>,
  expectedSize: number,
  signal?: AbortSignal,
  concurrency = 3,
  maxEntries = DEFAULT_MAX_LOCAL_CACHE_ENTRIES,
): Promise<void> {
  if (signal?.aborted || urls.length === 0) return;

  const pending = urls.filter((url) => !cache.has(url));
  if (pending.length === 0) return;

  const expectedBytes = expectedSize * expectedSize * 4;
  const workerCount = Math.max(1, Math.min(concurrency, pending.length));
  let cursor = 0;

  const runWorker = async () => {
    while (!signal?.aborted) {
      const idx = cursor;
      cursor += 1;
      if (idx >= pending.length) return;
      const url = pending[idx];
      if (cache.has(url)) continue;

      try {
        const response = await fetch(url, { signal });
        if (!response.ok || signal?.aborted) continue;
        const buf = await response.arrayBuffer();
        if (signal?.aborted || buf.byteLength !== expectedBytes) continue;
        if (cache.has(url)) {
          cache.delete(url);
        } else if (cache.size >= maxEntries) {
          const oldest = cache.keys().next().value;
          if (oldest !== undefined) cache.delete(oldest);
        }
        cache.set(url, new Float32Array(buf));
      } catch {
        // Preloading is best-effort; ignore network/abort failures silently.
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
}
