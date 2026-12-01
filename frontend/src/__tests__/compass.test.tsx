import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { MapCompass } from "../components/MapCompass";
import {
  PITCH_OBLIQUE_RAD,
  PITCH_TOP_RAD,
  ROTATE_STEP_RAD,
  compassTarget,
  normalizeHeading,
} from "../utils/compass";

vi.mock("cesium", () => ({
  BoundingSphere: class {},
  Cartesian2: class {},
  Cartesian3: { distance: () => 0 },
  HeadingPitchRange: class {},
}));

const deg = (d: number) => (d * Math.PI) / 180;

describe("compass math", () => {
  it("wraps headings into [0, 2π)", () => {
    expect(normalizeHeading(deg(370))).toBeCloseTo(deg(10));
    expect(normalizeHeading(deg(-30))).toBeCloseTo(deg(330));
    expect(normalizeHeading(0)).toBe(0);
  });

  it("turns 30° left and right across north", () => {
    expect(compassTarget("left", deg(10), -1).heading).toBeCloseTo(deg(340));
    expect(compassTarget("right", deg(350), -1).heading).toBeCloseTo(deg(20));
    expect(compassTarget("right", 0, -1).heading).toBeCloseTo(ROTATE_STEP_RAD);
    expect(compassTarget("left", 0, -0.5).pitch).toBe(-0.5);
  });

  it("points north without changing the tilt", () => {
    expect(compassTarget("north", deg(123), deg(-40))).toEqual({ heading: 0, pitch: deg(-40) });
  });

  it("switches between top view (-90°) and oblique (-45°)", () => {
    expect(compassTarget("tilt", 0, deg(-89)).pitch).toBe(PITCH_OBLIQUE_RAD);
    expect(compassTarget("tilt", 0, deg(-45)).pitch).toBe(PITCH_TOP_RAD);
  });
});

describe("MapCompass", () => {
  it("renders the four buttons with labels and tooltips, and does nothing without a viewer", () => {
    render(<MapCompass viewer={null} />);
    const group = screen.getByRole("group", { name: "Компас" });
    expect(group).toHaveAttribute("title", "Поворот и наклон: Ctrl + мышь или правая кнопка");
    for (const name of [
      "Повернуть влево на 30°",
      "Развернуть на север",
      "Повернуть вправо на 30°",
      "Наклонить, 3D",
    ]) {
      const button = screen.getByRole("button", { name });
      expect(button).toHaveAttribute("title", name);
      fireEvent.click(button);
    }
  });
});
