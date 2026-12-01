"""Pydantic v2 data contracts aligned 1:1 with contracts/openapi.json."""

from datetime import datetime
from typing import Literal

from pydantic import BaseModel, Field

ComplexityTier = Literal["simple", "medium", "complex"]
RasterKind = Literal[
    "rgb_ortho",
    "dem_elevation",
    "single_band_continuous",
    "categorical",
    "multispectral",
]
ContinuousSubKind = Literal["elevation", "thermal", "index", "generic"]
LayerStatus = Literal["queued", "scanning", "converting", "ready", "error"]
LayerSource = Literal["preloaded", "uploaded"]
ResamplingMethod = Literal["nearest", "bilinear", "cubic"]
DatumShiftSource = Literal["file", "default", "user", "none"]


class ProcessingFlags(BaseModel):
    """Technical characteristics detected during GeoTIFF inspection."""

    is_bigtiff: bool
    is_cog_native: bool
    is_zero_copy: bool
    needs_cog_conversion: bool
    needs_reprojection: bool
    is_custom_crs: bool
    has_alpha: bool
    has_nodata: bool
    has_colormap: bool


class BandStats(BaseModel):
    """Per-band descriptive statistics and histogram computed from overview samples."""

    band_index: int
    description: str | None = None
    color_interp: str
    min: float
    max: float
    mean: float
    std: float
    p2: float
    p98: float
    valid_percent: float
    histogram_counts: list[int]
    histogram_bins: list[float]


class CategoryItem(BaseModel):
    """Class entry for discrete/categorical rasters."""

    value: int
    label: str
    color_hex: str
    pixel_percent: float | None = None


class SpectralPreset(BaseModel):
    """One-click band combination or spectral index preset."""

    id: str
    name: str
    mode: Literal["rgb", "expression"]
    bidx: list[int] | None = None
    expression: str | None = None
    rescale: str | None = None
    colormap: str | None = None


class RenderParams(BaseModel):
    """Dynamic rendering parameters supported by the XYZ tile endpoint."""

    bidx: list[int] | None = None
    expression: str | None = None
    rescale: str | None = None
    colormap: str | None = None
    hillshade: bool = False
    azimuth: float = 315.0
    altitude: float = 45.0
    z_factor: float = 1.0
    resampling: ResamplingMethod = "bilinear"
    nodata: float | None = None


class ClassificationStep(BaseModel):
    """One rule the classifier evaluated: the question, its answer and the fact behind it."""

    id: str
    question: str
    passed: bool
    evidence: str


class DatumShift(BaseModel):
    """Datum shift applied when reprojecting to WGS 84 (Helmert / TOWGS84 parameters)."""

    source: DatumShiftSource
    towgs84: list[float] | None = Field(default=None, min_length=7, max_length=7)
    label: str
    shift_meters: float | None = None
    warning: str | None = None


class DatumShiftUpdate(BaseModel):
    """Manual TOWGS84 parameters for a custom CRS; null restores the automatic choice."""

    # Required but nullable, as in contracts/openapi.json: `{}` must not silently reset.
    towgs84: list[float] | None = Field(..., min_length=7, max_length=7)


class LayerSummary(BaseModel):
    """Compact layer representation returned by catalog listings."""

    id: str
    name: str
    relative_path: str
    source: LayerSource
    status: LayerStatus
    status_message: str | None = None
    progress: int = Field(ge=0, le=100)
    complexity_tier: ComplexityTier
    raster_kind: RasterKind
    sub_kind: ContinuousSubKind | None = None
    bounds_wgs84: list[float] | None = Field(default=None, min_length=4, max_length=4)
    width: int
    height: int
    band_count: int
    dtype: str
    crs_name: str
    file_size_bytes: int
    processing_time_ms: float | None = None
    created_at: datetime
    tile_url_template: str
    preview_url: str


class LayerDetail(LayerSummary):
    """Full layer metadata, statistics, presets, and default render configuration."""

    min_zoom: int
    max_zoom: int
    gsd_meters: float | None = None
    crs_epsg: int | None = None
    crs_wkt: str | None = None
    cog_size_bytes: int | None = None
    data_bands: list[int]
    alpha_band: int | None = None
    nodata: float | str | None = None
    processing_flags: ProcessingFlags
    bands_stats: list[BandStats]
    categories: list[CategoryItem] | None = None
    spectral_presets: list[SpectralPreset] = Field(default_factory=list)
    default_render_params: RenderParams
    datum_shift: DatumShift | None = None
    classification_trace: list[ClassificationStep] = Field(default_factory=list)


class HealthResponse(BaseModel):
    """Health check payload."""

    status: str
    version: str
    gdal_version: str
    layers_ready: int


class ColormapPreset(BaseModel):
    """Named colormap definition with hex stops for UI legend rendering."""

    id: str
    name: str
    category: Literal["sequential", "diverging", "terrain"]
    stops: list[str]


class ExpressionPreset(BaseModel):
    """Spectral index formula template."""

    id: str
    name: str
    formula_template: str
    default_colormap: str
    default_rescale: str


class PresetsResponse(BaseModel):
    """Available colormaps and spectral index templates."""

    colormaps: list[ColormapPreset]
    expressions: list[ExpressionPreset]


class UploadResponse(BaseModel):
    """Response returned after streaming GeoTIFF upload acceptance."""

    layers: list[LayerSummary]


class RescanResponse(BaseModel):
    """Summary of an input directory rescan."""

    discovered: int
    already_indexed: int
    queued_for_cog: int


class PointQueryResponse(BaseModel):
    """Sampled pixel values at a geographic coordinate."""

    layer_id: str
    lon: float
    lat: float
    band_values: dict[str, float | None]
    expression_value: float | None = None
    category_label: str | None = None
