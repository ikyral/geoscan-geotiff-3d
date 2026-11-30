"""Tests for 5-class GeoTIFF classification, overview stats, custom CRS, and edge cases."""

from __future__ import annotations

from pathlib import Path

import numpy as np
import rasterio
from rasterio.crs import CRS
from rasterio.enums import ColorInterp
from rasterio.transform import from_origin

from app.services.inspector import inspect_geotiff_header

KRASOVSKY_MSK_WKT = (
    'PROJCS["msk_Natalkinskaya",'
    'GEOGCS["Krassovsky, 1942",'
    'DATUM["unnamed",SPHEROID["unnamed",6378245,298.3]],'
    'PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433]],'
    'PROJECTION["Transverse_Mercator"],'
    'PARAMETER["latitude_of_origin",0],'
    'PARAMETER["central_meridian",147.5],'
    'PARAMETER["scale_factor",1],'
    'PARAMETER["false_easting",250000],'
    'PARAMETER["false_northing",0],'
    'UNIT["metre",1]]'
)


def test_single_band_subkinds_index_and_generic(tmp_path: Path) -> None:
    """Classify float index [-0.8..0.9] -> rdylgn and generic float -> viridis."""
    index_path = tmp_path / "veg_index.tif"
    idx_data = np.linspace(-0.8, 0.9, 64 * 64, dtype=np.float32).reshape(64, 64)
    with rasterio.open(
        index_path,
        "w",
        driver="GTiff",
        width=64,
        height=64,
        count=1,
        dtype="float32",
        crs="EPSG:4326",
        transform=from_origin(30.25, 60.05, 0.0001, 0.0001),
    ) as dst:
        dst.write(idx_data, 1)

    idx_detail = inspect_geotiff_header(
        path=index_path,
        layer_id="idx-1",
        display_name="veg_index.tif",
        relative_path="veg_index.tif",
        source="uploaded",
        max_pixels=10_000_000,
    )
    assert idx_detail.raster_kind == "single_band_continuous"
    assert idx_detail.sub_kind == "index"
    assert idx_detail.default_render_params.colormap == "rdylgn"
    assert idx_detail.gsd_meters is not None and 3.0 < idx_detail.gsd_meters < 15.0
    assert len(idx_detail.bands_stats[0].histogram_counts) == 32
    assert len(idx_detail.bands_stats[0].histogram_bins) == 33

    generic_path = tmp_path / "moisture_map.tif"
    gen_data = np.linspace(10.0, 500.0, 64 * 64, dtype=np.float32).reshape(64, 64)
    with rasterio.open(
        generic_path,
        "w",
        driver="GTiff",
        width=64,
        height=64,
        count=1,
        dtype="float32",
        crs="EPSG:32636",
        transform=from_origin(500000.0, 6600000.0, 1.0, 1.0),
    ) as dst:
        dst.write(gen_data, 1)

    gen_detail = inspect_geotiff_header(
        path=generic_path,
        layer_id="gen-1",
        display_name="moisture_map.tif",
        relative_path="moisture_map.tif",
        source="uploaded",
        max_pixels=10_000_000,
    )
    assert gen_detail.raster_kind == "single_band_continuous"
    assert gen_detail.sub_kind == "generic"
    assert gen_detail.default_render_params.colormap == "viridis"
    assert gen_detail.gsd_meters == 1.0


def test_categorical_palette_and_discrete_uint8(tmp_path: Path) -> None:
    """Classify both palette-colormap TIFF and unpaletted discrete uint8 TIFF as categorical."""
    pal_path = tmp_path / "landcover_pal.tif"
    grid = np.tile(np.array([[1, 2], [3, 4]], dtype=np.uint8), (32, 32))
    with rasterio.open(
        pal_path,
        "w",
        driver="GTiff",
        width=64,
        height=64,
        count=1,
        dtype="uint8",
        crs="EPSG:4326",
        transform=from_origin(30.25, 60.05, 0.0001, 0.0001),
    ) as dst:
        dst.write(grid, 1)
        dst.write_colormap(
            1,
            {
                1: (45, 122, 71, 255),
                2: (212, 184, 74, 255),
                3: (43, 123, 186, 255),
                4: (168, 85, 110, 255),
            },
        )

    pal_detail = inspect_geotiff_header(
        path=pal_path,
        layer_id="cat-pal",
        display_name="landcover_pal.tif",
        relative_path="landcover_pal.tif",
        source="uploaded",
        max_pixels=10_000_000,
    )
    assert pal_detail.raster_kind == "categorical"
    assert pal_detail.complexity_tier == "complex"
    assert pal_detail.processing_flags.has_colormap is True
    assert pal_detail.default_render_params.resampling == "nearest"
    assert pal_detail.categories is not None
    assert [c.value for c in pal_detail.categories] == [1, 2, 3, 4]
    assert pal_detail.categories[0].color_hex == "#2D7A47"

    disc_path = tmp_path / "zones.tif"
    with rasterio.open(
        disc_path,
        "w",
        driver="GTiff",
        width=64,
        height=64,
        count=1,
        dtype="uint8",
        crs="EPSG:4326",
        transform=from_origin(30.25, 60.05, 0.0001, 0.0001),
    ) as dst:
        dst.write(grid, 1)

    disc_detail = inspect_geotiff_header(
        path=disc_path,
        layer_id="cat-disc",
        display_name="zones.tif",
        relative_path="zones.tif",
        source="uploaded",
        max_pixels=10_000_000,
    )
    assert disc_detail.raster_kind == "categorical"
    assert disc_detail.categories is not None
    assert len(disc_detail.categories) == 4
    assert disc_detail.default_render_params.resampling == "nearest"


def test_multispectral_cir_sequoia_and_shifted_alpha_micasense(tmp_path: Path) -> None:
    """Verify 16-bit CIR, 4-band Sequoia (undefined), and 6-band MicaSense presets."""
    # 1. 3-band uint16 CIR
    cir_path = tmp_path / "ortho_CIR.tif"
    cir_data = np.random.default_rng(1).integers(1000, 40000, size=(3, 64, 64), dtype=np.uint16)
    with rasterio.open(
        cir_path,
        "w",
        driver="GTiff",
        width=64,
        height=64,
        count=3,
        dtype="uint16",
        crs="EPSG:4326",
        transform=from_origin(30.25, 60.05, 0.0001, 0.0001),
    ) as dst:
        dst.write(cir_data)

    cir_detail = inspect_geotiff_header(
        path=cir_path,
        layer_id="ms-cir",
        display_name="ortho_CIR.tif",
        relative_path="ortho_CIR.tif",
        source="uploaded",
        max_pixels=10_000_000,
    )
    assert cir_detail.raster_kind == "multispectral"
    assert cir_detail.data_bands == [1, 2, 3]
    assert {p.id for p in cir_detail.spectral_presets} == {"cir", "ndvi"}

    # 2. 4-band uint16 Sequoia (ColorInterp.undefined -> NOT RGBA!)
    seq_path = tmp_path / "Sequoia_Sample_01.tif"
    seq_data = np.random.default_rng(2).integers(500, 30000, size=(4, 64, 64), dtype=np.uint16)
    with rasterio.open(
        seq_path,
        "w",
        driver="GTiff",
        width=64,
        height=64,
        count=4,
        dtype="uint16",
        crs="EPSG:32612",
        transform=from_origin(407647.0, 3660043.0, 0.5, 0.5),
        nodata=0,
    ) as dst:
        dst.write(seq_data)
        dst.colorinterp = [
            ColorInterp.gray,
            ColorInterp.undefined,
            ColorInterp.undefined,
            ColorInterp.undefined,
        ]

    seq_detail = inspect_geotiff_header(
        path=seq_path,
        layer_id="ms-seq",
        display_name="Sequoia_Sample_01.tif",
        relative_path="Sequoia_Sample_01.tif",
        source="preloaded",
        max_pixels=10_000_000,
    )
    assert seq_detail.raster_kind == "multispectral"
    assert seq_detail.data_bands == [1, 2, 3, 4]
    assert seq_detail.alpha_band is None
    assert {p.id for p in seq_detail.spectral_presets} == {"cir", "rededge", "ndvi", "ndre"}

    # 3. 6-band uint16 MicaSense with GDAL shifted-alpha on band 2 + binary mask on band 6
    ms_path = tmp_path / "Micasence_REDEDGE.tif"
    rng = np.random.default_rng(3)
    ms_data = rng.integers(1500, 35000, size=(6, 64, 64), dtype=np.uint16)
    ms_data[5] = 65535
    ms_data[5, :8, :8] = 0
    with rasterio.open(
        ms_path,
        "w",
        driver="GTiff",
        width=64,
        height=64,
        count=6,
        dtype="uint16",
        crs="EPSG:4326",
        transform=from_origin(-119.436, 36.560, 0.00001, 0.00001),
        alpha="yes",
    ) as dst:
        dst.write(ms_data)

    ms_detail = inspect_geotiff_header(
        path=ms_path,
        layer_id="ms-mica",
        display_name="Micasence_REDEDGE.tif",
        relative_path="Micasence_REDEDGE.tif",
        source="preloaded",
        max_pixels=10_000_000,
    )
    assert ms_detail.raster_kind == "multispectral"
    assert ms_detail.data_bands == [1, 2, 3, 4, 5]
    assert ms_detail.alpha_band == 6
    assert {p.id for p in ms_detail.spectral_presets} == {"true_color", "cir", "ndvi", "ndre"}
    assert ms_detail.default_render_params.bidx == [3, 2, 1]


def test_custom_crs_krasovsky_and_all_nodata_dem(tmp_path: Path) -> None:
    """Support custom WKT CRS without EPSG code and gracefully handle all-nodata rasters."""
    custom_path = tmp_path / "Magadan_DEM.tif"
    all_nodata = np.full((64, 64), -32767.0, dtype=np.float32)
    with rasterio.open(
        custom_path,
        "w",
        driver="GTiff",
        width=64,
        height=64,
        count=1,
        dtype="float32",
        crs=CRS.from_wkt(KRASOVSKY_MSK_WKT),
        transform=from_origin(265000.0, 6838000.0, 0.5, 0.5),
        nodata=-32767.0,
    ) as dst:
        dst.write(all_nodata, 1)

    detail = inspect_geotiff_header(
        path=custom_path,
        layer_id="custom-1",
        display_name="Magadan_DEM.tif",
        relative_path="Magadan_DEM.tif",
        source="preloaded",
        max_pixels=10_000_000,
    )
    assert detail.raster_kind == "dem_elevation"
    assert detail.crs_epsg is None
    assert detail.crs_name == "msk_Natalkinskaya"
    assert detail.crs_wkt is not None and "msk_Natalkinskaya" in detail.crs_wkt
    assert detail.processing_flags.is_custom_crs is True
    assert detail.bounds_wgs84 is not None
    assert 147.0 < detail.bounds_wgs84[0] < 149.0
    assert detail.gsd_meters == 0.5
    assert detail.bands_stats[0].valid_percent == 0.0
    assert detail.bands_stats[0].histogram_counts == []
