import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiClient, ApiError } from "../api/client";

class FakeXhr {
  static last: FakeXhr | null = null;
  method = "";
  url = "";
  status = 0;
  response: unknown = null;
  responseType = "";
  body: unknown = null;
  upload: { onprogress: ((e: Partial<ProgressEvent>) => void) | null } = { onprogress: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;

  constructor() {
    FakeXhr.last = this;
  }

  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }

  send(body: unknown) {
    this.body = body;
  }

  respond(status: number, response: unknown) {
    this.status = status;
    this.response = response;
    this.onload?.();
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  FakeXhr.last = null;
});

describe("ApiClient real mode", () => {
  it("uploads through XMLHttpRequest and reports byte progress", async () => {
    vi.stubGlobal("XMLHttpRequest", FakeXhr);
    const client = new ApiClient({ mockMode: false, baseUrl: "http://api.local/" });
    const progress: number[] = [];

    const promise = client.uploadLayers([new File(["x"], "a.tif")], (f) => progress.push(f));
    const xhr = FakeXhr.last!;
    expect(xhr.method).toBe("POST");
    expect(xhr.url).toBe("http://api.local/api/layers/upload");
    expect(xhr.body).toBeInstanceOf(FormData);
    expect((xhr.body as FormData).getAll("files")).toHaveLength(1);

    xhr.upload.onprogress?.({ lengthComputable: true, loaded: 25, total: 100 });
    xhr.respond(202, { layers: [] });

    await expect(promise).resolves.toEqual({ layers: [] });
    expect(progress).toEqual([0.25, 1]);
  });

  it("maps upload validation errors to ApiError with the server detail", async () => {
    vi.stubGlobal("XMLHttpRequest", FakeXhr);
    const client = new ApiClient({ mockMode: false });

    const promise = client.uploadLayers([new File(["x"], "a.tif")]);
    FakeXhr.last!.respond(400, { detail: "Not a TIFF file" });

    await expect(promise).rejects.toMatchObject({ status: 400, message: "Not a TIFF file" });
  });

  it("raises ApiError for failed JSON requests and builds the point query URL", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ detail: "Layer not found." }), { status: 404 }),
      );
    vi.stubGlobal("fetch", fetchMock);
    const client = new ApiClient({ mockMode: false });

    const error = await client.queryPoint("id 1", 30.5, 59.9, "(b2-b1)").catch((e) => e);

    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(404);
    expect(error.message).toBe("Layer not found.");
    const url = String(fetchMock.mock.calls[0][0]);
    expect(url).toContain("/api/layers/id%201/point?");
    expect(url).toContain("lon=30.5");
    expect(url).toContain("expression=%28b2-b1%29");
  });
});

describe("ApiClient mock mode", () => {
  it("walks uploaded layers through the COG pipeline on each detail poll", async () => {
    const client = new ApiClient({ mockMode: true });
    const progress: number[] = [];
    const { layers } = await client.uploadLayers([new File(["x"], "новый слой.tif")], (f) =>
      progress.push(f),
    );

    expect(progress.at(-1)).toBe(1);
    expect(layers[0].status).toBe("queued");
    expect(layers[0].source).toBe("uploaded");

    const statuses: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      statuses.push((await client.getLayerDetail(layers[0].id)).status);
    }
    expect(statuses).toEqual(["scanning", "converting", "converting", "ready", "ready", "ready"]);
    expect((await client.listLayers())[0].name).toBe("новый слой.tif");

    await client.deleteLayer(layers[0].id);
    await expect(client.getLayerDetail(layers[0].id)).rejects.toMatchObject({ status: 404 });
  });

  it("returns category labels for categorical point queries", async () => {
    const client = new ApiClient({ mockMode: true });
    const result = await client.queryPoint("mock-landcover-classes", 30.32, 59.94);
    const labels = ["Лесной покров", "Сельхозугодья", "Водные объекты", "Застройка"];
    expect(labels).toContain(result.category_label);
  });

  it("refuses to delete preloaded layers", async () => {
    const client = new ApiClient({ mockMode: true });
    await expect(client.deleteLayer("mock-rgb-banjaluka")).rejects.toMatchObject({ status: 403 });
  });
});
