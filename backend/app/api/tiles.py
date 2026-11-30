"""Dynamic XYZ tile endpoint (skeleton stub ready for rio-tiler + hillshade)."""

from __future__ import annotations

import io
from functools import lru_cache
from typing import Annotated

from fastapi import APIRouter, HTTPException, Query, Request, Response, status
from PIL import Image

from app.db import LayerRepository
from app.schemas import ResamplingMethod

router = APIRouter(prefix="/tiles", tags=["tiles"])


@lru_cache(maxsize=1)
def _transparent_tile_png() -> bytes:
    """Generate and cache a 256x256 fully transparent PNG tile."""
    buf = io.BytesIO()
    Image.new("RGBA", (256, 256), (0, 0, 0, 0)).save(buf, format="PNG")
    return buf.getvalue()


@router.get("/{layer_id}/{z}/{x}/{y}.png")
async def get_layer_tile(
    layer_id: str,
    z: int,
    x: int,
    y: int,
    request: Request,
    bidx: Annotated[str | None, Query()] = None,
    expression: Annotated[str | None, Query()] = None,
    rescale: Annotated[str | None, Query()] = None,
    colormap: Annotated[str | None, Query()] = None,
    hillshade: Annotated[bool | None, Query()] = None,
    azimuth: Annotated[float, Query()] = 315.0,
    altitude: Annotated[float, Query()] = 45.0,
    z_factor: Annotated[float, Query()] = 1.0,
    resampling: Annotated[ResamplingMethod | None, Query()] = None,
    nodata: Annotated[float | None, Query()] = None,
) -> Response:
    """Serve dynamic 256x256 PNG tiles for CesiumJS UrlTemplateImageryProvider."""
    _ = (z, x, y, bidx, expression, rescale, colormap, hillshade, azimuth, altitude, z_factor)
    _ = (resampling, nodata)
    repo: LayerRepository = request.app.state.repo
    if repo.get_record(layer_id) is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Layer not found.")

    return Response(
        content=_transparent_tile_png(),
        media_type="image/png",
        headers={"Cache-Control": "public, max-age=60"},
    )
