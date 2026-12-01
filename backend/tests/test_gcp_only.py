"""A raster georeferenced only by ground control points gets its own clear error."""

from __future__ import annotations

from pathlib import Path

import numpy as np
import pytest
import rasterio
from rasterio.control import GroundControlPoint
from rasterio.crs import CRS

from app.services.inspector import inspect_geotiff_header


def test_gcp_only_raster_is_rejected_with_a_gdalwarp_hint(tmp_path: Path) -> None:
    path = tmp_path / "gcp_only.tif"
    gcps = [
        GroundControlPoint(0, 0, 30.0, 60.0),
        GroundControlPoint(0, 63, 30.01, 60.0),
        GroundControlPoint(63, 0, 30.0, 59.99),
        GroundControlPoint(63, 63, 30.01, 59.99),
    ]
    with rasterio.open(
        path, "w", driver="GTiff", width=64, height=64, count=1, dtype="uint8"
    ) as dst:
        dst.write(np.full((1, 64, 64), 7, dtype="uint8"))
        dst.gcps = (gcps, CRS.from_epsg(4326))

    with pytest.raises(ValueError, match="GCP") as err:
        inspect_geotiff_header(
            path=path,
            layer_id="gcp",
            display_name=path.name,
            relative_path=path.name,
            source="uploaded",
            max_pixels=10_000_000,
        )
    assert "gdalwarp" in str(err.value)
