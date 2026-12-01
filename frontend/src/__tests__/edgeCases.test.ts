import { afterEach, describe, expect, it, vi } from "vitest";

import { MOCK_LAYERS } from "../api/mockData";
import type { BandStats, LayerDetail, RenderParams } from "../types/api";
import { hexToRgb, parseStops, sampleRgbStops } from "../utils/colormap";
import { boundsContain, lonOffset, lonSpan } from "../utils/geo";
import { renderMockTile } from "../utils/mockTiles";
import { detectBandRoles, percentileRescale, validateExpression } from "../utils/spectral";
import { buildTileUrlTemplate } from "../utils/tileUrl";

const dem = MOCK_LAYERS.find((l) => l.raster_kind === "dem_elevation")!;

function withStats(layer: LayerDetail, patch: Partial<BandStats>): LayerDetail {
  return { ...layer, bands_stats: layer.bands_stats.map((s) => ({ ...s, ...patch })) };
}

describe("bounds across the antimeridian", () => {
  const chukotka: [number, number, number, number] = [170, 60, -170, 70];

  it("measures the width and the offset east of the west edge", () => {
    expect(lonSpan(170, -170)).toBe(20);
    expect(lonSpan(10, 20)).toBe(10);
    expect(lonOffset(-175, 170)).toBe(15);
    expect(lonOffset(175, 170)).toBe(5);
  });

  it("finds points on both sides of 180° and nothing outside", () => {
    expect(boundsContain(chukotka, 175, 65)).toBe(true);
    expect(boundsContain(chukotka, -175, 65)).toBe(true);
    expect(boundsContain(chukotka, 180, 65)).toBe(true);
    expect(boundsContain(chukotka, 0, 65)).toBe(false);
    expect(boundsContain(chukotka, 175, 59)).toBe(false);
    // An ordinary layer keeps working, edges included.
    expect(boundsContain([10, 40, 20, 50], 20, 50)).toBe(true);
    expect(boundsContain([10, 40, 20, 50], 21, 45)).toBe(false);
  });
});

describe("percentile stretch of a nearly constant band", () => {
  it("falls back to min..max when 2 % and 98 % coincide", () => {
    const flat = withStats(dem, { p2: 0, p98: 0, min: 0, max: 12 });
    expect(percentileRescale(flat, [1])).toBe("0,12");
  });

  it("gives no stretch at all for a constant band", () => {
    const constant = withStats(dem, { p2: 5, p98: 5, min: 5, max: 5 });
    expect(percentileRescale(constant, [1])).toBeNull();
  });
});

describe("expression whitelist matches the backend tokenizer", () => {
  it("rejects leading zeros that Python refuses", () => {
    expect(validateExpression("b01+b2", 6)).toMatch(/Канал/);
    expect(validateExpression("b0", 6)).toMatch(/вне диапазона/);
    expect(validateExpression("b1+01", 6)).toMatch(/Ноль в начале/);
    expect(validateExpression("b1*0.5", 6)).toBeNull();
    expect(validateExpression("b1+0", 6)).toBeNull();
  });

  it("rejects a no-break space pasted from a document", () => {
    expect(validateExpression("b1 + b2", 6)).toMatch(/Недопустимый/);
    expect(validateExpression("b1\t+ b2", 6)).toBeNull();
  });
});

describe("color helpers on garbage input", () => {
  it("maps +Infinity to the last stop and NaN to the first", () => {
    const palette = parseStops(["#000000", "#ffffff"]);
    expect(sampleRgbStops(palette, Infinity)).toEqual([255, 255, 255]);
    expect(sampleRgbStops(palette, NaN)).toEqual([0, 0, 0]);
  });

  it("reads an invalid hex as black instead of a random color", () => {
    expect(hexToRgb("#12zz00")).toEqual([0, 0, 0]);
    expect(hexToRgb("#abc")).toEqual([170, 187, 204]);
  });

  it("does not take SWIR wavelengths for visible bands", () => {
    const swir = {
      ...dem,
      bands_stats: [
        { ...dem.bands_stats[0], band_index: 1, description: "SWIR 1570 nm" },
        { ...dem.bands_stats[0], band_index: 2, description: "SWIR 1660 nm" },
      ],
    };
    expect(detectBandRoles(swir)).toEqual({});
  });
});

describe("buildTileUrlTemplate", () => {
  const base: RenderParams = { ...dem.default_render_params };

  it("sends sun parameters only with hillshade on and skips an empty nodata", () => {
    const on = new URL(
      buildTileUrlTemplate("dem", { ...base, hillshade: true, azimuth: 315, nodata: null }),
      "http://x",
    );
    expect(on.searchParams.get("azimuth")).toBe("315");
    expect(on.searchParams.has("nodata")).toBe(false);

    const off = new URL(buildTileUrlTemplate("dem", { ...base, hillshade: false }), "http://x");
    expect(off.searchParams.get("hillshade")).toBe("false");
    expect(off.searchParams.has("azimuth")).toBe(false);
  });

  it("prefers the expression over band indexes and encodes ids and nodata", () => {
    const url = buildTileUrlTemplate(
      "слой 1/../x",
      { ...base, bidx: [3, 2, 1], expression: "b1+b2", nodata: -9999 },
      "http://api.local/",
    );
    expect(url.startsWith("http://api.local/tiles/%D1%81")).toBe(true);
    expect(url).not.toContain("/../");
    expect(url).toContain("{z}/{x}/{y}.png");
    expect(url).toContain("expression=b1%2Bb2");
    expect(url).not.toContain("bidx=");
    expect(url).toContain("nodata=-9999");
  });

  it("serializes band indexes when there is no expression", () => {
    const url = buildTileUrlTemplate("rgb", { bidx: [3, 2, 1] });
    expect(url).toBe("/tiles/rgb/{z}/{x}/{y}.png?bidx=3%2C2%2C1");
    expect(buildTileUrlTemplate("rgb")).toBe("/tiles/rgb/{z}/{x}/{y}.png");
  });
});

describe("renderMockTile", () => {
  let pixels: Uint8ClampedArray | null = null;

  /** jsdom has no 2D canvas: a minimal one that keeps the painted pixels. */
  function stubCanvas() {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
      () =>
        ({
          createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
          putImageData: (image: { data: Uint8ClampedArray }) => {
            pixels = image.data;
          },
        }) as unknown as CanvasRenderingContext2D,
    );
  }

  afterEach(() => {
    vi.restoreAllMocks();
    pixels = null;
  });

  function opaqueShare(): number {
    let opaque = 0;
    for (let i = 3; i < pixels!.length; i += 4) if (pixels![i] === 255) opaque += 1;
    return opaque / (pixels!.length / 4);
  }

  it("paints a layer that crosses the antimeridian on both sides of 180°", () => {
    stubCanvas();
    const layer = { ...dem, bounds_wgs84: [170, 60, -170, 70] as [number, number, number, number] };
    const params = { ...dem.default_render_params, hillshade: false };

    renderMockTile(
      { west: -180, south: 60, east: -170, north: 70 },
      { layer, params, colormaps: {}, size: 8 },
    );
    expect(opaqueShare()).toBeGreaterThan(0.9);

    renderMockTile(
      { west: 170, south: 60, east: 180, north: 70 },
      { layer, params, colormaps: {}, size: 8 },
    );
    expect(opaqueShare()).toBeGreaterThan(0.9);

    renderMockTile(
      { west: 0, south: 60, east: 10, north: 70 },
      { layer, params, colormaps: {}, size: 8 },
    );
    expect(opaqueShare()).toBe(0);
  });

  it("does not produce NaN colors for an inverted or collapsed rescale", () => {
    stubCanvas();
    const layer = { ...dem, bounds_wgs84: [0, 0, 10, 10] as [number, number, number, number] };
    for (const rescale of ["500,100", "300,300"]) {
      const params = { ...dem.default_render_params, rescale, hillshade: true };
      renderMockTile(
        { west: 0, south: 0, east: 10, north: 10 },
        { layer, params, colormaps: {}, size: 8 },
      );
      expect(opaqueShare()).toBeGreaterThan(0.9);
      expect(Array.from(pixels!).every(Number.isFinite)).toBe(true);
    }
  });
});
