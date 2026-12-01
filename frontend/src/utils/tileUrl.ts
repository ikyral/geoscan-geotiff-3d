import type { RenderParams, ResamplingMethod } from "../types/api";

export interface TerrainTileOptions {
  size?: number;
  resampling?: ResamplingMethod;
  nodata?: number | null;
  fill?: number;
}

/**
 * Build a CesiumJS-compatible XYZ tile URL template without escaping `{z}`, `{x}`, `{y}`.
 */
export function buildTileUrlTemplate(
  layerId: string,
  params?: Partial<RenderParams>,
  baseUrl = "",
): string {
  const cleanBase = baseUrl.replace(/\/+$/, "");
  const path = `${cleanBase}/tiles/${encodeURIComponent(layerId)}/{z}/{x}/{y}.png`;
  if (!params) {
    return path;
  }

  const query = new URLSearchParams();
  if (params.expression) {
    query.set("expression", params.expression);
  } else if (params.bidx && params.bidx.length > 0) {
    query.set("bidx", params.bidx.join(","));
  }

  if (params.rescale) {
    query.set("rescale", params.rescale);
  }
  if (params.colormap) {
    query.set("colormap", params.colormap);
  }
  if (params.hillshade !== undefined) {
    query.set("hillshade", String(params.hillshade));
  }
  if (params.hillshade) {
    if (params.azimuth !== undefined) query.set("azimuth", String(params.azimuth));
    if (params.altitude !== undefined) query.set("altitude", String(params.altitude));
    if (params.z_factor !== undefined) query.set("z_factor", String(params.z_factor));
  }
  if (params.resampling) {
    query.set("resampling", params.resampling);
  }
  if (params.nodata !== undefined && params.nodata !== null) {
    query.set("nodata", String(params.nodata));
  }

  const qs = query.toString();
  return qs ? `${path}?${qs}` : path;
}

/**
 * Build a CesiumJS-compatible Float32 terrain tile URL template without escaping `{z}`, `{x}`, `{y}`.
 */
export function buildTerrainTileUrlTemplate(
  layerId: string,
  options?: TerrainTileOptions,
  baseUrl = "",
): string {
  const cleanBase = baseUrl.replace(/\/+$/, "");
  const path = `${cleanBase}/tiles/${encodeURIComponent(layerId)}/terrain/{z}/{x}/{y}.f32`;
  if (!options) {
    return path;
  }

  const query = new URLSearchParams();
  if (options.size !== undefined) {
    query.set("size", String(options.size));
  }
  if (options.resampling !== undefined) {
    query.set("resampling", options.resampling);
  }
  if (options.nodata !== undefined && options.nodata !== null) {
    query.set("nodata", String(options.nodata));
  }
  if (options.fill !== undefined) {
    query.set("fill", String(options.fill));
  }

  const qs = query.toString();
  return qs ? `${path}?${qs}` : path;
}
