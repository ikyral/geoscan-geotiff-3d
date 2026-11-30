import { describe, expect, it } from "vitest";

import { MOCK_LAYERS } from "../api/mockData";
import type { LayerDetail } from "../types/api";
import { fitTile, runBenchmark, toCsv, toMarkdown, type BenchmarkRow } from "../utils/benchmark";

function layer(overrides: Partial<LayerDetail>): LayerDetail {
  return { ...structuredClone(MOCK_LAYERS[0]), ...overrides };
}

/** A clock that advances only when the fake server answers. */
function fakeClock() {
  let t = 0;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

describe("fitTile", () => {
  it("picks the zoom where the raster spans about three tiles and its center tile", () => {
    // Banjaluka: ~500 m wide at 44.8° N.
    const tile = fitTile([17.1669, 44.7834, 17.1732, 44.788]);
    expect(tile.z).toBe(18);
    expect(tile.x).toBe(143574);
    expect(tile.y).toBe(94520);
  });
});

describe("runBenchmark", () => {
  it("times the center tile and the 3x3 block around it, then sums bytes", async () => {
    const clock = fakeClock();
    const urls: string[] = [];
    const rows = await runBenchmark(
      [layer({ id: "a", file_size_bytes: 1_000_000 })],
      async (_layer, z, x, y) => {
        urls.push(`${z}/${x}/${y}`);
        clock.advance(10);
        return 2000;
      },
      clock.now,
    );
    expect(urls).toHaveLength(9);
    const [row] = rows;
    expect(row.ok).toBe(true);
    expect(row.firstTileMs).toBe(10);
    expect(row.tiles).toBe(9);
    expect(row.bytes).toBe(18_000);
    expect(row.blockMs).toBe(90);
  });

  it("marks a failing layer and goes on with the next one", async () => {
    const rows = await runBenchmark(
      [layer({ id: "down" }), layer({ id: "up" })],
      async (target) => {
        if (target.id === "down") throw new Error("Нет связи с сервером");
        return 100;
      },
    );
    expect(rows.map((r) => [r.id, r.ok])).toEqual([
      ["down", false],
      ["up", true],
    ]);
    expect(rows[0].error).toBe("Нет связи с сервером");
  });

  it("skips layers that are not ready or have no bounds", async () => {
    const rows = await runBenchmark(
      [layer({ id: "busy", status: "converting" }), layer({ id: "nowhere", bounds_wgs84: null })],
      async () => 1,
    );
    expect(rows).toEqual([]);
  });
});

describe("export", () => {
  const row: BenchmarkRow = {
    id: "x",
    name: "15 квартал 10 выдел, ОРТО CIR.tif",
    kind: "multispectral",
    tier: "complex",
    processingMs: 195.2,
    zeroCopy: true,
    firstTileMs: 27.4,
    blockMs: 61,
    tiles: 9,
    bytes: 512_000,
    fileBytes: 35_294_158,
    ok: true,
  };

  it("writes CSV with a header and quotes names containing commas", () => {
    const lines = toCsv([row]).trim().split("\n");
    expect(lines[0]).toBe(
      "file,raster_kind,complexity,processing_ms,zero_copy,first_tile_ms,block_9_tiles_ms,tiles,bytes,file_bytes,share_percent,ok",
    );
    expect(lines[1]).toBe(
      '"15 квартал 10 выдел, ОРТО CIR.tif",multispectral,complex,195.2,true,27.4,61,9,512000,35294158,1.451,true',
    );
  });

  it("writes a Markdown table", () => {
    const md = toMarkdown([row]);
    expect(md.split("\n")[0]).toMatch(/^\| Файл \| Тип \|/);
    expect(md.split("\n")[1]).toMatch(/^\|( --- \|)+$/);
    expect(md).toContain("| 15 квартал 10 выдел, ОРТО CIR.tif | Мультиспектральный |");
  });
});
