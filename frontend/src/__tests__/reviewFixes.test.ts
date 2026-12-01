import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError, apiClient, describeError } from "../api/client";
import { MOCK_LAYERS, MOCK_PRESETS } from "../api/mockData";
import { MAX_POLL_FAILURES, POLL_INTERVAL_MS, useLayerWorkspace } from "../hooks/useLayerWorkspace";
import type { HealthResponse, LayerDetail, LayerSummary } from "../types/api";
import { runBenchmark, toCsv, type BenchmarkRow } from "../utils/benchmark";
import { createPerfStore, ingestEntries, parseTileUrl } from "../utils/perf";
import { buildQuickPresets, validateExpression } from "../utils/spectral";
import { HEIGHTMAP_SIZE, makeHeightCallback, rectIntersectsBounds } from "../utils/terrain";

const HEALTH: HealthResponse = {
  status: "ok",
  version: "0.1.0",
  gdal_version: "3.12",
  layers_ready: 1,
};

const byName = (name: string): LayerDetail => {
  const layer = MOCK_LAYERS.find((l) => l.name === name);
  if (!layer) throw new Error(`no mock layer ${name}`);
  return structuredClone(layer);
};

function detailOf(overrides: Partial<LayerDetail>): LayerDetail {
  return { ...structuredClone(MOCK_LAYERS[1]), ...overrides };
}

const summaryOf = (detail: LayerDetail): LayerSummary => ({ ...detail });

describe("jury files in demo data: classification, alpha mask, indices", () => {
  it("Micasense: NIR is band 5 (B,G,R,RE,NIR), alpha 6 is a mask, not data", () => {
    const layer = byName("Micasence_REDEDGE.tif");
    expect(layer.raster_kind).toBe("multispectral");
    expect(layer.complexity_tier).toBe("complex");
    expect(layer.data_bands).toEqual([1, 2, 3, 4, 5]);
    expect(layer.alpha_band).toBe(6);
    const presets = Object.fromEntries(layer.spectral_presets.map((p) => [p.id, p]));
    expect(presets.ndvi.expression).toBe("(b5-b3)/(b5+b3)");
    expect(presets.ndre.expression).toBe("(b5-b4)/(b5+b4)");
    expect(presets.ndvi.rescale).toBe("-0.03,0.36");
    const step = (layer.classification_trace ?? []).find((s) => s.id === "nir_rededge");
    expect(step?.evidence).toMatch(/NIR = канал 5, RedEdge = канал 4/);
    // One-click buttons take the layer's own presets, not a guess from band names.
    const quick = Object.fromEntries(
      buildQuickPresets(layer, MOCK_PRESETS.expressions).map((p) => [p.id, p]),
    );
    expect(quick.ndvi.params?.expression).toBe("(b5-b3)/(b5+b3)");
  });

  it("CIR: alpha band 4 masks the 65535 background, stretch and NDVI come from α>0", () => {
    const layer = byName("15 квартал 10 выдел ОРТО CIR.tif");
    expect(layer.alpha_band).toBe(4);
    expect(layer.data_bands).toEqual([1, 2, 3]);
    for (const stat of layer.bands_stats) {
      expect(stat.p98).toBeLessThan(65535);
      expect(stat.valid_percent).toBeLessThan(1);
    }
    const ndvi = layer.spectral_presets.find((p) => p.id === "ndvi");
    expect(ndvi?.expression).toBe("(b1-b2)/(b1+b2)");
    expect(ndvi?.rescale).toBe("-0.03,0.18");
  });

  it("Thermal: the 16-bit alpha is not a data band; stretch p2–p98 = 8175…8312", () => {
    const layer = byName("Thermal_Gray.tif");
    expect(layer.raster_kind).toBe("single_band_continuous");
    expect(layer.sub_kind).toBe("thermal");
    expect(layer.data_bands).toEqual([1]);
    expect(layer.alpha_band).toBe(2);
    expect(layer.default_render_params.rescale).toBe("8175,8312");
  });

  it("Magadan: custom CRS without valid pixels keeps the Pulkovo default shift", () => {
    const layer = byName("P376_2207_MagadanNatalka_DEM-1-8.tif");
    expect(layer.processing_flags.is_custom_crs).toBe(true);
    expect(layer.bands_stats[0].valid_percent).toBe(0);
    expect(layer.datum_shift?.source).toBe("default");
    expect(layer.datum_shift?.shift_meters).toBeCloseTo(126.9, 1);
  });

  it("index expressions accept only existing bands", () => {
    expect(validateExpression("(b5-b3)/(b5+b3)", 6)).toBeNull();
    expect(validateExpression("(b7-b3)/(b7+b3)", 6)).not.toBeNull();
    expect(validateExpression("b0+1", 6)).not.toBeNull();
    expect(validateExpression("__import__('os')", 6)).not.toBeNull();
  });
});

describe("error texts for 400 / 413 / 500", () => {
  it("keeps the code for client errors and hides server internals", () => {
    expect(describeError(new ApiError(400, "Invalid expression"), "Не удалось")).toBe(
      "Не удалось (ошибка 400)",
    );
    expect(describeError(new ApiError(413, "<html>413</html>"), "Не удалось")).toBe(
      "Не удалось (ошибка 413)",
    );
    expect(describeError(new ApiError(500, "Traceback ..."), "Не удалось")).toMatch(
      /Сервер временно недоступен \(ошибка 500\)/,
    );
  });
});

describe("useLayerWorkspace races and polling", () => {
  beforeEach(() => {
    apiClient.setMockMode(false);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.spyOn(apiClient, "getHealth").mockResolvedValue(HEALTH);
    vi.spyOn(apiClient, "getPresets").mockResolvedValue(structuredClone(MOCK_PRESETS));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("stops polling a layer whose status keeps failing with 400 and says so", async () => {
    const pending = detailOf({ id: "bad-poll", name: "кривой файл.tif", status: "converting" });
    vi.spyOn(apiClient, "listLayers").mockResolvedValue([summaryOf(pending)]);
    const detail = vi
      .spyOn(apiClient, "getLayerDetail")
      .mockRejectedValue(new ApiError(400, "Bad request"));

    const { result } = renderHook(() => useLayerWorkspace(false));
    await waitFor(() => expect(result.current.layers).toHaveLength(1));
    for (let i = 0; i < MAX_POLL_FAILURES; i += 1) {
      await act(() => vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS));
    }
    await waitFor(() => expect(result.current.error).toMatch(/кривой файл\.tif.*ошибка 400/));

    const calls = detail.mock.calls.length;
    await act(() => vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 4));
    expect(detail.mock.calls.length).toBe(calls);
  });

  it("a 500 while polling switches to offline mode instead of a silent loop", async () => {
    const pending = detailOf({ id: "srv-500", status: "converting" });
    const list = vi.spyOn(apiClient, "listLayers").mockResolvedValue([summaryOf(pending)]);
    vi.spyOn(apiClient, "getLayerDetail").mockRejectedValue(new ApiError(500, "HTTP 500"));

    const { result } = renderHook(() => useLayerWorkspace(false));
    await waitFor(() => expect(result.current.layers).toHaveLength(1));
    list.mockRejectedValue(new ApiError(500, "HTTP 500"));
    await act(() => vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS));
    await waitFor(() => expect(result.current.offline).toBe(true));
  });

  it("a list answer sent before a delete does not bring the layer back", async () => {
    const layer = detailOf({ id: "del-race", status: "ready" });
    let answerStale: ((list: LayerSummary[]) => void) | undefined;
    const list = vi.spyOn(apiClient, "listLayers").mockResolvedValue([summaryOf(layer)]);
    vi.spyOn(apiClient, "getLayerDetail").mockResolvedValue(structuredClone(layer));
    vi.spyOn(apiClient, "deleteLayer").mockResolvedValue(undefined);

    const { result } = renderHook(() => useLayerWorkspace(false));
    await waitFor(() => expect(result.current.layers).toHaveLength(1));

    // A refresh (rescan, poll) is in flight when the user deletes the layer.
    list.mockImplementationOnce(() => new Promise((resolve) => (answerStale = resolve)));
    let pendingRefresh: Promise<unknown> | undefined;
    act(() => {
      pendingRefresh = result.current.retry();
    });
    list.mockResolvedValue([]);
    await act(() => result.current.deleteLayer("del-race"));
    expect(result.current.layers).toHaveLength(0);

    await act(async () => {
      answerStale?.([summaryOf(layer)]);
      await pendingRefresh;
    });
    expect(result.current.layers).toHaveLength(0);
  });

  it("a detail answer sent before a datum change does not restore the old footprint", async () => {
    const before = detailOf({ id: "msk", status: "ready", bounds_wgs84: [147, 61, 147.01, 61.01] });
    const after: LayerDetail = { ...before, bounds_wgs84: [147.002, 61.001, 147.012, 61.011] };
    vi.spyOn(apiClient, "listLayers").mockResolvedValue([summaryOf(before)]);
    // The first detail request (initial selection) is slow and answers after the PUT.
    let answerStale: ((d: LayerDetail) => void) | undefined;
    vi.spyOn(apiClient, "getLayerDetail").mockImplementation(
      () => new Promise((resolve) => (answerStale = resolve)),
    );
    vi.spyOn(apiClient, "updateLayerDatum").mockResolvedValue(structuredClone(after));

    const { result } = renderHook(() => useLayerWorkspace(false));
    await waitFor(() => expect(answerStale).toBeDefined());

    await act(() => result.current.updateDatum("msk", [0, 0, 0, 0, 0, 0, 0]));
    expect(result.current.details.msk.bounds_wgs84).toEqual(after.bounds_wgs84);

    await act(async () => answerStale?.(structuredClone(before)));
    expect(result.current.details.msk.bounds_wgs84).toEqual(after.bounds_wgs84);
  });
});

describe("terrain, perf and benchmark edge cases", () => {
  it("terrain tiles meet a DEM that crosses the antimeridian", () => {
    const chukotka: [number, number, number, number] = [179.5, 65, -179.5, 66];
    expect(rectIntersectsBounds([179.8, 65.2, 179.9, 65.3], chukotka)).toBe(true);
    expect(rectIntersectsBounds([-179.9, 65.2, -179.8, 65.3], chukotka)).toBe(true);
    expect(rectIntersectsBounds([0, 65.2, 1, 65.3], chukotka)).toBe(false);
  });

  it("a terrain answer of the wrong size stays flat and is reported", async () => {
    const onError = vi.fn();
    const callback = makeHeightCallback({
      bounds: [0, 0, 1, 1],
      base: 0,
      tileRect: () => [0, 0, 1, 1],
      fetchHeights: async () => new Float32Array(10).fill(5),
      onError,
    });
    const heights = await callback(0, 0, 10);
    expect(heights).toHaveLength(HEIGHTMAP_SIZE * HEIGHTMAP_SIZE);
    expect(heights.every((h) => h === 0)).toBe(true);
    expect(onError).toHaveBeenCalledOnce();
  });

  it("perf ignores malformed URLs and benchmark traffic", () => {
    expect(parseTileUrl("http://x/tiles/%E0%A4%A/1/2/3.png")).toBeNull();
    const store = createPerfStore();
    ingestEntries(store, [
      {
        name: "http://x/tiles/abc/18/1/2.png?bidx=1&bench=1",
        encodedBodySize: 999,
        responseEnd: 1,
      },
      { name: "http://x/tiles/abc/18/1/2.png?bidx=1", encodedBodySize: 10, responseEnd: 2 },
    ]);
    expect(store.snapshot(10).layers.abc).toMatchObject({ tiles: 1, bytes: 10 });
  });

  it("benchmark neighbours stay on the tile grid", async () => {
    const world = { ...structuredClone(MOCK_LAYERS[0]), bounds_wgs84: [-180, -85, 180, 85] };
    const asked: Array<[number, number, number]> = [];
    const [row] = await runBenchmark([world as LayerDetail], async (_l, z, x, y) => {
      asked.push([z, x, y]);
      return 1;
    });
    expect(row.ok).toBe(true);
    for (const [z, x, y] of asked) {
      expect(x).toBeGreaterThanOrEqual(0);
      expect(y).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThan(2 ** z);
      expect(y).toBeLessThan(2 ** z);
    }
  });

  it("CSV cells cannot start a formula and keep Cyrillic names intact", () => {
    const row: BenchmarkRow = {
      id: "a",
      name: "=HYPERLINK(1)",
      kind: "rgb_ortho",
      tier: "simple",
      processingMs: 1,
      zeroCopy: true,
      firstTileMs: 1,
      blockMs: 1,
      tiles: 1,
      bytes: 1,
      fileBytes: 1,
      ok: true,
    };
    const csv = toCsv([row, { ...row, name: "15 квартал, ОРТО\rCIR.tif" }]);
    expect(csv).toContain("\n'=HYPERLINK(1),");
    expect(csv).toContain('"15 квартал, ОРТО\rCIR.tif"');
  });
});
