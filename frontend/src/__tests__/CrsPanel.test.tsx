import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { ApiClient } from "../api/client";
import { MOCK_LAYERS } from "../api/mockData";
import { CrsPanel } from "../components/CrsPanel";
import type { DatumShift, LayerDetail } from "../types/api";
import { hasNoValidPixels, towgs84Error } from "../utils/datum";

const PULKOVO: DatumShift = {
  source: "default",
  towgs84: [23.57, -140.95, -79.8, 0, 0.35, 0.79, -0.22],
  label: "Pulkovo 1942 → WGS 84 (ГОСТ Р 51794-2008)",
  shift_meters: 126.9,
  warning: "В файле нет параметров сдвига датума (TOWGS84).",
};

function customLayer(shift: DatumShift | null = PULKOVO): LayerDetail {
  const base = structuredClone(MOCK_LAYERS[0]);
  return {
    ...base,
    crs_name: "msk_Natalkinskaya",
    crs_epsg: null,
    processing_flags: { ...base.processing_flags, is_custom_crs: true },
    datum_shift: shift,
  };
}

describe("CrsPanel", () => {
  it("flags a custom CRS, explains the default shift and shows its size", () => {
    render(<CrsPanel detail={customLayer()} onApply={vi.fn()} />);
    expect(screen.getByText("Custom CRS")).toBeInTheDocument();
    expect(screen.getByText(PULKOVO.label)).toBeInTheDocument();
    expect(screen.getByRole("note")).toHaveTextContent("TOWGS84");
    expect(screen.getByText("127 м")).toBeInTheDocument();
    // The editor starts from the parameters in effect.
    expect(screen.getByLabelText("Сдвиг по Y, м")).toHaveValue("-140.95");
  });

  it("sends 7 typed numbers (comma decimals too) and blocks out-of-range input", async () => {
    const onApply = vi.fn().mockResolvedValue(null);
    render(<CrsPanel detail={customLayer()} onApply={onApply} />);

    fireEvent.change(screen.getByLabelText("Сдвиг по X, м"), { target: { value: "9000" } });
    expect(screen.getByText("dX: допустимо от −2000 до 2000 м")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Применить" })).toBeDisabled();

    fireEvent.change(screen.getByLabelText("Сдвиг по X, м"), { target: { value: "24,5" } });
    fireEvent.click(screen.getByRole("button", { name: "Применить" }));
    await waitFor(() => expect(onApply).toHaveBeenCalledTimes(1));
    expect(onApply.mock.lastCall?.[0]).toEqual([24.5, -140.95, -79.8, 0, 0.35, 0.79, -0.22]);
  });

  it("shows the server error and offers a reset only for manual parameters", async () => {
    const onApply = vi.fn().mockResolvedValue("Сервер отклонил параметры");
    const manual: DatumShift = { ...PULKOVO, source: "user", label: "Вручную", warning: null };
    render(<CrsPanel detail={customLayer(manual)} onApply={onApply} />);

    fireEvent.click(screen.getByRole("button", { name: "Вернуть по умолчанию" }));
    await waitFor(() => expect(onApply).toHaveBeenCalledWith(null));
    expect(await screen.findByText("Сервер отклонил параметры")).toBeInTheDocument();
  });

  it("shows the file datum read-only for a standard CRS and hides itself when none applies", () => {
    const file: DatumShift = { ...PULKOVO, source: "file", label: "Из файла: MGI → WGS 84" };
    const base = structuredClone(MOCK_LAYERS[0]);
    const { rerender } = render(
      <CrsPanel detail={{ ...base, datum_shift: file }} onApply={vi.fn()} />,
    );
    expect(screen.getByText("Из файла: MGI → WGS 84")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Применить" })).toBeNull();

    rerender(<CrsPanel detail={{ ...base, datum_shift: null }} onApply={vi.fn()} />);
    expect(screen.queryByText("Привязка и датум")).toBeNull();
  });
});

describe("datum helpers", () => {
  it("validates every parameter against the server limits", () => {
    const ok = [1, 2, 3, 0.1, 0.2, 0.3, 1];
    expect(towgs84Error(ok, ok.map(String))).toBeNull();
    expect(towgs84Error([1, 2, 3, 61, 0, 0, 0], ["1", "2", "3", "61", "0", "0", "0"])).toMatch(
      /^rX/,
    );
    expect(towgs84Error([0, 0, 0, 0, 0, 0, 0], ["", "0", "0", "0", "0", "0", "0"])).toMatch(
      /dX: введите число/,
    );
  });

  it("detects a raster with no valid pixel at all", () => {
    expect(hasNoValidPixels([{ valid_percent: 0 }])).toBe(true);
    expect(hasNoValidPixels([{ valid_percent: 0 }, { valid_percent: 0.1 }])).toBe(false);
    expect(hasNoValidPixels([])).toBe(false);
  });
});

describe("ApiClient.updateLayerDatum in demo mode", () => {
  it("accepts manual parameters for a custom CRS and restores the original on reset", async () => {
    const client = new ApiClient({ mockMode: true });
    const custom = MOCK_LAYERS.find((l) => l.processing_flags.is_custom_crs);
    if (!custom) throw new Error("demo data must contain a custom CRS layer");

    const manual = await client.updateLayerDatum(custom.id, [1, 2, 3, 0, 0, 0, 0]);
    expect(manual.datum_shift?.source).toBe("user");
    expect(manual.datum_shift?.towgs84).toEqual([1, 2, 3, 0, 0, 0, 0]);

    const reset = await client.updateLayerDatum(custom.id, null);
    expect(reset.datum_shift).toEqual(custom.datum_shift);
  });

  it("refuses a standard CRS", async () => {
    const client = new ApiClient({ mockMode: true });
    const standard = MOCK_LAYERS.find((l) => !l.processing_flags.is_custom_crs);
    if (!standard) throw new Error("demo data must contain a standard CRS layer");
    await expect(client.updateLayerDatum(standard.id, [0, 0, 0, 0, 0, 0, 0])).rejects.toThrow(
      /нестандартной/,
    );
  });
});

describe("CrsPanel across layers", () => {
  it("drops values typed for one layer when another layer with the same shift is selected", () => {
    const first = customLayer();
    const second = { ...customLayer(), id: "other-layer" };
    const { rerender } = render(<CrsPanel detail={first} onApply={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("Сдвиг по X, м"), { target: { value: "99" } });
    rerender(<CrsPanel detail={second} onApply={vi.fn()} />);
    expect(screen.getByLabelText("Сдвиг по X, м")).toHaveValue("23.57");
  });
});
