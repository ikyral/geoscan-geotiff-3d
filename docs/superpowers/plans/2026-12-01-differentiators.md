# Differentiators Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the jury criteria visible in one click each: explainable classification (B), live performance panel with benchmark and export (A+F), DEM as 3D terrain (C), scripted demo tour (G).

**Architecture:** The backend classifier records its decision path; the tiler gains a float32 heightmap endpoint reusing its overview-aware reader. The frontend adds an inspector section (tree), a globe overlay (performance), a terrain provider in `GlobeViewer`, and a tour driver over the existing workspace actions.

**Tech Stack:** FastAPI, rasterio/rio-tiler, numpy; React 18, TypeScript, CesiumJS 1.147, Vitest.

**Spec:** `docs/differentiators.md`

## Global Constraints

- Every step ends green: `cd frontend && npm run lint && npm run format:check && npm run typecheck && npm test && npm run build`; backend `uv run ruff check . && uv run ruff format --check . && uv run mypy app && uv run pytest`.
- `VITE_API_MOCK=true` keeps working for every feature.
- No new dependencies, no Cesium Ion token.
- Contract changes are additive and land in `contracts/openapi.json`, `backend/app/schemas.py`, `frontend/src/types/api.ts` together; mock data regenerated with `scratchpad/regen.sh`.
- UI copy in Russian, code in English; tokens from `styles/tokens.css`.

## Review Focus

1. A layer from an older server without `classification_trace` → the tree section shows features only, never crashes (test in Task 2).
2. Terrain requested for tiles far outside the DEM → no network request, flat tile (test in Task 6).
3. Heightmap of an all-NoData DEM (Magadan) → all NaN → flat 0 heights, not a crash (test in Task 5).
4. Benchmark while the server is offline → row marked failed, table still renders and exports (test in Task 4).
5. Tour on a catalog missing a scripted file → step skipped, tour continues (test in Task 7).

---

### Task 1: Classification trace in the backend

**Files:** Modify `backend/app/schemas.py`, `backend/app/services/classifier.py`, `contracts/openapi.json`, `frontend/src/types/api.ts`. Test `backend/tests/test_classification_trace.py`.

**Interfaces:**
- Produces: `ClassificationStep(id: str, question: str, passed: bool, evidence: str)`; `LayerDetail.classification_trace: list[ClassificationStep] = []`; `ClassificationResult.trace`.
- Step ids in decision order: `palette`, `discrete_values`, `rgb_uint8`, `single_band`, `elevation_signal`, `thermal_signal`, `index_range`, `multispectral`; informational ids: `alpha_mask`, `nir_rededge`.

- [ ] Test: RGB uint8 file → trace ids start `palette(False)`, `rgb_uint8(True)` and stop; DEM → `single_band(True)`, `elevation_signal(True)` with evidence containing `-32767`; Micasense synthetic → last step `multispectral(True)`, and `nir_rededge` evidence names band 5; thermal → `thermal_signal(True)`.
- [ ] Implement: `classify_raster` appends steps as it evaluates each rule; inspector adds `alpha_mask` when an alpha band exists.
- [ ] Contract + TS types; run backend checks; commit.

### Task 2: Decision tree panel

**Files:** Create `frontend/src/components/ClassificationTree.tsx` + `.module.css`; modify `App.tsx`. Test `frontend/src/__tests__/ClassificationTree.test.tsx`.

**Interfaces:** Consumes `LayerDetail.classification_trace?`. Produces `<ClassificationTree detail={LayerDetail} />`.

- [ ] Test: features row shows dtype, data bands, alpha, nodata, CRS (Custom CRS flag), size, COG/overviews; the five kinds are listed simple → complex with the chosen one marked `aria-current`; each trace step renders with yes/no and evidence; missing trace → features only.
- [ ] Implement; place it first in the inspector under the title; regenerate mocks (landcover gets a hand-written trace); commit.

### Task 3: Performance store and overlay

**Files:** Create `frontend/src/utils/perf.ts`, `frontend/src/components/PerfPanel.tsx` + `.module.css`; modify `GlobeViewer.tsx`, `App.tsx`. Test `frontend/src/__tests__/perf.test.ts`.

**Interfaces:**
- `parseTileUrl(url: string): { layerId: string; z: number } | null`
- `perfStore`: `markLayerShown(id)`, `recordTile(id, bytes, responseEnd)`, `recordFrame(t)`, `subscribe`, `getSnapshot(): PerfSnapshot` with `fps`, per-layer `{ tiles, bytes, firstTileMs | null }`.
- `GlobeViewer` calls `markLayerShown` when it creates a layer's imagery and `recordFrame` on `postRender`; a `PerformanceObserver` on `resource` entries feeds `recordTile` with `encodedBodySize`.

- [ ] Test: parse `/tiles/ab12/17/1/2.png?x=1` and a terrain URL; first tile time = first responseEnd after markLayerShown; bytes accumulate; FPS = frames within the last 1000 ms.
- [ ] Implement store + overlay toggle «Скорость» on the globe: FPS, and per visible layer processing time, first tile, tiles, downloaded vs file size with %; commit.

### Task 4: Benchmark with CSV / Markdown export

**Files:** Create `frontend/src/utils/benchmark.ts`, `frontend/src/components/BenchmarkTable.tsx`; modify `PerfPanel.tsx`. Test `frontend/src/__tests__/benchmark.test.ts`.

**Interfaces:**
- `fitTile(bounds): { z: number; x: number; y: number }` (zoom where bounds span ≈3 tiles).
- `runBenchmark(layers: LayerDetail[], fetchTile: (url) => Promise<{ bytes: number }>, now = performance.now): Promise<BenchmarkRow[]>`; `BenchmarkRow = { id, name, kind, tier, processingMs, firstTileMs, blockMs, tiles, bytes, fileBytes, ok, error? }`; fetches the center tile, then the 3×3 block around it.
- `toCsv(rows)`, `toMarkdown(rows)`.

- [ ] Test: fake fetch with fixed delays → row values; failing fetch → `ok=false`, others continue; CSV escapes the Cyrillic name with spaces and commas; Markdown has a header row.
- [ ] Implement; mock mode times `renderMockTile` instead of fetch; commit.

### Task 5: Heightmap endpoint

**Files:** Modify `backend/app/services/tiler.py` (extract `_read_bounds_raw` from `_read_tile_raw`, add `render_heightmap`), `backend/app/api/tiles.py`, `contracts/openapi.json`. Test `backend/tests/test_terrain.py`.

**Interfaces:** `GET /tiles/{layer_id}/terrain/{z}/{x}/{y}.f32` → `application/octet-stream`, 65×65 little-endian float32 row-major north→south, vertex (i, j) at the tile corner grid, NaN = no data; 400 for non-DEM layers; 404 unknown layer. `TileService.render_heightmap(record, z, x, y, size=65) -> bytes`, LRU-cached per layer generation.

- [ ] Test: synthetic DEM (values = 100 + column) → 16900 bytes, values in DEM range at center, NaN outside; RGB layer → 400; all-NoData DEM → all NaN.
- [ ] Implement; commit.

### Task 6: Terrain in the globe

**Files:** Create `frontend/src/utils/terrain.ts`, `frontend/src/components/TerrainControls.tsx`; modify `GlobeViewer.tsx`, `App.tsx`, `utils/mockTiles.ts` (export the height field). Test `frontend/src/__tests__/terrain.test.ts`.

**Interfaces:** `toRelativeHeights(raw: Float32Array, base: number): Float32Array` (NaN → 0, `h - base`, clamped ≥ 0); `rectIntersectsBounds(rectDeg, bounds): boolean`; `GlobeViewer` prop `terrain: { layer: LayerDetail; exaggeration: number } | null` → `CustomHeightmapTerrainProvider` (65×65, `WebMercatorTilingScheme`), `scene.verticalExaggeration`; `TerrainControls` (toggle «Рельеф в 3D», slider 1–10×) for `dem_elevation` layers with valid pixels.

- [ ] Test: relative heights; outside-bounds tile resolves to zeros without calling fetch; controls call back with the layer and exaggeration.
- [ ] Implement, enabling terrain flies the camera with pitch −35°; commit.

### Task 7: Demo tour

**Files:** Create `frontend/src/utils/tour.ts`, `frontend/src/components/DemoTour.tsx`; modify `App.tsx`. Test `frontend/src/__tests__/tour.test.tsx`.

**Interfaces:** `TOUR_STEPS: TourStep[]` with `{ file, caption, preset?, terrain? }`; `<DemoTour layers details onStep={(step) => void} />` with next / previous / stop and a caption card.

- [ ] Steps: Banjaluka (simple RGB, datum from file, 84 m), Thermal (palette + legend), CIR (alpha mask), Micasense NDVI (detected NIR band), Mongolia DEM in 3D ×3, Magadan (Custom CRS, default Pulkovo shift, empty data).
- [ ] Test: steps resolve by file name; a missing file is skipped; stop restores nothing destructive.
- [ ] Implement; commit.
