import { describe, expect, it } from "vitest";

import { MOCK_LAYERS, MOCK_PRESETS } from "../api/mockData";
import {
  checkRescaleInput,
  formatRescale,
  parseRescale,
  parseStops,
  sampleRgbStops,
  writeRgbStops,
} from "../utils/colormap";
import { formatBytes, formatCoordinates, formatPercent, pluralTiles } from "../utils/format";
import { buildQuickPresets, detectBandRoles, validateExpression } from "../utils/spectral";

const micasenseFile = MOCK_LAYERS.find((l) => l.name === "Micasence_REDEDGE.tif")!;
/** The jury file has no band names; a camera that writes them gets roles from the text. */
const BAND_NAMES = [
  "Blue (475 nm)",
  "Green (560 nm)",
  "Red (668 nm)",
  "Red Edge (717 nm)",
  "NIR (840 nm)",
];
const micasense = {
  ...micasenseFile,
  bands_stats: micasenseFile.bands_stats.map((s, i) => ({ ...s, description: BAND_NAMES[i] })),
};

describe("colormap utils", () => {
  it("round-trips per-band rescale strings and skips garbage", () => {
    expect(parseRescale("1900,17500;2400,16800;bad")).toEqual([
      [1900, 17500],
      [2400, 16800],
    ]);
    expect(formatRescale([[124, 235.5]])).toBe("124,235.5");
    expect(parseRescale(null)).toEqual([]);
  });

  it("strictly checks user-typed rescale", () => {
    expect(checkRescaleInput("  ", [1])).toEqual({ ok: true, rescale: null });
    expect(checkRescaleInput(" 1900.0, 17500 ;2400,16800;1,2", [1, 3])).toEqual({
      ok: true,
      rescale: "1900,17500;2400,16800;1,2",
    });
    const error = (text: string, counts = [1, 3]) => {
      const result = checkRescaleInput(text, counts);
      return result.ok ? null : result.error;
    };
    expect(error("1,2;")).toMatch(/два числа/);
    expect(error("-0,2,0,9")).toMatch(/через точку/);
    expect(error("1,abc")).toMatch(/«abc» не число/);
    expect(error("5,1")).toMatch(/первое число должно быть меньше второго/);
    expect(error("1,2;3,4")).toMatch(/1 или 3 \(сейчас 2\)/);
    expect(error("1,2;3,4", [1])).toMatch(/один диапазон/);
  });

  it("interpolates gradient stops", () => {
    expect(sampleRgbStops(parseStops(["#000000", "#FFFFFF"]), 0.5)).toEqual([128, 128, 128]);
    expect(sampleRgbStops(parseStops(["#FF0000"]), 0.3)).toEqual([255, 0, 0]);

    const buf = new Uint8ClampedArray(8);
    writeRgbStops(parseStops(["#000000", "#FFFFFF"]), 0.5, buf, 0);
    writeRgbStops(parseStops(["#FF0000"]), 0.3, buf, 4);
    expect(Array.from(buf)).toEqual([128, 128, 128, 0, 255, 0, 0, 0]);
  });
});

describe("rescale formatting", () => {
  it("keeps typed precision and drops float noise", () => {
    expect(formatRescale([[0.12345, 0.30000000000000004]])).toBe("0.12345,0.3");
  });
});

describe("spectral utils", () => {
  it("detects band roles from descriptions", () => {
    expect(detectBandRoles(micasense)).toEqual({ blue: 1, green: 2, red: 3, rededge: 4, nir: 5 });
  });

  it("prefers the layer's own presets", () => {
    const presets = buildQuickPresets(micasense, MOCK_PRESETS.expressions);
    const byId = Object.fromEntries(presets.map((p) => [p.id, p]));
    expect(byId.ndvi.params?.expression).toBe("(b5-b3)/(b5+b3)");
    expect(byId.true_color.params?.bidx).toEqual([3, 2, 1]);
    expect(byId.cir.params?.bidx).toEqual([5, 3, 2]);
    expect(byId.ndre.params?.expression).toBe("(b5-b4)/(b5+b4)");
  });

  it("does not offer a derived preset that repeats one of the layer's own presets", () => {
    // A CIR file stores NIR, Red, Green as a photometric RGB image: color_interp says
    // red/green/blue, so a naive "true color" would be the very same bands as the CIR preset.
    const cirFile = {
      ...micasense,
      band_count: 3,
      data_bands: [1, 2, 3],
      bands_stats: micasense.bands_stats.slice(0, 3).map((s, i) => ({
        ...s,
        description: null,
        color_interp: ["red", "green", "blue"][i],
      })),
      spectral_presets: [
        {
          id: "cir",
          name: "CIR",
          mode: "rgb" as const,
          bidx: [1, 2, 3],
          expression: null,
          rescale: null,
          colormap: null,
        },
      ],
    };
    const byId = Object.fromEntries(
      buildQuickPresets(cirFile, MOCK_PRESETS.expressions).map((p) => [p.id, p]),
    );
    expect(byId.cir.params?.bidx).toEqual([1, 2, 3]);
    expect(byId.true_color.params).toBeNull();
    expect(byId.true_color.unavailableReason).toMatch(/Ближний ИК/);
  });

  it("derives NDVI from band roles and marks underivable presets unavailable", () => {
    // Only Blue, Red and NIR are described, and the layer brings no presets of its own.
    const partial = {
      ...micasense,
      bands_stats: micasense.bands_stats.filter((s) => [1, 3, 5].includes(s.band_index)),
      spectral_presets: [],
    };
    const byId = Object.fromEntries(
      buildQuickPresets(partial, MOCK_PRESETS.expressions).map((p) => [p.id, p]),
    );
    expect(byId.ndvi.params?.expression).toBe("(b5-b3)/(b5+b3)");
    expect(byId.cir.params).toBeNull();
    expect(byId.ndre.params).toBeNull();
    expect(byId.ndre.unavailableReason).toMatch(/каналы/);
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

  it("rejects malformed expression syntax", () => {
    expect(validateExpression("-b1 * (b2 - -0.5)", 6)).toBeNull();
    expect(validateExpression("b1+", 6)).toMatch(/заканчиваться оператором/);
    expect(validateExpression("b1 b2", 6)).toMatch(/Пропущен оператор/);
    expect(validateExpression("b1(b2)", 6)).toMatch(/Пропущен оператор/);
    expect(validateExpression("b1*/b2", 6)).toMatch(/без левого операнда/);
    expect(validateExpression("b1+()", 6)).toMatch(/Пустые скобки/);
    expect(validateExpression("b01+b2", 6)).toMatch(/без нуля в начале/);
  });
});

describe("format utils", () => {
  it("declines the word for tile counts", () => {
    expect([1, 2, 5, 11, 12, 21, 22, 25, 111, 104].map(pluralTiles)).toEqual([
      "тайл",
      "тайла",
      "тайлов",
      "тайлов",
      "тайлов",
      "тайл",
      "тайла",
      "тайлов",
      "тайлов",
      "тайла",
    ]);
  });

  it("writes coordinates with hemisphere letters and a decimal comma", () => {
    expect(formatCoordinates(44.7701234, 17.1801234)).toBe("44,77012° с. ш., 17,18012° в. д.");
    expect(formatCoordinates(-33.9, -70.65)).toBe("33,90000° ю. ш., 70,65000° з. д.");
  });

  it("shows tiny files in bytes instead of 0,0 КБ", () => {
    expect(formatBytes(4)).toBe("4 Б");
    expect(formatBytes(1536)).toBe("1,5 КБ");
  });

  it("separates the percent sign with a no-break space", () => {
    expect(formatPercent(74.6)).toBe("75\u00a0%");
    expect(formatPercent(98.25, 1)).toBe("98,3\u00a0%");
  });
});
