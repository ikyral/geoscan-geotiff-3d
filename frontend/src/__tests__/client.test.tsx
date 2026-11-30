import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import App from "../App";
import { ApiClient, apiClient } from "../api/client";
import { buildTileUrlTemplate } from "../utils/tileUrl";

vi.mock("../components/GlobeViewer", () => ({
  GlobeViewer: () => <div data-testid="globe-viewer-mock" />,
}));

describe("buildTileUrlTemplate", () => {
  it("preserves {z}/{x}/{y} placeholders while serializing render parameters", () => {
    const url = buildTileUrlTemplate("layer-1", {
      expression: "(b5-b3)/(b5+b3)",
      rescale: "-0.2,0.9",
      colormap: "rdylgn",
      hillshade: false,
      resampling: "bilinear",
    });

    expect(url).toContain("/tiles/layer-1/{z}/{x}/{y}.png?");
    expect(url).toContain("colormap=rdylgn");
    expect(url).toContain("rescale=-0.2%2C0.9");
    expect(url).toContain("expression=%28b5-b3%29%2F%28b5%2Bb3%29");
  });
});

describe("ApiClient mock mode", () => {
  it("returns the jury files plus a categorical demo, covering all 5 raster kinds", async () => {
    const client = new ApiClient({ mockMode: true });
    const layers = await client.listLayers();
    expect(layers).toHaveLength(11);

    const kinds = new Set(layers.map((layer) => layer.raster_kind));
    expect(kinds).toEqual(
      new Set([
        "rgb_ortho",
        "dem_elevation",
        "single_band_continuous",
        "categorical",
        "multispectral",
      ]),
    );

    const detail = await client.getLayerDetail(layers[1].id);
    expect(detail.default_render_params.hillshade).toBe(true);
  });
});

describe("App shell", () => {
  // Without demo data the shell would hit a real network: no request may leave a unit test.
  beforeEach(() => apiClient.setMockMode(true));
  afterEach(() => apiClient.setMockMode(false));

  it("renders the 3D GIS shell and mocked globe container", async () => {
    render(<App />);
    expect(screen.getByRole("heading", { name: /Слои/ })).toBeInTheDocument();
    expect(await screen.findByTestId("globe-viewer-mock")).toBeInTheDocument();
    expect(await screen.findByText("Демо-данные, готово слоёв: 11")).toBeInTheDocument();
  });
});
