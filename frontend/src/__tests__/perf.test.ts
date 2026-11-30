import { describe, expect, it } from "vitest";

import { createPerfStore, ingestEntries, parseTileUrl } from "../utils/perf";

describe("parseTileUrl", () => {
  it("reads the layer id and zoom from imagery and terrain tile URLs", () => {
    expect(parseTileUrl("http://localhost:5173/tiles/ab12/17/1/2.png?bidx=1")).toEqual({
      layerId: "ab12",
      kind: "imagery",
      z: 17,
    });
    expect(parseTileUrl("/tiles/ab%2012/terrain/9/3/4.f32")).toEqual({
      layerId: "ab 12",
      kind: "terrain",
      z: 9,
    });
    expect(parseTileUrl("https://tile.openstreetmap.org/3/1/2.png")).toBeNull();
    expect(parseTileUrl("/api/layers/ab12")).toBeNull();
  });
});

describe("perf store", () => {
  it("measures the first tile from the moment the layer was shown", () => {
    const store = createPerfStore();
    store.recordTile("a", 500, 50); // an old answer from before the layer was shown
    store.markLayerShown("a", 100);
    store.recordTile("a", 1000, 160);
    store.recordTile("a", 2000, 130);
    const layer = store.snapshot(200).layers.a;
    expect(layer.firstTileMs).toBe(30);
    expect(layer.tiles).toBe(3);
    expect(layer.bytes).toBe(3500);
  });

  it("starts a new first-tile measurement when the layer is shown again", () => {
    const store = createPerfStore();
    store.markLayerShown("a", 0);
    store.recordTile("a", 10, 40);
    store.markLayerShown("a", 1000);
    expect(store.snapshot(1000).layers.a.firstTileMs).toBeNull();
    store.recordTile("a", 10, 1025);
    expect(store.snapshot(1100).layers.a.firstTileMs).toBe(25);
  });

  it("counts frames drawn within the last second as FPS", () => {
    const store = createPerfStore();
    for (let t = 0; t < 2000; t += 20) store.recordFrame(t);
    expect(store.snapshot(1990).fps).toBe(50);
    // requestRenderMode: an idle globe draws nothing, FPS drops to zero.
    expect(store.snapshot(5000).fps).toBe(0);
  });

  it("feeds tile resource entries from the browser into the store", () => {
    const store = createPerfStore();
    store.markLayerShown("x", 0);
    ingestEntries(store, [
      { name: "/tiles/x/12/1/1.png", encodedBodySize: 700, responseEnd: 12 },
      { name: "https://tile.openstreetmap.org/1/1/1.png", encodedBodySize: 99, responseEnd: 5 },
      { name: "/tiles/x/terrain/12/1/1.f32", encodedBodySize: 16900, responseEnd: 20 },
    ]);
    const layer = store.snapshot(30).layers.x;
    expect(layer.tiles).toBe(2);
    expect(layer.bytes).toBe(17600);
    expect(layer.firstTileMs).toBe(12);
  });
});
