import { describe, expect, it } from "vitest";

import { MOCK_LAYERS, MOCK_PRESETS } from "../api/mockData";
import { formatRescale, parseRescale, sampleStops } from "../utils/colormap";
import { buildQuickPresets, detectBandRoles, validateExpression } from "../utils/spectral";

const micasense = MOCK_LAYERS.find((l) => l.raster_kind === "multispectral")!;

describe("colormap utils", () => {
  it("round-trips per-band rescale strings and skips garbage", () => {
    expect(parseRescale("1900,17500;2400,16800;bad")).toEqual([
      [1900, 17500],
      [2400, 16800],
    ]);
    expect(formatRescale([[124, 235.5]])).toBe("124,235.5");
    expect(parseRescale(null)).toEqual([]);
  });

  it("interpolates gradient stops", () => {
    expect(sampleStops(["#000000", "#FFFFFF"], 0.5)).toEqual([128, 128, 128]);
    expect(sampleStops(["#FF0000"], 0.3)).toEqual([255, 0, 0]);
  });
});

describe("spectral utils", () => {
  it("detects band roles from descriptions", () => {
    expect(detectBandRoles(micasense)).toEqual({ blue: 1, red: 3, nir: 5 });
  });

  it("prefers layer presets and marks underivable ones unavailable", () => {
    const presets = buildQuickPresets(micasense, MOCK_PRESETS.expressions);
    const byId = Object.fromEntries(presets.map((p) => [p.id, p]));
    expect(byId.ndvi.params?.expression).toBe("(b5-b3)/(b5+b3)");
    expect(byId.true_color.params?.bidx).toEqual([3, 2, 1]);
    expect(byId.cir.params).toBeNull();
    expect(byId.ndre.params).toBeNull();
  });

  it("validates expressions against the backend whitelist", () => {
    expect(validateExpression("(b5-b3)/(b5+b3)", 6)).toBeNull();
    expect(validateExpression("b1*0.5 + 2", 1)).toBeNull();
    expect(validateExpression("b7+b1", 6)).toMatch(/вне диапазона/);
    expect(validateExpression("(b1+b2", 6)).toMatch(/Скобки/);
    expect(validateExpression("__import__", 6)).toMatch(/Недопустимый/);
    expect(validateExpression("2+3", 6)).toMatch(/хотя бы один канал/);
    expect(validateExpression(`b1${"+1".repeat(70)}`, 6)).toMatch(/длиннее/);
  });
});
