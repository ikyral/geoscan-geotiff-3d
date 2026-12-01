import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError, apiClient } from "../api/client";
import { MOCK_LAYERS, MOCK_PRESETS } from "../api/mockData";
import {
  POLL_INTERVAL_MS,
  RECONNECT_INTERVAL_MS,
  useLayerWorkspace,
} from "../hooks/useLayerWorkspace";
import type { HealthResponse, LayerDetail, LayerSummary } from "../types/api";

const HEALTH: HealthResponse = {
  status: "ok",
  version: "0.1.0",
  gdal_version: "3.10",
  layers_ready: 1,
};

function detailOf(overrides: Partial<LayerDetail>): LayerDetail {
  return { ...structuredClone(MOCK_LAYERS[1]), ...overrides };
}

function summaryOf(detail: LayerDetail): LayerSummary {
  return { ...detail };
}

describe("useLayerWorkspace with a real server", () => {
  beforeEach(() => {
    apiClient.setMockMode(false);
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("loads colormap presets once the server comes back online", async () => {
    let online = false;
    const offline = () => Promise.reject(new ApiError(502, "HTTP 502"));
    vi.spyOn(apiClient, "getHealth").mockImplementation(() =>
      online ? Promise.resolve(HEALTH) : offline(),
    );
    vi.spyOn(apiClient, "listLayers").mockImplementation(() =>
      online ? Promise.resolve([]) : offline(),
    );
    vi.spyOn(apiClient, "getPresets").mockImplementation(() =>
      online ? Promise.resolve(structuredClone(MOCK_PRESETS)) : offline(),
    );

    const { result } = renderHook(() => useLayerWorkspace(false));
    await waitFor(() => expect(result.current.offline).toBe(true));
    expect(result.current.presets).toBeNull();

    online = true;
    await act(() => vi.advanceTimersByTimeAsync(RECONNECT_INTERVAL_MS));

    await waitFor(() => expect(result.current.presets?.colormaps.length).toBeGreaterThan(0));
  });

  it("takes default render params from the ready detail, not from the pending one", async () => {
    const pending = detailOf({
      id: "upload-1",
      status: "converting",
      progress: 40,
      default_render_params: { ...MOCK_LAYERS[1].default_render_params, colormap: null },
    });
    const ready = detailOf({ id: "upload-1", status: "ready", progress: 100 });
    let current = pending;
    vi.spyOn(apiClient, "getHealth").mockResolvedValue(HEALTH);
    vi.spyOn(apiClient, "getPresets").mockResolvedValue(structuredClone(MOCK_PRESETS));
    vi.spyOn(apiClient, "listLayers").mockImplementation(async () => [summaryOf(current)]);
    vi.spyOn(apiClient, "getLayerDetail").mockImplementation(async () => structuredClone(current));

    const { result } = renderHook(() => useLayerWorkspace(false));
    await waitFor(() => expect(result.current.layers).toHaveLength(1));
    await act(() => vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS));
    await waitFor(() => expect(result.current.renderParams["upload-1"]?.colormap).toBeNull());

    current = ready;
    await act(() => vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS));

    await waitFor(() =>
      expect(result.current.renderParams["upload-1"]).toEqual(ready.default_render_params),
    );
  });

  it("shows an uploaded layer that the list reports ready before the poll does", async () => {
    const ready = detailOf({ id: "upload-2", status: "ready", progress: 100 });
    vi.spyOn(apiClient, "getHealth").mockResolvedValue(HEALTH);
    vi.spyOn(apiClient, "getPresets").mockResolvedValue(structuredClone(MOCK_PRESETS));
    const list = vi.spyOn(apiClient, "listLayers").mockResolvedValue([]);
    vi.spyOn(apiClient, "getLayerDetail").mockResolvedValue(structuredClone(ready));

    const { result } = renderHook(() => useLayerWorkspace(false));
    await waitFor(() => expect(result.current.health).not.toBeNull());

    list.mockResolvedValue([summaryOf(ready)]);
    act(() => result.current.handleUploaded([{ ...summaryOf(ready), status: "queued" }]));

    await waitFor(() => expect(result.current.viewState["upload-2"]?.visible).toBe(true));
    expect(result.current.selectedId).toBe("upload-2");
    expect(result.current.flyTarget?.layer.id).toBe("upload-2");
  });

  it("switches to offline mode when the server drops while a layer is processing", async () => {
    const pending = detailOf({ id: "upload-3", status: "converting", progress: 40 });
    let online = true;
    const maybe = <T>(value: T) =>
      online ? Promise.resolve(value) : Promise.reject(new ApiError(502, "HTTP 502"));
    vi.spyOn(apiClient, "getHealth").mockImplementation(() => maybe(HEALTH));
    vi.spyOn(apiClient, "getPresets").mockResolvedValue(structuredClone(MOCK_PRESETS));
    vi.spyOn(apiClient, "listLayers").mockImplementation(() => maybe([summaryOf(pending)]));
    vi.spyOn(apiClient, "getLayerDetail").mockImplementation(() => maybe(structuredClone(pending)));

    const { result } = renderHook(() => useLayerWorkspace(false));
    await waitFor(() => expect(result.current.layers).toHaveLength(1));

    online = false;
    await act(() => vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS));

    await waitFor(() => expect(result.current.offline).toBe(true));
    expect(result.current.error).toMatch(/Сервер не отвечает/);
  });

  it("removes a deleted layer locally even when the follow-up refresh fails", async () => {
    const uploaded = detailOf({ id: "upload-4", source: "uploaded" });
    const list = vi.spyOn(apiClient, "listLayers").mockResolvedValue([summaryOf(uploaded)]);
    vi.spyOn(apiClient, "getHealth").mockResolvedValue(HEALTH);
    vi.spyOn(apiClient, "getPresets").mockResolvedValue(structuredClone(MOCK_PRESETS));
    vi.spyOn(apiClient, "getLayerDetail").mockResolvedValue(structuredClone(uploaded));
    vi.spyOn(apiClient, "deleteLayer").mockResolvedValue(undefined);

    const { result } = renderHook(() => useLayerWorkspace(false));
    await waitFor(() => expect(result.current.layers).toHaveLength(1));

    list.mockRejectedValue(new ApiError(0, "Нет связи с сервером"));
    await act(() => result.current.deleteLayer("upload-4"));

    expect(result.current.layers).toHaveLength(0);
    expect(result.current.details["upload-4"]).toBeUndefined();
    expect(result.current.toasts.map((t) => t.text)).toContain(`Слой «${uploaded.name}» удалён`);
  });
});

describe("useLayerWorkspace edge cases", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    apiClient.setMockMode(false);
  });

  it("stops the catalog skeleton when the list fails with a non-network error", async () => {
    apiClient.setMockMode(false);
    vi.spyOn(apiClient, "getHealth").mockResolvedValue(HEALTH);
    vi.spyOn(apiClient, "getPresets").mockResolvedValue(structuredClone(MOCK_PRESETS));
    vi.spyOn(apiClient, "listLayers").mockRejectedValue(
      new ApiError(200, "Сервер вернул некорректный ответ"),
    );

    const { result } = renderHook(() => useLayerWorkspace(false));

    await waitFor(() => expect(result.current.error).toBe("Сервер вернул некорректный ответ"));
    expect(result.current.offline).toBe(false);
    expect(result.current.listLoaded).toBe(true);
  });

  it("loads demo presets even if a server presets request was still hanging", async () => {
    apiClient.setMockMode(false);
    vi.spyOn(apiClient, "getHealth").mockResolvedValue(HEALTH);
    vi.spyOn(apiClient, "listLayers").mockResolvedValue([]);
    const presets = vi
      .spyOn(apiClient, "getPresets")
      .mockImplementation(() =>
        apiClient.isMockMode
          ? Promise.resolve(structuredClone(MOCK_PRESETS))
          : new Promise(() => undefined),
      );

    const { result, rerender } = renderHook(({ mock }) => useLayerWorkspace(mock), {
      initialProps: { mock: false },
    });
    await waitFor(() => expect(presets).toHaveBeenCalledTimes(1));

    apiClient.setMockMode(true);
    rerender({ mock: true });

    await waitFor(() => expect(result.current.presets).not.toBeNull());
  });

  it("fetches the detail of the selected layer when the list reports it ready first", async () => {
    apiClient.setMockMode(false);
    const pending = detailOf({ id: "conv-1", status: "converting", progress: 40 });
    const ready = detailOf({ id: "conv-1", status: "ready", progress: 100 });
    // Already ready, so the initial pick is spent on it and cannot mask the bug.
    const other = detailOf({ id: "other", status: "ready" });
    let current = pending;
    vi.spyOn(apiClient, "getHealth").mockResolvedValue(HEALTH);
    vi.spyOn(apiClient, "getPresets").mockResolvedValue(structuredClone(MOCK_PRESETS));
    vi.spyOn(apiClient, "listLayers").mockImplementation(async () => [
      summaryOf(other),
      summaryOf(current),
    ]);
    vi.spyOn(apiClient, "getLayerDetail").mockImplementation(async (id) =>
      structuredClone(id === "other" ? other : current),
    );

    const { result } = renderHook(() => useLayerWorkspace(false));
    await waitFor(() => expect(result.current.details.other).toBeDefined());
    act(() => result.current.selectLayer("conv-1"));
    await waitFor(() => expect(result.current.details["conv-1"]?.status).toBe("converting"));

    // A rescan or another upload refreshes the list before the poll ticks.
    current = ready;
    await act(() => result.current.retry());

    await waitFor(() => expect(result.current.selectedDetail?.status).toBe("ready"));
  });

  it("clears selectedId and terrainLayerId when a layer vanishes from applyList", async () => {
    apiClient.setMockMode(false);
    const dem = detailOf({ id: "dem-1", status: "ready" });
    let listData: LayerSummary[] = [summaryOf(dem)];
    vi.spyOn(apiClient, "getHealth").mockResolvedValue(HEALTH);
    vi.spyOn(apiClient, "getPresets").mockResolvedValue(structuredClone(MOCK_PRESETS));
    vi.spyOn(apiClient, "listLayers").mockImplementation(async () => listData);
    vi.spyOn(apiClient, "getLayerDetail").mockResolvedValue(structuredClone(dem));

    const { result } = renderHook(() => useLayerWorkspace(false));
    await waitFor(() => expect(result.current.selectedId).toBe("dem-1"));
    act(() => result.current.setTerrainLayer("dem-1", { flyTo: false }));
    await waitFor(() => expect(result.current.terrainLayerId).toBe("dem-1"));

    listData = [];
    await act(() => result.current.retry());

    expect(result.current.selectedId).toBeNull();
    expect(result.current.terrainLayerId).toBeNull();
  });

  it("rolls back terrainLayerId when ensureDetail fails or returns non-capable layer", async () => {
    apiClient.setMockMode(false);
    const demSummary: LayerSummary = {
      ...summaryOf(detailOf({ id: "dem-fail" })),
      raster_kind: "dem_elevation",
      status: "ready",
    };
    vi.spyOn(apiClient, "getHealth").mockResolvedValue(HEALTH);
    vi.spyOn(apiClient, "getPresets").mockResolvedValue(structuredClone(MOCK_PRESETS));
    vi.spyOn(apiClient, "listLayers").mockResolvedValue([demSummary]);
    const detailSpy = vi
      .spyOn(apiClient, "getLayerDetail")
      .mockRejectedValueOnce(new ApiError(500, "Server error"))
      .mockRejectedValueOnce(new ApiError(500, "Server error"));

    const { result } = renderHook(() => useLayerWorkspace(false));
    await waitFor(() => expect(result.current.layers).toHaveLength(1));

    act(() => result.current.setTerrainLayer("dem-fail", { flyTo: false }));
    await waitFor(() => expect(result.current.terrainLayerId).toBeNull());

    // Now return a layer that lacks bounds_wgs84 (not terrain-capable)
    detailSpy.mockResolvedValue(detailOf({ id: "dem-fail", bounds_wgs84: null }));
    act(() => result.current.setTerrainLayer("dem-fail", { flyTo: false }));
    await waitFor(() => expect(result.current.terrainLayerId).toBeNull());
  });

  it("ignores stale deleteLayer and rescan responses after mockMode toggle", async () => {
    apiClient.setMockMode(false);
    const uploaded = detailOf({ id: "u-1", source: "uploaded" });
    const healthSpy = vi.spyOn(apiClient, "getHealth").mockResolvedValue(HEALTH);
    const presetsSpy = vi
      .spyOn(apiClient, "getPresets")
      .mockResolvedValue(structuredClone(MOCK_PRESETS));
    const listSpy = vi.spyOn(apiClient, "listLayers").mockResolvedValue([summaryOf(uploaded)]);
    const detailSpy = vi
      .spyOn(apiClient, "getLayerDetail")
      .mockResolvedValue(structuredClone(uploaded));

    let resolveDelete!: () => void;
    vi.spyOn(apiClient, "deleteLayer").mockImplementation(
      () =>
        new Promise<void>((r) => {
          resolveDelete = r;
        }),
    );
    let resolveRescan!: (val: {
      discovered: number;
      already_indexed: number;
      queued_for_cog: number;
    }) => void;
    vi.spyOn(apiClient, "rescan").mockImplementation(
      () =>
        new Promise((r) => {
          resolveRescan = r;
        }),
    );

    const { result, rerender } = renderHook(({ mock }) => useLayerWorkspace(mock), {
      initialProps: { mock: false },
    });
    await waitFor(() => expect(result.current.layers).toHaveLength(1));

    let delPromise!: Promise<void>;
    let rescanPromise!: Promise<void>;
    act(() => {
      delPromise = result.current.deleteLayer("u-1");
      rescanPromise = result.current.rescan();
    });

    healthSpy.mockRestore();
    presetsSpy.mockRestore();
    listSpy.mockRestore();
    detailSpy.mockRestore();
    apiClient.setMockMode(true);
    rerender({ mock: true });
    await waitFor(() => expect(result.current.layers.length).toBe(MOCK_LAYERS.length));

    await act(async () => {
      resolveDelete();
      resolveRescan({ discovered: 99, already_indexed: 0, queued_for_cog: 0 });
      await Promise.all([delPromise, rescanPromise]);
    });

    expect(result.current.toasts).toHaveLength(0);
    expect(result.current.deletingIds).toHaveLength(0);
    expect(result.current.rescanning).toBe(false);
  });
});

describe("useLayerWorkspace in mock mode", () => {
  beforeEach(() => apiClient.setMockMode(true));
  afterEach(() => apiClient.setMockMode(false));

  it("flies to the first ready layer on start", async () => {
    const { result } = renderHook(() => useLayerWorkspace(true));

    await waitFor(() => expect(result.current.flyTarget?.layer.id).toBe("mock-rgb-banjaluka"));
  });
});

describe("useLayerWorkspace races found in the second review", () => {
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

  it("clears the selection when the selected layer disappears from the list", async () => {
    const kept = detailOf({ id: "kept" });
    const gone = detailOf({ id: "gone" });
    const list = vi
      .spyOn(apiClient, "listLayers")
      .mockResolvedValue([summaryOf(kept), summaryOf(gone)]);
    vi.spyOn(apiClient, "getLayerDetail").mockImplementation(async (id) =>
      structuredClone(id === "kept" ? kept : gone),
    );

    const { result } = renderHook(() => useLayerWorkspace(false));
    await waitFor(() => expect(result.current.layers).toHaveLength(2));
    act(() => result.current.selectLayer("gone"));
    await waitFor(() => expect(result.current.selectedDetail?.id).toBe("gone"));

    // The file was removed from the folder and "Обновить папку" pruned it.
    list.mockResolvedValue([summaryOf(kept)]);
    await act(() => result.current.retry());

    expect(result.current.selectedId).toBeNull();
  });

  it("loads the detail of a selected layer whose processing ended in an error", async () => {
    const pending = detailOf({ id: "bad", status: "converting", progress: 40 });
    const failed = detailOf({ id: "bad", status: "error", status_message: "Файл повреждён" });
    const other = detailOf({ id: "other" });
    let current = pending;
    vi.spyOn(apiClient, "listLayers").mockImplementation(async () => [
      summaryOf(other),
      summaryOf(current),
    ]);
    vi.spyOn(apiClient, "getLayerDetail").mockImplementation(async (id) =>
      structuredClone(id === "other" ? other : current),
    );

    const { result } = renderHook(() => useLayerWorkspace(false));
    await waitFor(() => expect(result.current.details.other).toBeDefined());
    act(() => result.current.selectLayer("bad"));
    await waitFor(() => expect(result.current.details.bad?.status).toBe("converting"));

    current = failed;
    await act(() => result.current.retry());

    await waitFor(() => expect(result.current.selectedDetail?.status).toBe("error"));
  });

  it("treats 404 on delete as already deleted and sends one request for a double click", async () => {
    const uploaded = detailOf({ id: "up-404", source: "uploaded" });
    vi.spyOn(apiClient, "listLayers").mockResolvedValue([summaryOf(uploaded)]);
    vi.spyOn(apiClient, "getLayerDetail").mockResolvedValue(structuredClone(uploaded));
    const remove = vi
      .spyOn(apiClient, "deleteLayer")
      .mockRejectedValue(new ApiError(404, "Layer not found."));

    const { result } = renderHook(() => useLayerWorkspace(false));
    await waitFor(() => expect(result.current.layers).toHaveLength(1));

    vi.mocked(apiClient.listLayers).mockResolvedValue([]);
    await act(() =>
      Promise.all([result.current.deleteLayer("up-404"), result.current.deleteLayer("up-404")]),
    );

    expect(remove).toHaveBeenCalledTimes(1);
    expect(result.current.layers).toHaveLength(0);
    expect(result.current.error).toBeNull();
  });

  it("does not bring back a layer deleted while its poll request was in flight", async () => {
    const pending = detailOf({ id: "poll-del", status: "converting", source: "uploaded" });
    vi.spyOn(apiClient, "listLayers").mockResolvedValue([summaryOf(pending)]);
    let answer: ((d: LayerDetail) => void) | undefined;
    vi.spyOn(apiClient, "getLayerDetail").mockImplementation(
      () => new Promise((resolve) => (answer = resolve)),
    );
    vi.spyOn(apiClient, "deleteLayer").mockResolvedValue(undefined);

    const { result } = renderHook(() => useLayerWorkspace(false));
    await waitFor(() => expect(result.current.layers).toHaveLength(1));
    await act(() => vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS));
    expect(answer).toBeDefined();

    vi.mocked(apiClient.listLayers).mockResolvedValue([]);
    await act(() => result.current.deleteLayer("poll-del"));
    await act(async () => answer?.(structuredClone(pending)));

    expect(result.current.details["poll-del"]).toBeUndefined();
    expect(result.current.renderParams["poll-del"]).toBeUndefined();
  });

  it("stops polling processing layers while the server is offline", async () => {
    const pending = detailOf({ id: "conv-off", status: "converting" });
    let online = true;
    const maybe = <T>(value: T) =>
      online ? Promise.resolve(value) : Promise.reject(new ApiError(0, "Нет связи с сервером"));
    vi.mocked(apiClient.getHealth).mockImplementation(() => maybe(HEALTH));
    vi.spyOn(apiClient, "listLayers").mockImplementation(() => maybe([summaryOf(pending)]));
    const detail = vi
      .spyOn(apiClient, "getLayerDetail")
      .mockImplementation(() => maybe(structuredClone(pending)));

    const { result } = renderHook(() => useLayerWorkspace(false));
    await waitFor(() => expect(result.current.layers).toHaveLength(1));
    online = false;
    await act(() => vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS));
    await waitFor(() => expect(result.current.offline).toBe(true));

    const before = detail.mock.calls.length;
    await act(() => vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 3));

    expect(detail.mock.calls.length).toBe(before);
  });

  it("does not take the selection away after a reconnect", async () => {
    const first = detailOf({ id: "first" });
    const mine = detailOf({ id: "mine", source: "uploaded" });
    let online = true;
    const maybe = <T>(value: T) =>
      online ? Promise.resolve(value) : Promise.reject(new ApiError(502, "HTTP 502"));
    vi.mocked(apiClient.getHealth).mockImplementation(() => maybe(HEALTH));
    // An empty catalog at start: the initial pick is still unspent.
    let layers: LayerSummary[] = [];
    vi.spyOn(apiClient, "listLayers").mockImplementation(() => maybe(layers));
    vi.spyOn(apiClient, "getLayerDetail").mockImplementation(async (id) =>
      structuredClone(id === "mine" ? mine : first),
    );

    const { result } = renderHook(() => useLayerWorkspace(false));
    await waitFor(() => expect(result.current.listLoaded).toBe(true));
    layers = [summaryOf(first), summaryOf(mine)];
    await act(async () => result.current.handleUploaded([summaryOf(mine)]));
    await waitFor(() => expect(result.current.selectedId).toBe("mine"));

    online = false;
    await act(() => result.current.retry());
    online = true;
    await act(() => vi.advanceTimersByTimeAsync(RECONNECT_INTERVAL_MS));

    await waitFor(() => expect(result.current.offline).toBe(false));
    expect(result.current.selectedId).toBe("mine");
  });

  it("does not announce an upload as ready from a stale in-flight detail", async () => {
    const pending = detailOf({ id: "slow", status: "converting", source: "uploaded" });
    vi.spyOn(apiClient, "listLayers").mockResolvedValue([]);
    // The detail request started while converting still answers "converting".
    vi.spyOn(apiClient, "getLayerDetail").mockResolvedValue(structuredClone(pending));

    const { result } = renderHook(() => useLayerWorkspace(false));
    await waitFor(() => expect(result.current.health).not.toBeNull());
    vi.mocked(apiClient.listLayers).mockResolvedValue([{ ...summaryOf(pending), status: "ready" }]);
    act(() => result.current.handleUploaded([summaryOf(pending)]));

    await act(() => vi.advanceTimersByTimeAsync(50));
    expect(result.current.toasts.map((t) => t.text).join()).not.toMatch(/готов/);
    expect(result.current.viewState.slow?.visible).not.toBe(true);
  });
});

describe("useLayerWorkspace items of the first audit without a test", () => {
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

  it("M11: skips poll ticks while the tab is hidden and resumes when it is back", async () => {
    const pending = detailOf({ id: "bg", status: "converting" });
    vi.spyOn(apiClient, "listLayers").mockResolvedValue([summaryOf(pending)]);
    const detail = vi
      .spyOn(apiClient, "getLayerDetail")
      .mockResolvedValue(structuredClone(pending));
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");

    const { result } = renderHook(() => useLayerWorkspace(false));
    await waitFor(() => expect(result.current.layers).toHaveLength(1));
    await act(() => vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 3));
    expect(detail).not.toHaveBeenCalled();

    visibility.mockReturnValue("visible");
    await act(() => vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS));
    expect(detail).toHaveBeenCalledWith("bg");
  });

  it("asks for one detail when selecting and showing a layer at the same moment", async () => {
    const layer = detailOf({ id: "dup" });
    const other = detailOf({ id: "other" });
    vi.spyOn(apiClient, "listLayers").mockResolvedValue([summaryOf(other), summaryOf(layer)]);
    const detail = vi
      .spyOn(apiClient, "getLayerDetail")
      .mockImplementation(async (id) => structuredClone(id === "dup" ? layer : other));

    const { result } = renderHook(() => useLayerWorkspace(false));
    await waitFor(() => expect(result.current.details.other).toBeDefined());
    act(() => {
      result.current.selectLayer("dup");
      result.current.toggleVisible("dup", true);
    });

    await waitFor(() => expect(result.current.details.dup).toBeDefined());
    expect(detail.mock.calls.filter(([id]) => id === "dup")).toHaveLength(1);
  });
});
