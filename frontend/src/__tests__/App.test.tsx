import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import App from "../App";
import { apiClient } from "../api/client";
import { RECONNECT_INTERVAL_MS } from "../hooks/useLayerWorkspace";

vi.mock("../components/GlobeViewer", () => ({
  GlobeViewer: ({ layers }: { layers: Array<{ layer: { id: string }; visible: boolean }> }) => (
    <div data-testid="globe-viewer-mock">
      {layers
        .filter((l) => l.visible)
        .map((l) => l.layer.id)
        .join(",")}
    </div>
  ),
}));

describe("App in mock mode", () => {
  beforeEach(() => apiClient.setMockMode(true));
  afterEach(() => apiClient.setMockMode(false));

  it("loads the catalog, shows the first layer and its adaptive controls", async () => {
    render(<App />);

    expect(await screen.findByText("Демо-данные, готово слоёв: 11")).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByTestId("globe-viewer-mock")).toHaveTextContent("mock-rgb-banjaluka"),
    );
    expect(screen.getByText("Растянуть контраст по 2–98 % значений")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Luchanovo_p3_DEM_elev.tif" }));
    expect(await screen.findByRole("switch", { name: /отмывка/ })).toBeChecked();

    const card = screen.getByTestId("layer-card-mock-dem-luchanovo");
    fireEvent.click(within(card).getByRole("checkbox"));
    await waitFor(() =>
      expect(screen.getByTestId("globe-viewer-mock")).toHaveTextContent("mock-dem-luchanovo"),
    );
  });

  it("draws a layer that is ready right after upload and selects it", async () => {
    const thermal = (await apiClient.listLayers()).find((l) => l.id === "mock-thermal-gray")!;
    const upload = vi.spyOn(apiClient, "uploadLayers").mockResolvedValue({ layers: [thermal] });
    render(<App />);
    await screen.findByText("Демо-данные, готово слоёв: 11");

    fireEvent.change(screen.getByTestId("upload-input"), {
      target: { files: [new File(["x"], "Thermal_Gray.tif")] },
    });

    await waitFor(() =>
      expect(screen.getByTestId("globe-viewer-mock")).toHaveTextContent("mock-thermal-gray"),
    );
    expect(screen.getByRole("heading", { level: 2, name: "Thermal_Gray.tif" })).toBeInTheDocument();
    upload.mockRestore();
  });

  it("closes the layer properties drawer with Esc", async () => {
    render(<App />);
    await screen.findByText("Демо-данные, готово слоёв: 11");
    const toggle = screen.getByRole("button", { name: "Свойства слоя" });

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
  });

  it("reports the folder rescan result in a toast", async () => {
    render(<App />);
    await screen.findByText("Демо-данные, готово слоёв: 11");

    fireEvent.click(screen.getByRole("button", { name: "Обновить папку" }));

    const toasts = await screen.findByRole("region", { name: "Уведомления" });
    expect(await within(toasts).findByText(/Найдено новых: 0/)).toBeInTheDocument();
  });
});

describe("App without a server", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("explains the missing connection and reconnects by itself", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let online = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        // Vite dev proxy answers a bare 500 while the backend is stopped.
        if (!online) return new Response("", { status: 500 });
        const url = String(input);
        const body = url.endsWith("/api/health")
          ? { status: "ok", version: "0.1.0", gdal_version: "3.10", layers_ready: 0 }
          : url.endsWith("/api/presets")
            ? { colormaps: [], expressions: [] }
            : [];
        return new Response(JSON.stringify(body), { status: 200 });
      }),
    );
    render(<App />);

    expect(await screen.findByRole("alert")).toHaveTextContent("Сервер не отвечает");
    expect(screen.getByText("Сервер не отвечает, переподключаюсь…")).toBeInTheDocument();
    expect(screen.getByText(/Список слоёв недоступен/)).toBeInTheDocument();
    expect(
      within(screen.getByRole("alert")).getByRole("button", { name: "Повторить" }),
    ).toBeVisible();

    online = true;
    await act(() => vi.advanceTimersByTimeAsync(RECONNECT_INTERVAL_MS));

    expect(await screen.findByText("Сервер на связи, готово слоёв: 0")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
