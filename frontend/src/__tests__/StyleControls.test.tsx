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

    fireEvent.click(screen.getByRole("button", { name: /Viridis/ }));
    fireEvent.click(screen.getByRole("button", { name: /Inferno/ }));

    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    expect(onChange.mock.lastCall?.[0].colormap).toBe("inferno");
  });

  it("toggles hillshade and disables sun sliders for DEM layers", async () => {
    const { onChange } = renderControls(layerOf("dem_elevation"));
    const toggle = screen.getByRole("switch", { name: /отмывка/ });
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

    fireEvent.click(screen.getByRole("button", { name: "Авто" }));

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

  it("does not emit an invalid rescale and flags the input", async () => {
    const { onChange } = renderControls(layerOf("multispectral"));
    const input = screen.getByLabelText(/Диапазон растяжения/);

    fireEvent.change(input, { target: { value: "1,2;abc" } });

    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByText(/«abc»: нужно два числа/)).toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 30));
    expect(onChange).not.toHaveBeenCalled();
  });

  it("resets the formula and rescale inputs together with the params", async () => {
    const { onChange } = renderControls(layerOf("multispectral"));
    fireEvent.click(screen.getByRole("button", { name: "NDVI" }));
    expect(screen.getByDisplayValue("(b5-b3)/(b5+b3)")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Сбросить" }));

    expect(screen.getByRole("button", { name: "Цветной синтез" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByLabelText(/Диапазон растяжения/)).toHaveValue(
      "1900,17500;2400,16800;1800,14200",
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(onChange).not.toHaveBeenCalled();
  });

  it("accepts only one rescale range for a spectral index", async () => {
    const { onChange } = renderControls(layerOf("multispectral"));
    fireEvent.click(screen.getByRole("button", { name: "NDVI" }));
    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));

    fireEvent.change(screen.getByLabelText(/Диапазон растяжения/), {
      target: { value: "-0.2,0.9;0,1" },
    });

    expect(screen.getByText(/Нужен один диапазон/)).toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 30));
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("explains an inverted min/max range for DEM layers", async () => {
    const { onChange } = renderControls(layerOf("dem_elevation"));

    fireEvent.change(screen.getByLabelText(/^От/), { target: { value: "500" } });

    expect(screen.getByText("Значение «от» должно быть меньше «до»")).toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 30));
    expect(onChange).not.toHaveBeenCalled();
  });

  it("flushes a pending edit when unmounted before the debounce fires", () => {
    const detail = layerOf("dem_elevation");
    const onChange = vi.fn();
    const { unmount } = render(
      <StyleControls
        detail={detail}
        params={detail.default_render_params}
        colormaps={MOCK_PRESETS.colormaps}
        expressionPresets={MOCK_PRESETS.expressions}
        onChange={onChange}
        debounceMs={10_000}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Viridis/ }));
    unmount();

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.lastCall?.[0].colormap).toBe("viridis");
  });

  it("re-renders the category legend when the layer classes change", () => {
    const detail = layerOf("categorical");
    const { rerender } = renderControls(detail);
    expect(screen.getByText("Лесной покров")).toBeInTheDocument();
    expect(screen.getByText("37,5 %")).toBeInTheDocument();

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
    // The legend explains colors; it is not a control, so its rows are not buttons.
    expect(screen.getByRole("listitem")).toHaveTextContent("Болото");
    expect(screen.queryByRole("button", { name: /Болото/ })).not.toBeInTheDocument();
  });

  it("marks the chosen colormap as pressed and announces slider values with units", () => {
    renderControls(layerOf("dem_elevation"));

    expect(screen.getByRole("button", { name: /Рельеф/ })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("slider", { name: /Азимут солнца/ })).toHaveAttribute(
      "aria-valuetext",
      "315°",
    );
  });

  it("shows 3D terrain toggle for sub_kind elevation and disables it without bounds_wgs84", () => {
    const base = layerOf("single_band_continuous");
    const elevReady: LayerDetail = { ...base, sub_kind: "elevation" };
    const { rerender } = render(
      <StyleControls
        detail={elevReady}
        params={elevReady.default_render_params}
        colormaps={MOCK_PRESETS.colormaps}
        expressionPresets={MOCK_PRESETS.expressions}
        onChange={vi.fn()}
        onToggleTerrain={vi.fn()}
      />,
    );

    expect(screen.getByRole("switch", { name: "Поднять как 3D-рельеф" })).toBeEnabled();

    const noBounds: LayerDetail = { ...elevReady, bounds_wgs84: null };
    rerender(
      <StyleControls
        detail={noBounds}
        params={noBounds.default_render_params}
        colormaps={MOCK_PRESETS.colormaps}
        expressionPresets={MOCK_PRESETS.expressions}
        onChange={vi.fn()}
        onToggleTerrain={vi.fn()}
      />,
    );

    expect(screen.getByRole("switch", { name: "Поднять как 3D-рельеф" })).toBeDisabled();
    expect(screen.getByText("Нет геопривязки WGS84 для 3D-рельефа")).toBeInTheDocument();
  });

  it("clears invalid range text on Сбросить and restores lo === 0 from blank on Авто", () => {
    const detail = layerOf("dem_elevation");
    detail.bands_stats[0] = { ...detail.bands_stats[0], p2: 0, p98: 100 };
    detail.default_render_params = { ...detail.default_render_params, rescale: "0,100" };
    const onChange = vi.fn();
    render(
      <StyleControls
        detail={detail}
        params={detail.default_render_params}
        colormaps={MOCK_PRESETS.colormaps}
        expressionPresets={MOCK_PRESETS.expressions}
        onChange={onChange}
        debounceMs={10}
      />,
    );

    const loInput = screen.getByLabelText(/^От/);
    fireEvent.change(loInput, { target: { value: "500" } });
    expect(screen.getByText("Значение «от» должно быть меньше «до»")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Сбросить" }));
    expect(loInput).toHaveValue(0);
    expect(screen.queryByText("Значение «от» должно быть меньше «до»")).not.toBeInTheDocument();

    fireEvent.change(loInput, { target: { value: "" } });
    expect(loInput).toHaveValue(null);
    expect(screen.getByText("Заполните оба поля")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Авто" }));
    expect(loInput).toHaveValue(0);
    expect(screen.queryByText("Заполните оба поля")).not.toBeInTheDocument();
  });
});
