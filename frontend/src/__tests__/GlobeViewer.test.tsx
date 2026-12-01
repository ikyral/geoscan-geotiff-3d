import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError, apiClient } from "../api/client";
import { MOCK_LAYERS } from "../api/mockData";
import { GlobeViewer, type GlobeLayerState } from "../components/GlobeViewer";
import type { LayerDetail, PointQueryResponse } from "../types/api";

/** A tiny stand-in for Cesium: enough state to check what the component asks of the engine. */
const cesium = vi.hoisted(() => {
  class FakeEvent {
    listeners: Array<(...args: unknown[]) => void> = [];
    addEventListener(fn: (...args: unknown[]) => void) {
      this.listeners.push(fn);
      return () => {
        this.listeners = this.listeners.filter((other) => other !== fn);
      };
    }
    raiseEvent(...args: unknown[]) {
      for (const fn of [...this.listeners]) fn(...args);
    }
  }

  class Provider {
    url: string;
    rectangle: unknown;
    errorEvent = new FakeEvent();
    tilingScheme = { tileXYToRectangle: () => ({ west: 0, south: 0, east: 0, north: 0 }) };
    requestImage: unknown = null;
    constructor(options: { url: string | { url: string }; rectangle?: unknown }) {
      // Server tiles come wrapped in a Resource (it carries the Accept header for WebP).
      this.url = typeof options.url === "string" ? options.url : options.url.url;
      this.rectangle = options.rectangle;
    }
  }

  class ImageryLayer {
    imageryProvider: Provider;
    alpha: number;
    show: boolean;
    destroyed = false;
    constructor(provider: Provider, options: { alpha?: number; show?: boolean } = {}) {
      this.imageryProvider = provider;
      this.alpha = options.alpha ?? 1;
      this.show = options.show ?? true;
    }
  }

  class Collection {
    items: ImageryLayer[] = [];
    add(layer: ImageryLayer, index?: number) {
      if (index === undefined) this.items.push(layer);
      else this.items.splice(index, 0, layer);
    }
    remove(layer: ImageryLayer, destroy: boolean) {
      const index = this.items.indexOf(layer);
      if (index < 0) return false;
      this.items.splice(index, 1);
      if (destroy) layer.destroyed = true;
      return true;
    }
    contains(layer: ImageryLayer) {
      return this.items.includes(layer);
    }
    indexOf(layer: ImageryLayer) {
      return this.items.indexOf(layer);
    }
    raise(layer: ImageryLayer) {
      const i = this.items.indexOf(layer);
      if (i >= 0 && i < this.items.length - 1) {
        [this.items[i], this.items[i + 1]] = [this.items[i + 1], this.items[i]];
      }
    }
    lower(layer: ImageryLayer) {
      const i = this.items.indexOf(layer);
      if (i > 0) [this.items[i], this.items[i - 1]] = [this.items[i - 1], this.items[i]];
    }
  }

  const state = {
    viewers: [] as Viewer[],
    handlers: [] as ScreenSpaceEventHandler[],
    /** Where the next pick lands, in degrees; `null` misses the globe. */
    pick: { lon: 0, lat: 0 } as { lon: number; lat: number } | null,
    lastPickPosition: null as unknown,
  };

  class Viewer {
    destroyed = false;
    imageryLayers = new Collection();
    bottomContainer = document.createElement("div");
    scene = {
      backgroundColor: null as unknown,
      canvas: Object.assign(document.createElement("canvas"), {}),
      globe: {
        ellipsoid: {} as unknown,
        tileLoadProgressEvent: new FakeEvent(),
        // No terrain surface is ever loaded in the fake.
        getHeight: () => undefined,
      },
      postRender: new FakeEvent(),
      requestRender: () => undefined,
    };
    camera = {
      flyTo: vi.fn(),
      moveEnd: new FakeEvent(),
      computeViewRectangle: () => undefined,
      // No terrain surface in the fake: the click falls back to the ellipsoid pick below.
      getPickRay: () => undefined,
      pickEllipsoid: (position: { x: number; y: number }) => {
        state.lastPickPosition = position;
        return state.pick
          ? {
              longitude: (state.pick.lon * Math.PI) / 180,
              latitude: (state.pick.lat * Math.PI) / 180,
            }
          : undefined;
      },
    };
    constructor() {
      Object.defineProperty(this.scene.canvas, "clientWidth", { value: 800 });
      Object.defineProperty(this.scene.canvas, "clientHeight", { value: 600 });
      state.viewers.push(this);
    }
    isDestroyed() {
      return this.destroyed;
    }
    destroy() {
      this.destroyed = true;
    }
  }

  class ScreenSpaceEventHandler {
    actions = new Map<unknown, (event: { position: unknown }) => void>();
    destroyed = false;
    constructor() {
      state.handlers.push(this);
    }
    setInputAction(fn: (event: { position: unknown }) => void, type: unknown) {
      this.actions.set(type, fn);
    }
    destroy() {
      this.destroyed = true;
    }
  }

  return Object.assign(state, {
    module: {
      Viewer,
      ImageryLayer,
      UrlTemplateImageryProvider: Provider,
      OpenStreetMapImageryProvider: Provider,
      NeverTileDiscardPolicy: class {},
      ScreenSpaceEventHandler,
      ScreenSpaceEventType: { LEFT_CLICK: "LEFT_CLICK" },
      Cartesian2: class {
        constructor(
          public x: number,
          public y: number,
        ) {}
      },
      Cartographic: { fromCartesian: (c: unknown) => c },
      Color: { fromCssColorString: (css: string) => css },
      Math: { toDegrees: (radians: number) => (radians * 180) / Math.PI },
      Rectangle: {
        fromDegrees: (west: number, south: number, east: number, north: number) => ({
          west,
          south,
          east,
          north,
        }),
      },
      TextureMagnificationFilter: { NEAREST: "NEAREST" },
      TextureMinificationFilter: { NEAREST: "NEAREST" },
    },
  });
});

// Real Cesium for what the terrain code builds (tiling schemes, terrain data), fakes for the viewer.
vi.mock("cesium", async (importOriginal) => {
  const actual = await importOriginal<typeof import("cesium")>();
  // Camera framing does real geodesy: give the fake viewer the real WGS84 ellipsoid.
  class Viewer extends cesium.module.Viewer {
    constructor() {
      super();
      this.scene.globe.ellipsoid = actual.Ellipsoid.WGS84;
    }
  }
  return {
    ...actual,
    ...cesium.module,
    Viewer,
    Cartographic: {
      fromDegrees: actual.Cartographic.fromDegrees,
      fromRadians: actual.Cartographic.fromRadians,
      ...cesium.module.Cartographic,
    },
    // Keep the real static helpers (center, contains...) next to the fake fromDegrees.
    Rectangle: {
      center: actual.Rectangle.center,
      contains: actual.Rectangle.contains,
      ...cesium.module.Rectangle,
    },
  };
});
vi.mock("cesium/Build/Cesium/Widgets/widgets.css", () => ({}));

type FakeImagery = InstanceType<typeof cesium.module.ImageryLayer>;

function layerState(detail: LayerDetail, patch: Partial<GlobeLayerState> = {}): GlobeLayerState {
  return {
    layer: detail,
    params: detail.default_render_params,
    visible: true,
    opacity: 1,
    mock: false,
    ...patch,
  };
}

const [rgb, dem] = [MOCK_LAYERS[0], MOCK_LAYERS[1]];

function viewer() {
  return cesium.viewers.at(-1)!;
}

/** Ids of the raster layers from the bottom of the collection up (the basemap is skipped). */
function stackIds(): string[] {
  return viewer()
    .imageryLayers.items.map(
      (imagery: FakeImagery) => /\/tiles\/([^/]+)\//.exec(imagery.imageryProvider.url)?.[1],
    )
    .filter((id): id is string => Boolean(id));
}

/** The current imagery of a layer: the topmost one, above a replaced one still retiring. */
function imageryOf(id: string): FakeImagery {
  return viewer()
    .imageryLayers.items.filter((imagery: FakeImagery) =>
      imagery.imageryProvider.url.includes(`/tiles/${id}/`),
    )
    .at(-1)!;
}

function renderGlobe(layers: GlobeLayerState[], mockMode = false) {
  const props = { flyTarget: null, mockMode, colormaps: {} };
  const utils = render(<GlobeViewer layers={layers} {...props} />);
  return {
    ...utils,
    update: (next: GlobeLayerState[], mode = mockMode) =>
      utils.rerender(<GlobeViewer layers={next} {...props} mockMode={mode} />),
  };
}

function pointAnswer(layerId: string): PointQueryResponse {
  return {
    layer_id: layerId,
    lon: 0,
    lat: 0,
    band_values: { b1: 12.5 },
    expression_value: null,
    category_label: null,
  };
}

beforeEach(() => {
  cesium.viewers.length = 0;
  cesium.handlers.length = 0;
  cesium.pick = { lon: 17.17, lat: 44.7857 };
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("GlobeViewer layer stack", () => {
  it("draws the catalog order bottom-up, follows reordering, opacity and visibility", () => {
    const { update } = renderGlobe([layerState(rgb), layerState(dem)]);
    // Index 0 of the catalog is on top, so it is the last one in Cesium's collection.
    expect(stackIds()).toEqual([dem.id, rgb.id]);
    const rgbImagery = imageryOf(rgb.id);

    update([layerState(dem), layerState(rgb, { opacity: 0.4 })]);
    expect(stackIds()).toEqual([rgb.id, dem.id]);
    // Opacity is a property change, not a new layer with a new tile download.
    expect(imageryOf(rgb.id)).toBe(rgbImagery);
    expect(rgbImagery.alpha).toBe(0.4);

    update([layerState(dem), layerState(rgb, { visible: false })]);
    expect(rgbImagery.show).toBe(false);
  });

  it("does not create hidden layers and destroys removed ones", () => {
    const { update } = renderGlobe([layerState(rgb), layerState(dem, { visible: false })]);
    expect(stackIds()).toEqual([rgb.id]);

    const rgbImagery = imageryOf(rgb.id);
    update([]);
    expect(stackIds()).toEqual([]);
    expect(rgbImagery.destroyed).toBe(true);
  });

  it("handles 0 and 50 layers", () => {
    const many = Array.from({ length: 50 }, (_, i) =>
      layerState({ ...rgb, id: `layer-${i}` }, { visible: i % 2 === 0 }),
    );
    const { update } = renderGlobe([]);
    expect(stackIds()).toEqual([]);

    update(many);
    const expected = many
      .filter((l) => l.visible)
      .map((l) => l.layer.id)
      .reverse();
    expect(stackIds()).toEqual(expected);
  });

  it("keeps the old style under the new one until its tiles load, then destroys it", () => {
    const { update } = renderGlobe([layerState(dem)]);
    const old = imageryOf(dem.id);

    update([layerState(dem, { params: { ...dem.default_render_params, colormap: "inferno" } })]);
    const items = viewer().imageryLayers.items;
    expect(items).toContain(old);
    expect(items.indexOf(old)).toBe(items.length - 2);

    act(() => viewer().scene.globe.tileLoadProgressEvent.raiseEvent(0));
    expect(old.destroyed).toBe(true);
    expect(stackIds()).toEqual([dem.id]);
  });

  it("skips layers that are not ready or have no bounds", () => {
    renderGlobe([
      layerState({ ...rgb, id: "pending", status: "converting" }),
      layerState({ ...rgb, id: "nowhere", bounds_wgs84: null }),
    ]);
    expect(stackIds()).toEqual([]);
  });
});

describe("GlobeViewer cleanup", () => {
  it("destroys the viewer and the click handler and cancels a running point query", async () => {
    let signal: AbortSignal | undefined;
    vi.spyOn(apiClient, "queryPoint").mockImplementation((_id, _lon, _lat, _expr, s) => {
      signal = s;
      return new Promise(() => undefined);
    });
    const { unmount } = renderGlobe([layerState(rgb)]);
    const instance = viewer();
    const progress = instance.scene.globe.tileLoadProgressEvent;

    act(() => cesium.handlers[0].actions.get("LEFT_CLICK")!({ position: { x: 1, y: 1 } }));
    expect(signal?.aborted).toBe(false);

    unmount();
    expect(instance.isDestroyed()).toBe(true);
    expect(cesium.handlers[0].destroyed).toBe(true);
    expect(progress.listeners).toHaveLength(0);
    expect(signal?.aborted).toBe(true);
  });
});

describe("GlobeViewer point value", () => {
  it("finds a layer across the antimeridian and shows its value", async () => {
    const chukotka = {
      ...rgb,
      id: "chukotka",
      bounds_wgs84: [170, 60, -170, 70] as [number, number, number, number],
    };
    const query = vi.spyOn(apiClient, "queryPoint").mockResolvedValue(pointAnswer("chukotka"));
    cesium.pick = { lon: -175, lat: 65 };
    renderGlobe([layerState(chukotka)]);

    act(() => cesium.handlers[0].actions.get("LEFT_CLICK")!({ position: { x: 1, y: 1 } }));

    const [id, lon, lat] = query.mock.calls[0];
    expect(id).toBe("chukotka");
    expect(lon).toBeCloseTo(-175);
    expect(lat).toBeCloseTo(65);
    expect(await screen.findByText("12,5")).toBeInTheDocument();
  });

  it("answers Enter on the globe with the value under the screen center and closes on Esc", async () => {
    vi.spyOn(apiClient, "queryPoint").mockResolvedValue(pointAnswer(rgb.id));
    cesium.pick = { lon: 17.17, lat: 44.7857 };
    renderGlobe([layerState(rgb)]);
    const globe = screen.getByRole("application", { name: /3D-глобус/ });

    globe.focus();
    fireEvent.keyDown(globe, { key: "Enter" });

    expect(cesium.lastPickPosition).toMatchObject({ x: 400, y: 300 });
    const hud = await screen.findByRole("complementary", { name: "Значение в точке" });
    expect(hud).toHaveTextContent("Канал 1");

    fireEvent.click(screen.getByRole("button", { name: "Закрыть" }));
    expect(
      screen.queryByRole("complementary", { name: "Значение в точке" }),
    ).not.toBeInTheDocument();
  });

  it("shows a Russian message for a failed query, not the raw server text", async () => {
    vi.spyOn(apiClient, "queryPoint").mockRejectedValue(new ApiError(500, "Internal Server Error"));
    renderGlobe([layerState(rgb)]);

    act(() => cesium.handlers[0].actions.get("LEFT_CLICK")!({ position: { x: 1, y: 1 } }));

    expect(
      await screen.findByText(/Сервер временно недоступен \(ошибка 500\)/),
    ).toBeInTheDocument();
    expect(screen.queryByText("Internal Server Error")).not.toBeInTheDocument();
  });

  it("does not close the HUD when Esc is pressed inside a text field", async () => {
    vi.spyOn(apiClient, "queryPoint").mockResolvedValue(pointAnswer(rgb.id));
    render(
      <>
        <input aria-label="Поиск" />
        <GlobeViewer layers={[layerState(rgb)]} flyTarget={null} mockMode={false} colormaps={{}} />
      </>,
    );
    act(() => cesium.handlers[0].actions.get("LEFT_CLICK")!({ position: { x: 1, y: 1 } }));
    await screen.findByText("12,5");

    fireEvent.keyDown(screen.getByRole("textbox", { name: "Поиск" }), { key: "Escape" });
    expect(screen.getByRole("complementary", { name: "Значение в точке" })).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(
      screen.queryByRole("complementary", { name: "Значение в точке" }),
    ).not.toBeInTheDocument();
  });

  it("closes the HUD when the layer is hidden or the API mode switches", async () => {
    vi.spyOn(apiClient, "queryPoint").mockResolvedValue(pointAnswer(rgb.id));
    const { update } = renderGlobe([layerState(rgb)]);
    const click = () =>
      act(() => cesium.handlers[0].actions.get("LEFT_CLICK")!({ position: { x: 1, y: 1 } }));

    click();
    await screen.findByText("12,5");
    update([layerState(rgb, { visible: false })]);
    expect(screen.queryByText("12,5")).not.toBeInTheDocument();

    update([layerState(rgb)]);
    click();
    await screen.findByText("12,5");
    update([layerState(rgb)], true);
    expect(screen.queryByText("12,5")).not.toBeInTheDocument();
  });
});

describe("GlobeViewer tile warnings", () => {
  it("keeps a dismissed warning closed until the style changes", async () => {
    const { update } = renderGlobe([layerState(dem)]);
    const fail = () => act(() => imageryOf(dem.id).imageryProvider.errorEvent.raiseEvent());

    fail();
    const warning = await screen.findByText(/сервер не отдал 1 тайл/);
    expect(warning).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Скрыть предупреждение" }));
    await waitFor(() => expect(screen.queryByText(/сервер не отдал/)).not.toBeInTheDocument());
    fail();
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(screen.queryByText(/сервер не отдал/)).not.toBeInTheDocument();

    update([layerState(dem, { params: { ...dem.default_render_params, colormap: "inferno" } })]);
    fail();
    expect(await screen.findByText(/сервер не отдал 1 тайл/)).toBeInTheDocument();
  });
});

describe("GlobeViewer 3D terrain warning", () => {
  it("keeps a dismissed terrain warning closed while terrain tiles keep failing", async () => {
    const props = { flyTarget: null, mockMode: false, colormaps: {} };
    render(<GlobeViewer layers={[]} {...props} terrainLayerId={dem.id} terrainLayer={dem} />);
    const provider = viewer() as unknown as {
      terrainProvider: { errorEvent: { raiseEvent: (...args: unknown[]) => void } };
    };
    const fail = () => act(() => provider.terrainProvider.errorEvent.raiseEvent({}));

    fail();
    expect(await screen.findByText(/сервер не отдал 1 тайл/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Скрыть предупреждение" }));
    await waitFor(() => expect(screen.queryByText(/сервер не отдал/)).not.toBeInTheDocument());

    fail();
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(screen.queryByText(/сервер не отдал/)).not.toBeInTheDocument();
  });
});

describe("GlobeViewer terrain without vertical exaggeration", () => {
  it("leaves scene.verticalExaggeration untouched and renders no height scale slider", () => {
    const props = { flyTarget: null, mockMode: false, colormaps: {} };
    render(<GlobeViewer layers={[]} {...props} terrainLayerId={dem.id} terrainLayer={dem} />);

    expect(
      (viewer().scene as unknown as { verticalExaggeration?: number }).verticalExaggeration,
    ).toBeUndefined();
    expect(screen.queryByRole("slider", { name: /Масштаб высот 3D/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "3D-ракурс" })).toBeInTheDocument();
  });
});

describe("GlobeViewer items of the first audit without a test", () => {
  it("M5: shows the tile badge while the queue is not empty", () => {
    renderGlobe([layerState(rgb)]);
    const progress = viewer().scene.globe.tileLoadProgressEvent;

    act(() => progress.raiseEvent(12));
    expect(screen.getByText("Загружаю тайлы…")).toBeInTheDocument();
    act(() => progress.raiseEvent(3));
    expect(screen.getByText("Загружаю тайлы…")).toBeInTheDocument();
    act(() => progress.raiseEvent(0));
    expect(screen.queryByText("Загружаю тайлы…")).not.toBeInTheDocument();
  });

  it("picks the default basemap by theme and keeps a manual pick across theme changes", () => {
    const props = { layers: [], flyTarget: null, mockMode: false, colormaps: {} };
    const { rerender } = render(<GlobeViewer {...props} theme="light" />);
    const select = screen.getByRole("combobox", { name: /Подложка/ });
    expect(select).toHaveValue("osm");

    rerender(<GlobeViewer {...props} theme="dark" />);
    expect(select).toHaveValue("osm-dim");

    fireEvent.change(select, { target: { value: "topo" } });
    rerender(<GlobeViewer {...props} theme="light" />);
    expect(select).toHaveValue("topo");
  });

  it("L10: flies instantly when the viewer prefers reduced motion", () => {
    vi.stubGlobal("matchMedia", vi.fn().mockReturnValue({ matches: true } as MediaQueryList));
    try {
      const { rerender } = renderGlobe([layerState(rgb)]);
      rerender(
        <GlobeViewer
          layers={[layerState(rgb)]}
          flyTarget={{ layer: rgb, seq: 1 }}
          mockMode={false}
          colormaps={{}}
        />,
      );
      expect(viewer().camera.flyTo).toHaveBeenCalledWith(expect.objectContaining({ duration: 0 }));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps the fully drawn original under the newest style during a slider drag", () => {
    const { update } = renderGlobe([layerState(dem)]);
    const original = imageryOf(dem.id);
    const style = (azimuth: number) =>
      layerState(dem, { params: { ...dem.default_render_params, azimuth } });

    update([style(10)]);
    const middle = imageryOf(dem.id);
    update([style(20)]);
    const newest = imageryOf(dem.id);

    // The half-loaded middle step goes at once, otherwise every drag step keeps loading tiles.
    expect(middle.destroyed).toBe(true);
    expect(original.destroyed).toBe(false);
    const items = viewer().imageryLayers.items;
    expect(items.indexOf(original)).toBe(items.indexOf(newest) - 1);
  });
});
