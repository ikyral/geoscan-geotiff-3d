import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { MOCK_LAYERS } from "../api/mockData";
import { TerrainControls } from "../components/TerrainControls";
import {
  HEIGHTMAP_SIZE,
  makeHeightCallback,
  mockHeights,
  rectIntersectsBounds,
  terrainBase,
  toRelativeHeights,
} from "../utils/terrain";

const VERTICES = HEIGHTMAP_SIZE * HEIGHTMAP_SIZE;
const DEM = MOCK_LAYERS.find((l) => l.raster_kind === "dem_elevation")!;

describe("terrain heights", () => {
  it("puts the DEM minimum on the ellipsoid and drops no-data to zero", () => {
    const raw = new Float32Array([2815, 2900.5, Number.NaN, 2800]);
    expect(Array.from(toRelativeHeights(raw, 2815))).toEqual([0, 85.5, 0, 0]);
  });

  it("takes the base height from the lowest valid value of the first data band", () => {
    expect(terrainBase(DEM)).toBe(DEM.bands_stats[0].min);
    expect(terrainBase({ ...DEM, bands_stats: [] })).toBe(0);
  });

  it("tests tile rectangles against layer bounds", () => {
    expect(rectIntersectsBounds([10, 10, 11, 11], [10.5, 10.5, 12, 12])).toBe(true);
    expect(rectIntersectsBounds([10, 10, 11, 11], [11.5, 10.5, 12, 12])).toBe(false);
  });
});

describe("height callback", () => {
  const bounds: [number, number, number, number] = [87.9, 49.13, 87.98, 49.18];

  it("answers tiles away from the DEM with a flat tile and no request", async () => {
    const fetchHeights = vi.fn();
    const callback = makeHeightCallback({
      bounds,
      base: 2800,
      tileRect: () => [0, 0, 1, 1],
      fetchHeights,
    });
    const heights = await callback(0, 0, 3);
    expect(heights).toHaveLength(VERTICES);
    expect(heights.every((h) => h === 0)).toBe(true);
    expect(fetchHeights).not.toHaveBeenCalled();
  });

  it("fetches tiles over the DEM and makes heights relative", async () => {
    const raw = new Float32Array(VERTICES).fill(2900);
    const fetchHeights = vi.fn().mockResolvedValue(raw);
    const callback = makeHeightCallback({
      bounds,
      base: 2800,
      tileRect: () => [87.95, 49.15, 87.96, 49.16],
      fetchHeights,
    });
    const heights = await callback(5, 6, 14);
    expect(fetchHeights).toHaveBeenCalledWith(14, 5, 6);
    expect(heights[0]).toBe(100);
  });

  it("keeps the globe flat where a tile failed and reports the failure", async () => {
    const onError = vi.fn();
    const callback = makeHeightCallback({
      bounds,
      base: 0,
      tileRect: () => [87.95, 49.15, 87.96, 49.16],
      fetchHeights: () => Promise.reject(new Error("offline")),
      onError,
    });
    const heights = await callback(1, 1, 14);
    expect(heights.every((h) => h === 0)).toBe(true);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("draws plausible demo heights inside the bounds and nothing outside", () => {
    const [w, so, e, n] = DEM.bounds_wgs84!;
    const cx = (w + e) / 2;
    const cy = (so + n) / 2;
    const inside = mockHeights([cx - 0.002, cy - 0.002, cx + 0.002, cy + 0.002], DEM);
    expect(inside.some((h) => h > DEM.bands_stats[0].p2)).toBe(true);
    const outside = mockHeights([0, 0, 1, 1], DEM);
    expect(outside.every((h) => Number.isNaN(h))).toBe(true);
  });
});

describe("TerrainControls", () => {
  it("switches the relief on and changes the exaggeration", () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <TerrainControls active={false} exaggeration={3} onChange={onChange} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Рельеф в 3D" }));
    expect(onChange).toHaveBeenLastCalledWith({ active: true, exaggeration: 3 });
    expect(screen.queryByRole("slider")).toBeNull();

    rerender(<TerrainControls active exaggeration={3} onChange={onChange} />);
    expect(screen.getByRole("button", { name: "Рельеф в 3D" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    fireEvent.change(screen.getByRole("slider"), { target: { value: "6" } });
    expect(onChange).toHaveBeenLastCalledWith({ active: true, exaggeration: 6 });
  });
});

describe("terrain tile URL", () => {
  it("carries the manual datum so cached heights of the old position are not reused", async () => {
    const { terrainTileUrl } = await import("../utils/tileUrl");
    const plain = { ...DEM, id: "a b", datum_shift: null };
    expect(terrainTileUrl(plain, 9, 3, 4, "http://x/")).toBe(
      "http://x/tiles/a%20b/terrain/9/3/4.f32",
    );
    const manual = {
      ...plain,
      datum_shift: {
        source: "user" as const,
        towgs84: [1, 2, 3, 0, 0, 0, 0],
        label: "",
        shift_meters: null,
        warning: null,
      },
    };
    expect(terrainTileUrl(manual, 9, 3, 4)).toBe(
      "/tiles/a%20b/terrain/9/3/4.f32?datum=1%2C2%2C3%2C0%2C0%2C0%2C0",
    );
  });
});
