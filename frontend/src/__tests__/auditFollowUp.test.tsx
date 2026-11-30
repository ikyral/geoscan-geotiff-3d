import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import App from "../App";
import { apiClient } from "../api/client";
import { MOCK_LAYERS, MOCK_PRESETS } from "../api/mockData";
import { LayerCatalog } from "../components/LayerCatalog";
import { StyleControls } from "../components/StyleControls";
import { UploadDropzone } from "../components/UploadDropzone";
import { renderMockTile } from "../utils/mockTiles";

const globe = vi.hoisted(() => ({ crash: false }));

vi.mock("../components/GlobeViewer", () => ({
  GlobeViewer: () => {
    if (globe.crash) throw new Error("WebGL is not supported");
    return <div data-testid="globe-viewer-mock" />;
  },
}));

afterEach(() => {
  vi.restoreAllMocks();
  apiClient.setMockMode(false);
  globe.crash = false;
});

/** WCAG relative luminance contrast of two `#rrggbb` colors. */
function contrast(a: string, b: string): number {
  const lum = (hex: string) => {
    const [r, g, bl] = [1, 3, 5].map((i) => {
      const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

describe("H7: token contrast in both themes", () => {
  const css = readFileSync(resolve(__dirname, "../styles/tokens.css"), "utf8");
  const block = (selector: string) => {
    const body = css.slice(css.indexOf(selector)).split("}")[0];
    return Object.fromEntries(
      [...body.matchAll(/--([\w-]+):\s*(#[0-9a-f]{6})/gi)].map((m) => [m[1], m[2]]),
    );
  };
  const light = block(":root {");
  const dark = { ...light, ...block(':root[data-theme="dark"]') };

  it.each([
    ["light", light],
    ["dark", dark],
  ])("%s theme: text reaches 4.5:1, field borders 3:1, button text on orange 4.5:1", (_name, t) => {
    for (const bg of [t.paper, t.sheet]) {
      for (const text of [t.ink, t["ink-soft"], t["ink-faint"], t.brick, t["accent-ink"]]) {
        expect(contrast(text, bg)).toBeGreaterThanOrEqual(4.5);
      }
      expect(contrast(t["field-border"], bg)).toBeGreaterThanOrEqual(3);
    }
    // Text on the orange primary button.
    expect(contrast(t["on-accent"], t.accent)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(t["on-accent"], t["accent-hover"])).toBeGreaterThanOrEqual(4.5);
  });
});

describe("H5, L3, M13: App states", () => {
  it("keeps the error banner outside the scrolling catalog", async () => {
    vi.spyOn(apiClient, "getHealth").mockRejectedValue(new TypeError("boom"));
    vi.spyOn(apiClient, "listLayers").mockResolvedValue([]);
    vi.spyOn(apiClient, "getPresets").mockResolvedValue(structuredClone(MOCK_PRESETS));
    render(<App />);

    const banner = await screen.findByRole("alert");
    const scroll = screen.getByRole("region", { name: "Список слоёв" }).parentElement!;
    expect(scroll.contains(banner)).toBe(false);
    fireEvent.click(within(banner).getByRole("button", { name: "Скрыть ошибку" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("logs why the globe failed and keeps the panels working", async () => {
    apiClient.setMockMode(true);
    globe.crash = true;
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    render(<App />);

    expect(await screen.findByText(/Не удалось загрузить 3D-глобус/)).toBeInTheDocument();
    expect(log.mock.calls.some((call) => call[0] === "3D globe failed")).toBe(true);
    expect(await screen.findByText("Демо-данные, готово слоёв: 11")).toBeInTheDocument();
  });

  it("says the layer details are loading instead of asking to pick a layer", async () => {
    apiClient.setMockMode(true);
    render(<App />);
    await screen.findByText("Демо-данные, готово слоёв: 11");
    vi.spyOn(apiClient, "getLayerDetail").mockReturnValue(new Promise(() => undefined));

    fireEvent.click(screen.getByRole("button", { name: "Thermal_Gray.tif" }));

    expect(await screen.findByText("Загружаю сведения о слое…")).toBeInTheDocument();
  });
});

describe("M10: screen reader announcements", () => {
  it("announces the processing stage, not every percent", () => {
    const pending = { ...MOCK_LAYERS[0], id: "p", status: "converting" as const, progress: 45 };
    const { container } = render(
      <LayerCatalog
        layers={[pending]}
        viewState={{}}
        selectedId={null}
        onSelect={vi.fn()}
        onToggleVisible={vi.fn()}
        onOpacityChange={vi.fn()}
        onMove={vi.fn()}
        onFlyTo={vi.fn()}
        onDelete={vi.fn()}
        onRescan={vi.fn()}
      />,
    );

    const live = [...container.querySelectorAll("[aria-live]")].map((el) => el.textContent);
    expect(live).toEqual(["Конвертация в COG"]);
    expect(screen.getByText("45 %")).toBeInTheDocument();
  });
});

describe("L6: range fields", () => {
  it("shows float32 statistics with six significant digits", () => {
    const dem = structuredClone(MOCK_LAYERS.find((l) => l.raster_kind === "dem_elevation")!);
    dem.default_render_params.rescale = null;
    dem.bands_stats[0] = { ...dem.bands_stats[0], min: 436.4000244140625, max: 512.75 };
    render(
      <StyleControls
        detail={dem}
        params={dem.default_render_params}
        colormaps={MOCK_PRESETS.colormaps}
        expressionPresets={[]}
        onChange={vi.fn()}
      />,
    );

    expect(screen.getByRole("spinbutton", { name: /От/ })).toHaveValue(436.4);
    expect(screen.getByRole("spinbutton", { name: /До/ })).toHaveValue(512.75);
  });
});

describe("L9, L11: file input", () => {
  it("keeps the hidden input out of the Tab order and lets the same file be picked again", () => {
    render(<UploadDropzone upload={vi.fn()} onUploaded={vi.fn()} />);
    const input = screen.getByTestId("upload-input") as HTMLInputElement;
    expect(input).toHaveAttribute("tabindex", "-1");

    const reset = vi.fn();
    Object.defineProperty(input, "value", { configurable: true, get: () => "x.jpg", set: reset });
    fireEvent.change(input, { target: { files: [new File(["x"], "x.jpg")] } });

    expect(reset).toHaveBeenCalledWith("");
  });
});

describe("H9: mock tile size", () => {
  it("paints 128 px tiles by default", () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    const layer = MOCK_LAYERS[0];
    const canvas = renderMockTile(
      { west: 0, south: 0, east: 1, north: 1 },
      { layer, params: layer.default_render_params, colormaps: {} },
    );
    expect([canvas.width, canvas.height]).toEqual([128, 128]);
  });
});

describe("L2: status after a mode switch", () => {
  it("does not show the server layer count under the demo label", async () => {
    vi.spyOn(apiClient, "getHealth").mockImplementation(() =>
      apiClient.isMockMode
        ? new Promise(() => undefined)
        : Promise.resolve({ status: "ok", version: "1", gdal_version: "3", layers_ready: 42 }),
    );
    vi.spyOn(apiClient, "listLayers").mockResolvedValue([]);
    vi.spyOn(apiClient, "getPresets").mockResolvedValue(structuredClone(MOCK_PRESETS));
    render(<App />);
    expect(await screen.findByText("Сервер на связи, готово слоёв: 42")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("checkbox", { name: "Демо без сервера" }));

    await waitFor(() => expect(screen.queryByText(/готово слоёв: 42/)).not.toBeInTheDocument());
  });
});
