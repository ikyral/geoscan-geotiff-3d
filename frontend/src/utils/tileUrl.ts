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

/**
 * Manual TOWGS84 changes the pixels behind the same tile URL: tag the URL with the parameters
 * so neither the browser cache nor Cesium serves tiles placed with the old datum.
 */
export function withDatumVersion(url: string, layer: Pick<LayerDetail, "datum_shift">): string {
  const shift = layer.datum_shift;
  if (shift?.source !== "user" || !shift.towgs84) return url;
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}datum=${encodeURIComponent(shift.towgs84.join(","))}`;
}

/** Heightmap tile of a DEM layer, versioned by its manual datum like the imagery. */
export function terrainTileUrl(
  layer: Pick<LayerDetail, "id" | "datum_shift">,
  z: number,
  x: number,
  y: number,
  baseUrl = "",
): string {
  const base = baseUrl.replace(/\/+$/, "");
  return withDatumVersion(
    `${base}/tiles/${encodeURIComponent(layer.id)}/terrain/${z}/${x}/${y}.f32`,
    layer,
  );
}
