import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { MOCK_LAYERS } from "../api/mockData";
import { DemoTour } from "../components/DemoTour";
import { TOUR_STEPS, resolveTour } from "../utils/tour";

describe("tour script", () => {
  it("follows the demo order: simple to complex, ending on the custom CRS", () => {
    expect(TOUR_STEPS.map((s) => s.file)).toEqual([
      "P122_1805_Banjaluka_ortho-2-14.tif",
      "Thermal_Gray.tif",
      "15 квартал 10 выдел ОРТО CIR.tif",
      "Micasence_REDEDGE.tif",
      "mong_50cm_DEM-1-0.tif",
      "P376_2207_MagadanNatalka_DEM-1-8.tif",
    ]);
    expect(TOUR_STEPS.find((s) => s.file === "Micasence_REDEDGE.tif")?.preset).toBe("ndvi");
    expect(TOUR_STEPS.find((s) => s.file.startsWith("mong"))?.terrain).toBeGreaterThan(1);
  });

  it("finds layers by file name and skips files missing from the catalog", () => {
    const layers = MOCK_LAYERS.filter((l) => l.name !== "Thermal_Gray.tif");
    const resolved = resolveTour(TOUR_STEPS, layers);
    expect(resolved).toHaveLength(TOUR_STEPS.length - 1);
    expect(resolved.map((r) => r.step.file)).not.toContain("Thermal_Gray.tif");
    expect(resolved[0].layerId).toBe(
      MOCK_LAYERS.find((l) => l.name === "P122_1805_Banjaluka_ortho-2-14.tif")!.id,
    );
  });
});

describe("DemoTour", () => {
  it("starts on the first step and walks forward and back", () => {
    const onStep = vi.fn();
    const onStop = vi.fn();
    render(<DemoTour layers={MOCK_LAYERS} onStep={onStep} onStop={onStop} />);

    fireEvent.click(screen.getByRole("button", { name: "Демо-тур" }));
    expect(onStep).toHaveBeenLastCalledWith(
      expect.objectContaining({ step: TOUR_STEPS[0] }),
    );
    expect(screen.getByText(`1 из ${TOUR_STEPS.length}`)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Назад" })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "Дальше" }));
    expect(onStep).toHaveBeenLastCalledWith(
      expect.objectContaining({ step: TOUR_STEPS[1] }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Назад" }));
    expect(onStep).toHaveBeenLastCalledWith(
      expect.objectContaining({ step: TOUR_STEPS[0] }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Закончить тур" }));
    expect(onStop).toHaveBeenCalled();
    expect(screen.queryByText(`1 из ${TOUR_STEPS.length}`)).toBeNull();
  });

  it("says why the tour cannot start when none of the files are loaded", () => {
    render(<DemoTour layers={[]} onStep={vi.fn()} onStop={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Демо-тур" })).toBeDisabled();
  });
});
