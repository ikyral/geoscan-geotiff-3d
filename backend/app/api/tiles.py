"""Dynamic XYZ tile endpoint backed by rio-tiler, numexpr, and Horn hillshade."""

from __future__ import annotations

import asyncio
from typing import Annotated

from fastapi import APIRouter, HTTPException, Query, Request, Response, status
from rasterio.errors import RasterioError, RasterioIOError

from app.db import LayerRepository
from app.schemas import ResamplingMethod
from app.services.tiler import (
    DEFAULT_TERRAIN_SIZE,
    MAX_TERRAIN_SIZE,
    MIN_TERRAIN_SIZE,
    TileService,
)

router = APIRouter(prefix="/tiles", tags=["tiles"])


@router.get(
    "/{layer_id}/{z}/{x}/{y}.png",
    response_class=Response,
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
    except RasterioError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Unable to process raster for the requested tile.",
        ) from exc

    return Response(
        content=png_bytes,
        media_type="image/png",
        headers={"Cache-Control": cache_control},
    )


@router.get(
    "/{layer_id}/terrain/{z}/{x}/{y}.f32",
    response_class=Response,
    operation_id="getLayerTerrainTile",
    summary="Render dynamic float32 heightmap tile in GeographicTilingScheme (WorldCRS84Quad)",
    responses={
        200: {
            "description": (
                "Row-major little-endian float32 heightmap grid (size x size meters) "
                "in GeographicTilingScheme (WorldCRS84Quad)"
            ),
            "content": {"application/octet-stream": {}},
            "headers": {
                "X-Terrain-Size": {
                    "description": "Grid side length in samples (17..129)",
                    "schema": {"type": "integer"},
                },
                "X-Terrain-Has-Data": {
                    "description": "'1' if at least one sample has valid elevation data, else '0'",
                    "schema": {"type": "string", "enum": ["0", "1"]},
                },
                "Cache-Control": {
                    "description": "Cache policy header",
                    "schema": {"type": "string"},
                },
            },
        },
        400: {"description": "Invalid tile coordinates or layer does not support 3D terrain"},
        404: {"description": "Layer not found"},
        422: {"description": "Validation error"},
        503: {"description": "Raster file is temporarily unavailable"},
    },
)
async def get_layer_terrain_tile(
    layer_id: str,
    z: int,
    x: int,
    y: int,
    request: Request,
    size: Annotated[int, Query(ge=MIN_TERRAIN_SIZE, le=MAX_TERRAIN_SIZE)] = DEFAULT_TERRAIN_SIZE,
    resampling: Annotated[ResamplingMethod, Query()] = "bilinear",
    nodata: Annotated[float | None, Query(allow_inf_nan=False)] = None,
    fill: Annotated[float, Query(allow_inf_nan=False)] = 0.0,
) -> Response:
    """Serve dynamic float32 heightmap grids in GeographicTilingScheme (WorldCRS84Quad)."""
    repo: LayerRepository = request.app.state.repo
    tiler: TileService = request.app.state.tiler

    record = repo.get_record(layer_id)
    if record is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Layer not found.")

    cache_control = "public, max-age=300" if record.detail.status == "ready" else "no-store"

    try:
        cached = tiler.get_cached_terrain_tile(
            record=record,
            z=z,
            x=x,
            y=y,
            size=size,
            resampling=resampling,
            nodata=nodata,
            fill=fill,
        )
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc

    if cached is not None:
        payload, has_data = cached
        return Response(
            content=payload,
            media_type="application/octet-stream",
            headers={
                "Cache-Control": cache_control,
                "X-Terrain-Size": str(size),
                "X-Terrain-Has-Data": "1" if has_data else "0",
            },
        )

    try:
        payload, has_data = await asyncio.to_thread(
            tiler.render_terrain_tile,
            record=record,
            z=z,
            x=x,
            y=y,
            size=size,
            resampling=resampling,
            nodata=nodata,
            fill=fill,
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
    except RasterioError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Unable to process raster for the requested terrain tile.",
        ) from exc

    return Response(
        content=payload,
        media_type="application/octet-stream",
        headers={
            "Cache-Control": cache_control,
            "X-Terrain-Size": str(size),
            "X-Terrain-Has-Data": "1" if has_data else "0",
        },
    )
