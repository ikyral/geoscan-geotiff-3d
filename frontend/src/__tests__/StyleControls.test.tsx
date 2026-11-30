import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { MOCK_LAYERS, MOCK_PRESETS } from "../api/mockData";
import { StyleControls } from "../components/StyleControls";
import type { LayerDetail, RasterKind } from "../types/api";

function layerOf(kind: RasterKind): LayerDetail {
  const layer = MOCK_LAYERS.find((l) => l.raster_kind === kind);
  if (!layer) throw new Error(`No mock layer for ${kind}`);
  return structuredClone(layer);
}

function renderControls(detail: LayerDetail, onChange = vi.fn()) {
  const utils = render(
    <StyleControls
      detail={detail}
      params={detail.default_render_params}
      colormaps={MOCK_PRESETS.colormaps}
      expressionPresets={MOCK_PRESETS.expressions}
      onChange={onChange}
      debounceMs={10}
    />,
  );
  return { ...utils, onChange };
}

describe("StyleControls", () => {
  it("applies the NDVI preset to a multispectral layer in one click", async () => {
    const { onChange } = renderControls(layerOf("multispectral"));

    fireEvent.click(screen.getByRole("button", { name: "NDVI" }));

    await waitFor(() => expect(onChange).toHaveBeenCalled());
    const params = onChange.mock.lastCall?.[0];
    expect(params.expression).toBe("(b5-b3)/(b5+b3)");
    expect(params.bidx).toBeNull();
    expect(params.colormap).toBe("rdylgn");
    expect(params.rescale).toBe("-0.2,0.9");
    expect(screen.getByRole("button", { name: "Спектральный индекс" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByDisplayValue("(b5-b3)/(b5+b3)")).toBeInTheDocument();
  });

  it("debounces rapid edits into a single update", async () => {
    const { onChange } = renderControls(layerOf("dem_elevation"));

    fireEvent.click(screen.getByRole("radio", { name: /Viridis/ }));
    fireEvent.click(screen.getByRole("radio", { name: /Inferno/ }));

    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    expect(onChange.mock.lastCall?.[0].colormap).toBe("inferno");
  });

  it("toggles hillshade and disables sun sliders for DEM layers", async () => {
    const { onChange } = renderControls(layerOf("dem_elevation"));
    const toggle = screen.getByRole("switch", { name: /Hillshade/ });
    expect(toggle).toBeChecked();

    fireEvent.click(toggle);

    await waitFor(() => expect(onChange).toHaveBeenCalled());
    expect(onChange.mock.lastCall?.[0].hillshade).toBe(false);
    expect(screen.getByRole("slider", { name: /Азимут/ })).toBeDisabled();
  });

  it("fills min/max from p2–p98 with the auto button", async () => {
    const detail = layerOf("dem_elevation");
    detail.default_render_params.rescale = null;
    const { onChange } = renderControls(detail);

    fireEvent.click(screen.getByRole("button", { name: "Авто (p2–p98)" }));

    await waitFor(() => expect(onChange).toHaveBeenCalled());
    expect(onChange.mock.lastCall?.[0].rescale).toBe("124,235.5");
  });

  it("rejects expressions outside the whitelist without emitting them", async () => {
    const { onChange } = renderControls(layerOf("multispectral"));
    fireEvent.click(screen.getByRole("button", { name: "Спектральный индекс" }));
    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));

    fireEvent.change(screen.getByLabelText(/Формула/), { target: { value: "b9+import" } });

    expect(await screen.findByText(/вне диапазона|Недопустимый/)).toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 30));
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("re-renders the category legend when the layer classes change", () => {
    const detail = layerOf("categorical");
    const { rerender } = renderControls(detail);
    expect(screen.getByText("Лесной покров")).toBeInTheDocument();
    expect(screen.getByText("37,5%")).toBeInTheDocument();

    const updated: LayerDetail = {
      ...detail,
      categories: [{ value: 7, label: "Болото", color_hex: "#556B2F", pixel_percent: 100 }],
    };
    rerender(
      <StyleControls
        detail={updated}
        params={updated.default_render_params}
        colormaps={MOCK_PRESETS.colormaps}
        expressionPresets={MOCK_PRESETS.expressions}
        onChange={vi.fn()}
      />,
    );

    expect(screen.queryByText("Лесной покров")).not.toBeInTheDocument();
    const row = screen.getByRole("button", { name: /Болото/ });
    fireEvent.click(row);
    expect(row).toHaveAttribute("aria-pressed", "true");
  });
});
