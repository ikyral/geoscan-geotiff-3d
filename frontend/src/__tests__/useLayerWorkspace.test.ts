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
});

describe("useLayerWorkspace in mock mode", () => {
  beforeEach(() => apiClient.setMockMode(true));
  afterEach(() => apiClient.setMockMode(false));

  it("flies to the first ready layer on start", async () => {
    const { result } = renderHook(() => useLayerWorkspace(true));

    await waitFor(() => expect(result.current.flyTarget?.layer.id).toBe("mock-rgb-banjaluka"));
  });
});
