export type ComplexityTier = "simple" | "medium" | "complex";

export type RasterKind =
  "rgb_ortho" | "dem_elevation" | "single_band_continuous" | "categorical" | "multispectral";

export type ContinuousSubKind = "elevation" | "thermal" | "index" | "generic";

export type LayerStatus = "queued" | "scanning" | "converting" | "ready" | "error";

export type LayerSource = "preloaded" | "uploaded";

export type ResamplingMethod = "nearest" | "bilinear" | "cubic";

export interface ProcessingFlags {
  is_bigtiff: boolean;
  is_cog_native: boolean;
  is_zero_copy: boolean;
  needs_cog_conversion: boolean;
  needs_reprojection: boolean;
  is_custom_crs: boolean;
  has_alpha: boolean;
  has_nodata: boolean;
  has_colormap: boolean;
}

export interface BandStats {
  band_index: number;
  description: string | null;
  color_interp: string;
  min: number;
  max: number;
  mean: number;
  std: number;
  p2: number;
  p98: number;
  valid_percent: number;
  histogram_counts: number[];
  histogram_bins: number[];
}

export interface CategoryItem {
  value: number;
  label: string;
  color_hex: string;
  pixel_percent: number | null;
}

export interface SpectralPreset {
  id: string;
  name: string;
  mode: "rgb" | "expression";
  bidx: number[] | null;
  expression: string | null;
  rescale: string | null;
  colormap: string | null;
}

export interface RenderParams {
  bidx: number[] | null;
  expression: string | null;
  rescale: string | null;
  colormap: string | null;
  hillshade: boolean;
  azimuth: number;
  altitude: number;
  z_factor: number;
  resampling: ResamplingMethod;
  nodata: number | null;
}

export interface LayerSummary {
  id: string;
  name: string;
  relative_path: string;
  source: LayerSource;
  status: LayerStatus;
  status_message: string | null;
  progress: number;
  complexity_tier: ComplexityTier;
  raster_kind: RasterKind;
  sub_kind: ContinuousSubKind | null;
  bounds_wgs84: [number, number, number, number] | null;
  width: number;
  height: number;
  band_count: number;
  dtype: string;
  crs_name: string;
  file_size_bytes: number;
  processing_time_ms: number | null;
  created_at: string;
  tile_url_template: string;
  preview_url: string;
}

export interface LayerDetail extends LayerSummary {
  min_zoom: number;
  max_zoom: number;
  gsd_meters: number | null;
  crs_epsg: number | null;
  crs_wkt: string | null;
  cog_size_bytes: number | null;
  data_bands: number[];
  alpha_band: number | null;
  nodata: number | string | null;
  processing_flags: ProcessingFlags;
  bands_stats: BandStats[];
  categories: CategoryItem[] | null;
  spectral_presets: SpectralPreset[];
  default_render_params: RenderParams;
  /** Null when the CRS needs no datum shift; absent from servers older than the field. */
  datum_shift?: DatumShift | null;
  /** Decision path of the classifier; absent or empty on older servers. */
  classification_trace?: ClassificationStep[];
}

/** One rule the classifier evaluated: the question, its answer and the fact behind it. */
export interface ClassificationStep {
  id: string;
  question: string;
  passed: boolean;
  evidence: string;
}

/**
 * Where the TOWGS84 parameters come from: the file itself, Pulkovo 1942 defaults for a custom
 * CRS on the Krassovsky ellipsoid, manual input, or nowhere (unknown shift, nothing applied).
 */
export type DatumShiftSource = "file" | "default" | "user" | "none";

export interface DatumShift {
  source: DatumShiftSource;
  /** dx, dy, dz (m), rx, ry, rz (arc seconds), scale (ppm); PROJ position-vector convention. */
  towgs84: number[] | null;
  label: string;
  /** Ground offset at the raster center caused by the shift. */
  shift_meters: number | null;
  warning: string | null;
}

export interface DatumShiftUpdate {
  towgs84: number[] | null;
}

export interface HealthResponse {
  status: string;
  version: string;
  gdal_version: string;
  layers_ready: number;
}

export interface ColormapPreset {
  id: string;
  name: string;
  category: "sequential" | "diverging" | "terrain";
  stops: string[];
}

export interface ExpressionPreset {
  id: string;
  name: string;
  formula_template: string;
  default_colormap: string;
  default_rescale: string;
}

export interface PresetsResponse {
  colormaps: ColormapPreset[];
  expressions: ExpressionPreset[];
}

export interface UploadResponse {
  layers: LayerSummary[];
}

export interface RescanResponse {
  discovered: number;
  already_indexed: number;
  queued_for_cog: number;
}

export interface PointQueryResponse {
  layer_id: string;
  lon: number;
  lat: number;
  band_values: Record<string, number | null>;
  expression_value: number | null;
  category_label: string | null;
}
