import type {
  DatumShift,
  HealthResponse,
  LayerDetail,
  LayerSummary,
  PointQueryResponse,
  PresetsResponse,
  RescanResponse,
  UploadResponse,
} from "../types/api";
import { MOCK_LAYERS, MOCK_PRESETS } from "./mockData";

export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export type UploadProgressHandler = (fraction: number) => void;

export const OFFLINE_MESSAGE = "Нет связи с сервером";
const UPLOAD_CANCELLED = "Загрузка отменена";
const BAD_RESPONSE = "Сервер вернул некорректный ответ";

/**
 * A backend that accepted the connection but hangs (GDAL stuck on a broken file) would keep
 * polling and reconnect timers waiting forever: their "one request at a time" guard never clears.
 */
export const REQUEST_TIMEOUT_MS = 30_000;

/** The caller cancelled the request itself: nothing to report to the user. */
export function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === "AbortError";
}

/**
 * The backend cannot be used: network failure, or any 5xx. A proxy in front of a stopped
 * backend answers 502 (nginx) or a bare 500 (Vite dev server), not a network error.
 */
export function isOfflineError(err: unknown): boolean {
  return err instanceof ApiError && (err.status === 0 || err.status >= 500);
}

const CYRILLIC = /[А-яЁё]/;

/**
 * Text for an error banner. The backend writes its details in English and HTTP codes mean
 * nothing to a user: Russian messages are kept, the rest becomes `fallback` with the code.
 */
export function describeError(err: unknown, fallback: string): string {
  if (err instanceof ApiError) {
    if (err.status === 0 || CYRILLIC.test(err.message)) return err.message;
    if (err.status >= 500) {
      return `Сервер временно недоступен (ошибка ${err.status}). Повторите чуть позже.`;
    }
    return `${fallback} (ошибка ${err.status})`;
  }
  return err instanceof Error && CYRILLIC.test(err.message) ? err.message : fallback;
}

/** Mock conversion pipeline: every detail poll advances an uploaded layer one step. */
const MOCK_PIPELINE: Array<Pick<LayerSummary, "status" | "progress" | "status_message">> = [
  { status: "queued", progress: 0, status_message: "Ожидает анализа" },
  { status: "scanning", progress: 15, status_message: "Чтение заголовка и статистики" },
  { status: "converting", progress: 45, status_message: "Конвертация в COG" },
  { status: "converting", progress: 80, status_message: "Построение уменьшенных копий" },
  { status: "ready", progress: 100, status_message: "Обработка завершена" },
];

function extractDetail(body: unknown): string | null {
  if (body && typeof body === "object" && "detail" in body) {
    const detail = (body as { detail: unknown }).detail;
    if (typeof detail === "string") return detail;
  }
  return null;
}

export class ApiClient {
  private readonly baseUrl: string;
  private mockMode: boolean;
  private mockStore: LayerDetail[];
  private mockPipelineStep: Map<string, number> = new Map();

  constructor(options?: { baseUrl?: string; mockMode?: boolean }) {
    const envBase = import.meta.env.VITE_API_BASE_URL ?? "";
    const envMock = import.meta.env.VITE_API_MOCK === "true";
    this.baseUrl = (options?.baseUrl ?? envBase).replace(/\/+$/, "");
    this.mockMode = options?.mockMode ?? envMock;
    this.mockStore = structuredClone(MOCK_LAYERS);
  }

  get isMockMode(): boolean {
    return this.mockMode;
  }

  setMockMode(enabled: boolean): void {
    this.mockMode = enabled;
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    const callerSignal = init?.signal ?? undefined;
    const controller = new AbortController();
    let timedOut = false;
    const timer = window.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, REQUEST_TIMEOUT_MS);
    const forwardAbort = () => controller.abort();
    if (callerSignal?.aborted) controller.abort();
    callerSignal?.addEventListener("abort", forwardAbort, { once: true });
    try {
      return await this.send<T>(path, { ...init, signal: controller.signal }, () => timedOut);
    } finally {
      window.clearTimeout(timer);
      callerSignal?.removeEventListener("abort", forwardAbort);
    }
  }

  private async send<T>(path: string, init: RequestInit, timedOut: () => boolean): Promise<T> {
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}${path}`, init);
    } catch (err) {
      if (timedOut()) throw new ApiError(0, "Сервер не ответил за 30 секунд");
      // A cancelled request is the caller's decision, not a lost connection.
      if (isAbortError(err)) throw err;
      // fetch rejects only on network failures, with an English browser message.
      throw new ApiError(0, OFFLINE_MESSAGE);
    }
    if (!response.ok) {
      let message = `HTTP ${response.status}`;
      try {
        message = extractDetail(await response.json()) ?? message;
      } catch {
        // Keep status message when error body is not JSON
      }
      throw new ApiError(response.status, message);
    }
    if (response.status === 204) {
      return undefined as T;
    }
    try {
      return (await response.json()) as T;
    } catch {
      // An HTML page instead of JSON: the proxy answered with index.html, not the backend.
      throw new ApiError(response.status, BAD_RESPONSE);
    }
  }

  private findMockLayer(layerId: string): LayerDetail {
    const found = this.mockStore.find((item) => item.id === layerId);
    if (!found) throw new ApiError(404, "Слой не найден.");
    return found;
  }

  private advanceMockPipeline(layer: LayerDetail): void {
    const step = this.mockPipelineStep.get(layer.id);
    if (step === undefined) return;
    const next = Math.min(step + 1, MOCK_PIPELINE.length - 1);
    Object.assign(layer, MOCK_PIPELINE[next]);
    if (next === MOCK_PIPELINE.length - 1) {
      layer.processing_time_ms = 1840;
      this.mockPipelineStep.delete(layer.id);
    } else {
      this.mockPipelineStep.set(layer.id, next);
    }
  }

  async getHealth(): Promise<HealthResponse> {
    if (this.mockMode) {
      return {
        status: "ok (mock)",
        version: "0.1.0",
        gdal_version: "mock",
        layers_ready: this.mockStore.filter((l) => l.status === "ready").length,
      };
    }
    return this.request<HealthResponse>("/api/health");
  }

  async getPresets(): Promise<PresetsResponse> {
    if (this.mockMode) {
      return structuredClone(MOCK_PRESETS);
    }
    return this.request<PresetsResponse>("/api/presets");
  }

  async listLayers(): Promise<LayerSummary[]> {
    if (this.mockMode) {
      return this.mockStore.map((item) => ({ ...item }));
    }
    return this.request<LayerSummary[]>("/api/layers");
  }

  async getLayerDetail(layerId: string): Promise<LayerDetail> {
    if (this.mockMode) {
      const found = this.findMockLayer(layerId);
      this.advanceMockPipeline(found);
      return structuredClone(found);
    }
    return this.request<LayerDetail>(`/api/layers/${encodeURIComponent(layerId)}`);
  }

  /**
   * Upload GeoTIFF files; `onProgress` receives the fraction of request bytes sent (`0..1`).
   * Aborting `signal` cancels the transfer.
   */
  async uploadLayers(
    files: File[],
    onProgress?: UploadProgressHandler,
    signal?: AbortSignal,
  ): Promise<UploadResponse> {
    if (this.mockMode) {
      onProgress?.(0.5);
      const added: LayerSummary[] = files.map((file, idx) => {
        const id = `mock-upload-${Date.now()}-${idx}`;
        const detail: LayerDetail = {
          ...structuredClone(MOCK_LAYERS[0]),
          ...MOCK_PIPELINE[0],
          id,
          name: file.name,
          relative_path: `uploads/${file.name}`,
          source: "uploaded",
          file_size_bytes: file.size,
          processing_time_ms: null,
          created_at: new Date().toISOString(),
          tile_url_template: `/tiles/${id}/{z}/{x}/{y}.png`,
          preview_url: `/api/layers/${id}/preview.png`,
        };
        this.mockStore.unshift(detail);
        this.mockPipelineStep.set(id, 0);
        return { ...detail };
      });
      onProgress?.(1);
      return { layers: added };
    }

    const form = new FormData();
    for (const file of files) {
      form.append("files", file);
    }
    // XMLHttpRequest instead of fetch: only XHR reports upload progress of request bytes.
    return new Promise<UploadResponse>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", `${this.baseUrl}/api/layers/upload`);
      xhr.responseType = "json";
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable && event.total > 0) onProgress?.(event.loaded / event.total);
      };
      xhr.onload = () => {
        const body: unknown = xhr.response;
        if (xhr.status >= 200 && xhr.status < 300) {
          // An HTML fallback page parses to null, a foreign JSON has no list: both are unusable.
          if (!Array.isArray((body as Partial<UploadResponse> | null)?.layers)) {
            reject(new ApiError(xhr.status, BAD_RESPONSE));
            return;
          }
          onProgress?.(1);
          resolve(body as UploadResponse);
          return;
        }
        reject(new ApiError(xhr.status, extractDetail(body) ?? `HTTP ${xhr.status}`));
      };
      // The backend rejects an oversized file by its Content-Length and closes the socket while
      // the browser is still sending: that arrives here as a network error, not as a 413.
      xhr.onerror = () =>
        reject(
          new ApiError(
            0,
            "Загрузка прервана: сервер закрыл соединение. Возможно, файл больше допустимого " +
              "размера или сервер недоступен.",
          ),
        );
      xhr.onabort = () => reject(new ApiError(0, UPLOAD_CANCELLED));
      if (signal?.aborted) {
        reject(new ApiError(0, UPLOAD_CANCELLED));
        return;
      }
      signal?.addEventListener("abort", () => xhr.abort(), { once: true });
      xhr.send(form);
    });
  }

  async rescan(): Promise<RescanResponse> {
    if (this.mockMode) {
      return { discovered: 0, already_indexed: this.mockStore.length, queued_for_cog: 0 };
    }
    return this.request<RescanResponse>("/api/layers/rescan", { method: "POST" });
  }

  async deleteLayer(layerId: string): Promise<void> {
    if (this.mockMode) {
      const target = this.findMockLayer(layerId);
      if (target.source === "preloaded") {
        throw new ApiError(403, "Слои из папки удалить нельзя.");
      }
      this.mockStore = this.mockStore.filter((l) => l.id !== layerId);
      this.mockPipelineStep.delete(layerId);
      return;
    }
    await this.request<void>(`/api/layers/${encodeURIComponent(layerId)}`, {
      method: "DELETE",
    });
  }

  /**
   * Manual TOWGS84 for a layer in a custom CRS; `null` restores the automatic choice. The
   * server recomputes the WGS84 bounds and drops its tile cache for the layer.
   */
  async updateLayerDatum(layerId: string, towgs84: number[] | null): Promise<LayerDetail> {
    if (this.mockMode) {
      const layer = this.findMockLayer(layerId);
      if (!layer.processing_flags.is_custom_crs) {
        throw new ApiError(
          400,
          "Сдвиг датума меняется только для нестандартной системы координат.",
        );
      }
      const original = MOCK_LAYERS.find((item) => item.id === layerId)?.datum_shift ?? null;
      const manual: DatumShift = {
        source: "user",
        towgs84: [...(towgs84 ?? [])],
        label: "Параметры заданы вручную",
        shift_meters: null,
        warning: null,
      };
      layer.datum_shift = towgs84 ? manual : original && structuredClone(original);
      return structuredClone(layer);
    }
    return this.request<LayerDetail>(`/api/layers/${encodeURIComponent(layerId)}/datum`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ towgs84 }),
    });
  }

  async queryPoint(
    layerId: string,
    lon: number,
    lat: number,
    expression?: string,
    signal?: AbortSignal,
  ): Promise<PointQueryResponse> {
    if (this.mockMode) {
      const layer = this.findMockLayer(layerId);
      const frac = (band: number) => Math.abs(Math.sin(lon * 997 + lat * 613 + band));
      const bandValues: Record<string, number | null> = {};
      for (const band of layer.data_bands) {
        const stat = layer.bands_stats.find((s) => s.band_index === band);
        const value = stat ? stat.p2 + frac(band) * (stat.p98 - stat.p2) : frac(band) * 255;
        bandValues[`b${band}`] = Number(value.toFixed(2));
      }
      const categories = layer.categories ?? [];
      const category = categories.length
        ? categories[Math.floor(frac(0) * categories.length) % categories.length]
        : null;
      if (category) bandValues.b1 = category.value;
      return {
        layer_id: layerId,
        lon,
        lat,
        band_values: bandValues,
        expression_value: expression ? Number((frac(7) * 1.1 - 0.2).toFixed(3)) : null,
        category_label: category?.label ?? null,
      };
    }
    const qs = new URLSearchParams({ lon: String(lon), lat: String(lat) });
    if (expression) qs.set("expression", expression);
    return this.request<PointQueryResponse>(
      `/api/layers/${encodeURIComponent(layerId)}/point?${qs.toString()}`,
      { signal },
    );
  }
}

export const apiClient = new ApiClient();
