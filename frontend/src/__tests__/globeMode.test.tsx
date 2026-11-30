import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import App from "../App";
import { apiClient } from "../api/client";
import { MOCK_LAYERS, MOCK_PRESETS } from "../api/mockData";

/** A server with one ready layer, like a real catalog. */
const SERVER_LAYER = { ...structuredClone(MOCK_LAYERS[1]), id: "srv-1", name: "server.tif" };

function serverFetch() {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    const body = url.endsWith("/api/health")
      ? { status: "ok", version: "0.1.0", gdal_version: "3.10", layers_ready: 1 }
      : url.endsWith("/api/presets")
        ? { colormaps: MOCK_PRESETS.colormaps.slice(0, 2), expressions: [] }
        : url.endsWith("/api/layers")
          ? [SERVER_LAYER]
          : SERVER_LAYER;
    return new Response(JSON.stringify(body), { status: 200 });
  });
}

/** Every layer the globe was asked to draw, and whether it would draw it from demo data. */
const drawn: Array<{ id: string; mock: boolean }> = [];

vi.mock("../components/GlobeViewer", () => ({
  GlobeViewer: ({ layers }: { layers: Array<{ layer: { id: string }; mock: boolean }> }) => {
    for (const l of layers) drawn.push({ id: l.layer.id, mock: l.mock });
    return <div data-testid="globe-viewer-mock" />;
  },
}));

/** A demo layer must never go to the tile server, a server layer never to the demo painter. */
function misrouted() {
  return drawn.filter((d) => d.mock !== d.id.startsWith("mock-"));
}

afterEach(() => {
  drawn.length = 0;
  vi.unstubAllGlobals();
  apiClient.setMockMode(false);
});

describe("globe and API mode", () => {
  it("never asks the server for tiles of demo layers while leaving demo mode", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        const body = url.endsWith("/api/health")
          ? { status: "ok", version: "0.1.0", gdal_version: "3.10", layers_ready: 0 }
          : url.endsWith("/api/presets")
            ? { colormaps: [], expressions: [] }
            : [];
        return new Response(JSON.stringify(body), { status: 200 });
      }),
    );
    apiClient.setMockMode(true);
    render(<App />);
    await screen.findByText("Демо-данные, готово слоёв: 11");

    fireEvent.click(screen.getByRole("checkbox", { name: "Демо без сервера" }));
    await screen.findByText("Сервер на связи, готово слоёв: 0");

    expect(drawn.length).toBeGreaterThan(0);
    expect(misrouted()).toEqual([]);
  });

  it("keeps demo layers in demo mode after going to the server and back", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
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
    await screen.findByText("Сервер на связи, готово слоёв: 0");
    const toggle = screen.getByRole("checkbox", { name: "Демо без сервера" });

    fireEvent.click(toggle);
    await screen.findByText("Демо-данные, готово слоёв: 11");
    fireEvent.click(toggle);
    await screen.findByText("Сервер на связи, готово слоёв: 0");
    fireEvent.click(toggle);
    await screen.findByText("Демо-данные, готово слоёв: 11");
    await screen.findByRole("heading", { level: 2, name: /Banjaluka/ });

    expect(drawn.length).toBeGreaterThan(0);
    expect(misrouted()).toEqual([]);
  });

  it("keeps modes apart with a real catalog on the server", async () => {
    vi.stubGlobal("fetch", serverFetch());
    render(<App />);
    await screen.findByText("Сервер на связи, готово слоёв: 1");
    await screen.findByRole("heading", { level: 2, name: "server.tif" });
    const toggle = screen.getByRole("checkbox", { name: "Демо без сервера" });

    for (let round = 0; round < 2; round += 1) {
      fireEvent.click(toggle);
      await screen.findByRole("heading", { level: 2, name: /Banjaluka/ });
      fireEvent.click(toggle);
      await screen.findByRole("heading", { level: 2, name: "server.tif" });
    }

    expect(drawn.some((d) => d.id === "srv-1")).toBe(true);
    expect(misrouted()).toEqual([]);
  });
});
