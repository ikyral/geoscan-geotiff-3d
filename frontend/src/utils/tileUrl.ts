import type { LayerDetail, RenderParams } from "../types/api";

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

/** Heightmap tile of a DEM layer. */
export function terrainTileUrl(
  layer: Pick<LayerDetail, "id">,
  z: number,
  x: number,
  y: number,
  baseUrl = "",
): string {
  const base = baseUrl.replace(/\/+$/, "");
  return `${base}/tiles/${encodeURIComponent(layer.id)}/terrain/${z}/${x}/${y}.f32`;
}
