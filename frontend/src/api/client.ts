import type {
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

export class ApiClient {
  private readonly baseUrl: string;
  private mockMode: boolean;
  private mockStore: LayerDetail[];

  constructor(options?: { baseUrl?: string; mockMode?: boolean }) {
    const envBase = (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? "";
    const envMock = (import.meta.env.VITE_API_MOCK as string | undefined) === "true";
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
    const response = await fetch(`${this.baseUrl}${path}`, init);
    if (!response.ok) {
      let message = `HTTP ${response.status}`;
      try {
        const body = (await response.json()) as { detail?: string };
        if (body.detail) message = body.detail;
      } catch {
        // Keep status message when error body is not JSON
      }
      throw new ApiError(response.status, message);
    }
    if (response.status === 204) {
      return undefined as T;
    }
    return (await response.json()) as T;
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
      const found = this.mockStore.find((item) => item.id === layerId);
      if (!found) {
        throw new ApiError(404, "Layer not found.");
      }
      return structuredClone(found);
    }
    return this.request<LayerDetail>(`/api/layers/${encodeURIComponent(layerId)}`);
  }

  async uploadLayers(files: File[]): Promise<UploadResponse> {
    if (this.mockMode) {
      const added: LayerSummary[] = files.map((file, idx) => {
        const id = `mock-upload-${Date.now()}-${idx}`;
        const detail: LayerDetail = {
          ...structuredClone(MOCK_LAYERS[0]),
          id,
          name: file.name,
          relative_path: `uploads/${file.name}`,
          source: "uploaded",
          file_size_bytes: file.size,
          created_at: new Date().toISOString(),
          tile_url_template: `/tiles/${id}/{z}/{x}/{y}.png`,
          preview_url: `/api/layers/${id}/preview.png`,
        };
        this.mockStore.unshift(detail);
        return detail;
      });
      return { layers: added };
    }

    const form = new FormData();
    for (const file of files) {
      form.append("files", file);
    }
    return this.request<UploadResponse>("/api/layers/upload", {
      method: "POST",
      body: form,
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
      const target = this.mockStore.find((l) => l.id === layerId);
      if (!target) throw new ApiError(404, "Layer not found.");
      if (target.source === "preloaded") {
        throw new ApiError(403, "Preloaded layers cannot be deleted.");
      }
      this.mockStore = this.mockStore.filter((l) => l.id !== layerId);
      return;
    }
    await this.request<void>(`/api/layers/${encodeURIComponent(layerId)}`, {
      method: "DELETE",
    });
  }

  async queryPoint(
    layerId: string,
    lon: number,
    lat: number,
    expression?: string,
  ): Promise<PointQueryResponse> {
    if (this.mockMode) {
      return {
        layer_id: layerId,
        lon,
        lat,
        band_values: { b1: 142.5 },
        expression_value: expression ? 0.64 : null,
        category_label: null,
      };
    }
    const qs = new URLSearchParams({ lon: String(lon), lat: String(lat) });
    if (expression) qs.set("expression", expression);
    return this.request<PointQueryResponse>(
      `/api/layers/${encodeURIComponent(layerId)}/point?${qs.toString()}`,
    );
  }
}

export const apiClient = new ApiClient();
