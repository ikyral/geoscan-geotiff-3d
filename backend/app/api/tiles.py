"""Dynamic XYZ tile endpoint backed by rio-tiler, numexpr, and Horn hillshade."""

from __future__ import annotations

import asyncio
from typing import Annotated

from fastapi import APIRouter, HTTPException, Path, Query, Request, Response, status
from rasterio.errors import RasterioIOError

from app.db import LayerRepository
from app.schemas import ResamplingMethod
from app.services.tiler import TileService

router = APIRouter(prefix="/tiles", tags=["tiles"])


@router.get(
    "/{layer_id}/{z}/{x}/{y}.png",
    operation_id="getLayerTile",
    responses={
        200: {
            "description": "256x256 PNG tile (transparent PNG when outside dataset bounds)",
            "content": {"image/png": {}},
        },
        404: {"description": "Layer not found"},
    },
)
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
    azimuth: Annotated[float, Query(allow_inf_nan=False)] = 315.0,
    altitude: Annotated[float, Query(ge=0.0, le=90.0, allow_inf_nan=False)] = 45.0,
    z_factor: Annotated[float, Query(gt=0.0, le=1000.0, allow_inf_nan=False)] = 1.0,
    resampling: Annotated[ResamplingMethod | None, Query()] = None,
    nodata: Annotated[float | None, Query(allow_inf_nan=False)] = None,
) -> Response:
    """Serve dynamic 256x256 PNG tiles for CesiumJS UrlTemplateImageryProvider."""
    repo: LayerRepository = request.app.state.repo
    tiler: TileService = request.app.state.tiler

    record = repo.get_record(layer_id)
    if record is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Layer not found.")

    cache_control = "public, max-age=300" if record.detail.status == "ready" else "no-store"

    try:
        cached_png = tiler.get_cached_tile(
            record=record,
            z=z,
            x=x,
            y=y,
            bidx=bidx,
            expression=expression,
            rescale=rescale,
            colormap=colormap,
            hillshade=hillshade,
            azimuth=azimuth,
            altitude=altitude,
            z_factor=z_factor,
            resampling=resampling,
            nodata=nodata,
        )
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc

    if cached_png is not None:
        return Response(
            content=cached_png,
            media_type="image/png",
            headers={"Cache-Control": cache_control},
        )

    try:
        png_bytes = await asyncio.to_thread(
            tiler.render_tile,
            record=record,
            z=z,
            x=x,
            y=y,
            bidx=bidx,
            expression=expression,
            rescale=rescale,
            colormap=colormap,
            hillshade=hillshade,
            azimuth=azimuth,
            altitude=altitude,
            z_factor=z_factor,
            resampling=resampling,
            nodata=nodata,
        )
    except LookupError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    except FileNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except RasterioIOError as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Raster file is temporarily unavailable.",
        ) from exc

    return Response(
        content=png_bytes,
        media_type="image/png",
        headers={"Cache-Control": cache_control},
    )


@router.get(
    "/{layer_id}/terrain/{z}/{x}/{y}.f32",
    operation_id="getLayerTerrainTile",
    responses={
        200: {
            "description": "65x65 little-endian float32 heights in metres, NaN where no data",
            "content": {"application/octet-stream": {}},
        },
        400: {"description": "Layer is not a DEM"},
        404: {"description": "Layer not found"},
    },
)
async def get_layer_terrain_tile(
    layer_id: str,
    z: Annotated[int, Path(ge=0, le=30)],
    x: Annotated[int, Path(ge=0)],
    y: Annotated[int, Path(ge=0)],
    request: Request,
) -> Response:
    """Serve heightmap tiles for a Cesium CustomHeightmapTerrainProvider (WebMercator grid)."""
    if x >= 1 << z or y >= 1 << z:
        # Not a tile of this zoom level: refuse instead of caching junk keys.
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Tile out of range.")
    repo: LayerRepository = request.app.state.repo
    tiler: TileService = request.app.state.tiler
    record = repo.get_record(layer_id)
    if record is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Layer not found.")
    try:
        payload = await asyncio.to_thread(tiler.render_heightmap, record, z, x, y)
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    except FileNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except RasterioIOError as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Raster file is temporarily unavailable.",
        ) from exc
    cache_control = "public, max-age=300" if record.detail.status == "ready" else "no-store"
    return Response(
        content=payload,
        media_type="application/octet-stream",
        headers={"Cache-Control": cache_control},
    )
