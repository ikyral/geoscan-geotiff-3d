import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { MOCK_LAYERS } from "../api/mockData";
import { CrsPanel } from "../components/CrsPanel";
import type { DatumShift, LayerDetail } from "../types/api";
import { hasNoValidPixels } from "../utils/datum";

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
    render(<CrsPanel detail={customLayer()} />);
    expect(screen.getByText("Custom CRS")).toBeInTheDocument();
    expect(screen.getByText(PULKOVO.label)).toBeInTheDocument();
    expect(screen.getByRole("note")).toHaveTextContent("TOWGS84");
    expect(screen.getByText("127 м")).toBeInTheDocument();
    expect(screen.getByText("23.57, -140.95, -79.8, 0, 0.35, 0.79, -0.22")).toBeInTheDocument();
    // The shift is chosen automatically: nothing to type or apply.
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("still describes a manual shift saved by an older version", () => {
    const manual: DatumShift = { ...PULKOVO, source: "user", label: "Вручную", warning: null };
    render(<CrsPanel detail={customLayer(manual)} />);
    expect(screen.getByText("Параметры заданы вручную")).toBeInTheDocument();
  });

  it("shows the file datum for a standard CRS and hides itself when none applies", () => {
    const file: DatumShift = { ...PULKOVO, source: "file", label: "Из файла: MGI → WGS 84" };
    const base = structuredClone(MOCK_LAYERS[0]);
    const { rerender } = render(<CrsPanel detail={{ ...base, datum_shift: file }} />);
    expect(screen.getByText("Из файла: MGI → WGS 84")).toBeInTheDocument();

    rerender(<CrsPanel detail={{ ...base, datum_shift: null }} />);
    expect(screen.queryByText("Привязка и датум")).toBeNull();
  });
});

describe("datum helpers", () => {
  it("detects a raster with no valid pixel at all", () => {
    expect(hasNoValidPixels([{ valid_percent: 0 }])).toBe(true);
    expect(hasNoValidPixels([{ valid_percent: 0 }, { valid_percent: 0.1 }])).toBe(false);
    expect(hasNoValidPixels([])).toBe(false);
  });
});
