import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ApiClient,
  ApiError,
  OFFLINE_MESSAGE,
  REQUEST_TIMEOUT_MS,
  describeError,
  isAbortError,
  isOfflineError,
} from "../api/client";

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

  abort() {
    this.onabort?.();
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

  it("passes an abort signal to the point query so stale clicks can be cancelled", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({}), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new ApiClient({ mockMode: false });
    const controller = new AbortController();

    await client.queryPoint("a", 1, 2, undefined, controller.signal);

    expect(fetchMock.mock.calls[0][1]).toMatchObject({ signal: controller.signal });
  });
});

describe("ApiClient offline handling", () => {
  it("turns a browser network failure into a readable offline ApiError", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    const client = new ApiClient({ mockMode: false });

    const error = await client.getHealth().catch((e) => e);

    expect(error).toBeInstanceOf(ApiError);
    expect(error.message).toBe(OFFLINE_MESSAGE);
    expect(isOfflineError(error)).toBe(true);
    expect(isOfflineError(new ApiError(502, "Bad Gateway"))).toBe(true);
    // Vite dev proxy with the backend stopped.
    expect(isOfflineError(new ApiError(500, "HTTP 500"))).toBe(true);
    expect(isOfflineError(new ApiError(404, "Layer not found."))).toBe(false);
  });

  it("reports an HTML page instead of JSON as a readable ApiError", async () => {
    // nginx answers index.html when /api is not proxied to the backend.
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response("<!doctype html>", { status: 200 })),
    );
    const client = new ApiClient({ mockMode: false });

    const error = await client.listLayers().catch((e) => e);

    expect(error).toBeInstanceOf(ApiError);
    expect(error.message).toBe("Сервер вернул некорректный ответ");
  });

  it("cancels an upload through AbortSignal", async () => {
    vi.stubGlobal("XMLHttpRequest", FakeXhr);
    const client = new ApiClient({ mockMode: false });
    const controller = new AbortController();

    const promise = client.uploadLayers([new File(["x"], "a.tif")], undefined, controller.signal);
    controller.abort();

    await expect(promise).rejects.toMatchObject({ status: 0, message: "Загрузка отменена" });
  });

  it("re-throws AbortError unchanged instead of classifying it as offline", async () => {
    const abortErr = new DOMException("The operation was aborted.", "AbortError");
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(abortErr));
    const client = new ApiClient({ mockMode: false });

    const error = await client.queryPoint("a", 1, 2).catch((e) => e);
    expect(error).toBe(abortErr);
    expect(isOfflineError(error)).toBe(false);
  });

  it("rejects non-JSON 200 XHR upload responses with a readable ApiError", async () => {
    vi.stubGlobal("XMLHttpRequest", FakeXhr);
    const client = new ApiClient({ mockMode: false });

    const promise = client.uploadLayers([new File(["x"], "a.tif")]);
    FakeXhr.last!.respond(200, "<!doctype html>");

    await expect(promise).rejects.toMatchObject({
      status: 200,
      message: "Сервер вернул некорректный ответ",
    });
  });
});

describe("ApiClient failures", () => {
  /** A fetch that never answers, like a backend stuck in GDAL; it only honours the signal. */
  function hangingFetch() {
    return vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("The operation was aborted.", "AbortError")),
          );
        }),
    );
  }

  it("keeps a cancelled request apart from a lost connection", async () => {
    vi.stubGlobal("fetch", hangingFetch());
    const client = new ApiClient({ mockMode: false });
    const controller = new AbortController();

    const pending = client.queryPoint("a", 1, 2, undefined, controller.signal).catch((e) => e);
    controller.abort();
    const error = await pending;

    expect(isAbortError(error)).toBe(true);
    expect(isOfflineError(error)).toBe(false);
  });

  it("gives up on a request the server never answers, so polling does not freeze", async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal("fetch", hangingFetch());
      const client = new ApiClient({ mockMode: false });

      const pending = client.listLayers().catch((e) => e);
      await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
      const error = await pending;

      expect(error).toBeInstanceOf(ApiError);
      expect(isOfflineError(error)).toBe(true);
      expect(error.message).toMatch(/не ответил/);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    [400, { detail: "Invalid expression" }, false, "Не удалось (ошибка 400)"],
    [413, "<html>413 Request Entity Too Large</html>", false, "Не удалось (ошибка 413)"],
    [500, "Internal Server Error", true, "Сервер временно недоступен (ошибка 500)"],
  ])("maps HTTP %i to a Russian message", async (status, body, offline, text) => {
    const payload = typeof body === "string" ? body : JSON.stringify(body);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(payload, { status })));
    const client = new ApiClient({ mockMode: false });

    const error = await client.rescan().catch((e) => e);

    expect(error).toMatchObject({ status });
    expect(isOfflineError(error)).toBe(offline);
    expect(describeError(error, "Не удалось")).toContain(text);
  });

  it("rejects an upload answered with 2xx but without a layer list", async () => {
    vi.stubGlobal("XMLHttpRequest", FakeXhr);
    const client = new ApiClient({ mockMode: false });

    const promise = client.uploadLayers([new File(["x"], "a.tif")]);
    FakeXhr.last!.respond(202, { status: "accepted" });

    await expect(promise).rejects.toMatchObject({ message: "Сервер вернул некорректный ответ" });
  });

  it("does not blame the network alone when the server drops an upload", async () => {
    vi.stubGlobal("XMLHttpRequest", FakeXhr);
    const client = new ApiClient({ mockMode: false });

    const promise = client.uploadLayers([new File(["x"], "a.tif")]);
    FakeXhr.last!.onerror?.();

    // The backend answers 413 by Content-Length and closes the socket mid-body.
    await expect(promise).rejects.toMatchObject({
      status: 0,
      message: expect.stringMatching(/больше допустимого/),
    });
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

describe("describeError", () => {
  it("keeps Russian messages and hides English server details behind a fallback", () => {
    expect(describeError(new ApiError(0, OFFLINE_MESSAGE), "x")).toBe(OFFLINE_MESSAGE);
    expect(describeError(new ApiError(404, "Слой не найден."), "x")).toBe("Слой не найден.");
    expect(
      describeError(new ApiError(403, "Preloaded layers are read-only"), "Не удалось удалить слой"),
    ).toBe("Не удалось удалить слой (ошибка 403)");
    expect(describeError(new ApiError(502, "Bad Gateway"), "x")).toBe(
      "Сервер временно недоступен (ошибка 502). Повторите чуть позже.",
    );
    expect(describeError(new TypeError("boom"), "Что-то пошло не так")).toBe("Что-то пошло не так");
  });
});
