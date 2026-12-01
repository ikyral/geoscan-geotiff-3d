import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { apiClient } from "../api/client";
import { MOCK_LAYERS, MOCK_PRESETS } from "../api/mockData";
import { POLL_INTERVAL_MS, useLayerWorkspace } from "../hooks/useLayerWorkspace";
import type { HealthResponse, LayerDetail, LayerSummary } from "../types/api";

const HEALTH: HealthResponse = {
  status: "ok",
  version: "0.1.0",
  gdal_version: "3.12",
  layers_ready: 0,
};

const REASON = "COG conversion error (RasterioIOError).";

function detailOf(overrides: Partial<LayerDetail>): LayerDetail {
  return { ...structuredClone(MOCK_LAYERS[1]), ...overrides };
}

describe("an upload whose processing fails on the server", () => {
  beforeEach(() => {
    apiClient.setMockMode(false);
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("stops polling once the layer is in error and keeps the server reason", async () => {
    const converting = detailOf({ id: "broken", status: "converting", progress: 15 });
    const failed = detailOf({
      id: "broken",
      status: "error",
      progress: 0,
      status_message: REASON,
    });
    let current = converting;
    vi.spyOn(apiClient, "getHealth").mockResolvedValue(HEALTH);
    vi.spyOn(apiClient, "getPresets").mockResolvedValue(structuredClone(MOCK_PRESETS));
    const list = vi.spyOn(apiClient, "listLayers").mockResolvedValue([]);
    const detail = vi
      .spyOn(apiClient, "getLayerDetail")
      .mockImplementation(async () => structuredClone(current));

    const { result } = renderHook(() => useLayerWorkspace(false));
    await waitFor(() => expect(result.current.health).not.toBeNull());

    list.mockImplementation(async () => [{ ...current } as LayerSummary]);
    act(() => result.current.handleUploaded([{ ...converting }]));
    await act(() => vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS));
    expect(detail).toHaveBeenCalled();

    current = failed;
    await act(() => vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS));
    await waitFor(() => expect(result.current.layers[0]?.status).toBe("error"));
    expect(result.current.layers[0]?.status_message).toBe(REASON);

    const callsAfterError = detail.mock.calls.length;
    await act(() => vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 5));
    expect(detail.mock.calls.length).toBe(callsAfterError);
    // A failed upload is not revealed on the globe as if it were ready.
    expect(result.current.viewState.broken?.visible ?? false).toBe(false);
    expect(result.current.toasts.some((t) => t.text.includes("готов"))).toBe(false);
  });
});
