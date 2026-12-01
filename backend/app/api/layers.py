"""Layer catalog, streaming upload, rescan, point query, and preview endpoints."""

from __future__ import annotations

import asyncio
import contextlib
import functools
import threading
from pathlib import Path
from typing import Annotated

from fastapi import APIRouter, HTTPException, Query, Request, Response, status
from rasterio.errors import RasterioError, RasterioIOError

from app.api.tiles import CACHE_CONTROL_READY, compute_layer_etag, matches_if_none_match
from app.config import Settings
from app.db import LayerRepository
from app.schemas import (
    LayerDetail,
    LayerSummary,
    PointQueryResponse,
    RescanResponse,
    UploadResponse,
)
from app.services.cog_pipeline import CogPipeline
from app.services.inspector import inspect_geotiff_header
from app.services.scanner import scan_input_directory
from app.services.tiler import TileService
from app.services.upload_stream import (
    ALLOWED_EXTENSIONS,
    CHUNK_SIZE_BYTES,
    stream_multipart_geotiffs,
)

router = APIRouter(prefix="/api/layers", tags=["layers"])

__all__ = ["ALLOWED_EXTENSIONS", "CHUNK_SIZE_BYTES", "router"]


@router.get("", response_model=list[LayerSummary], operation_id="listLayers")
async def list_layers(request: Request) -> list[LayerSummary]:
    """List all catalogued layers."""
    repo: LayerRepository = request.app.state.repo
    return repo.list_summaries()


@router.get(
    "/{layer_id}",
    response_model=LayerDetail,
    operation_id="getLayerDetail",
    responses={404: {"description": "Layer not found"}},
)
async def get_layer_detail(layer_id: str, request: Request) -> LayerDetail:
    """Return full metadata, statistics, and render defaults for a layer."""
    repo: LayerRepository = request.app.state.repo
    record = repo.get_record(layer_id)
    if record is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Layer not found.")
    return record.detail


@router.post(
    "/upload",
    response_model=UploadResponse,
    status_code=status.HTTP_202_ACCEPTED,
    operation_id="uploadLayers",
    responses={
        400: {"description": "Invalid file extension, magic bytes, or unreadable raster"},
        413: {"description": "Upload exceeds MAX_UPLOAD_SIZE_MB"},
    },
    openapi_extra={
        "requestBody": {
            "required": True,
            "content": {
                "multipart/form-data": {
                    "schema": {
                        "type": "object",
                        "required": ["files"],
                        "properties": {
                            "files": {
                                "type": "array",
                                "items": {"type": "string", "format": "binary"},
                            }
                        },
                    }
                }
            },
        }
    },
)
async def upload_layers(request: Request) -> UploadResponse:
    """Stream-upload one or more GeoTIFF files and queue COG conversion if needed."""
    settings: Settings = request.app.state.settings
    repo: LayerRepository = request.app.state.repo
    cog_pipeline: CogPipeline = request.app.state.cog_pipeline
    tiler: TileService = request.app.state.tiler
    created_paths: list[Path] = []
    upserted_ids: list[str] = []
    commit_lock = threading.Lock()
    rollback_started = False

    def _commit_staged(staged_items: list[tuple[LayerDetail, Path, int]]) -> list[LayerSummary]:
        created: list[LayerSummary] = []
        pending_cog: list[tuple[LayerDetail, Path, int]] = []
        with commit_lock:
            if rollback_started:
                return created
            for detail, target_path, mtime_ns in staged_items:
                if rollback_started:
                    break
                repo.upsert(detail=detail, source_path=target_path, mtime_ns=mtime_ns)
                upserted_ids.append(detail.id)
                if not detail.processing_flags.is_zero_copy:
                    pending_cog.append((detail, target_path, mtime_ns))
                created.append(LayerSummary.model_validate(detail.model_dump()))
            if not rollback_started:
                for detail, target_path, mtime_ns in pending_cog:
                    cog_pipeline.submit(
                        layer_id=detail.id,
                        source_path=target_path,
                        raster_kind=detail.raster_kind,
                        dtype=detail.dtype,
                        expected_mtime_ns=mtime_ns,
                    )
        return created

    def _rollback_staged() -> None:
        nonlocal rollback_started
        with commit_lock:
            rollback_started = True
            for lid in upserted_ids:
                repo.delete(lid)
                tiler.invalidate_layer(lid)
                (settings.cogs_dir / f"{lid}.tif").unlink(missing_ok=True)
            for path in created_paths:
                path.unlink(missing_ok=True)

    try:
        streamed_files = await stream_multipart_geotiffs(
            request=request,
            uploads_dir=settings.uploads_dir,
            max_upload_bytes=settings.max_upload_bytes,
        )
        created_paths = [item.target_path for item in streamed_files]

        staged: list[tuple[LayerDetail, Path, int]] = []
        for item in streamed_files:
            try:
                detail = await asyncio.to_thread(
                    inspect_geotiff_header,
                    path=item.target_path,
                    layer_id=item.layer_id,
                    display_name=item.display_name,
                    relative_path=f"uploads/{item.target_path.name}",
                    source="uploaded",
                    max_pixels=settings.max_raster_pixels,
                )
            except ValueError as exc:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail=str(exc),
                ) from exc
            except Exception as exc:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Corrupted or unsupported GeoTIFF file.",
                ) from exc

            stat = await asyncio.to_thread(item.target_path.stat)
            staged.append((detail, item.target_path, stat.st_mtime_ns))

        created = await asyncio.to_thread(_commit_staged, staged)
        return UploadResponse(layers=created)
    except BaseException:
        rollback_task = asyncio.create_task(asyncio.to_thread(_rollback_staged))
        while not rollback_task.done():
            with contextlib.suppress(asyncio.CancelledError):
                await asyncio.shield(rollback_task)
        raise


@router.post("/rescan", response_model=RescanResponse, operation_id="rescanInputDirectory")
async def rescan_input_directory(request: Request) -> RescanResponse:
    """Trigger a recursive rescan of INPUT_DIR for preloaded GeoTIFF files."""
    settings: Settings = request.app.state.settings
    repo: LayerRepository = request.app.state.repo
    cog_pipeline: CogPipeline = request.app.state.cog_pipeline
    tiler: TileService = request.app.state.tiler
    return await asyncio.to_thread(scan_input_directory, settings, repo, cog_pipeline, tiler)


@router.delete(
    "/{layer_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    operation_id="deleteLayer",
    responses={
        403: {"description": "Preloaded layers cannot be deleted"},
        404: {"description": "Layer not found"},
    },
)
async def delete_layer(layer_id: str, request: Request) -> Response:
    """Delete an uploaded layer; preloaded layers are protected."""
    settings: Settings = request.app.state.settings
    repo: LayerRepository = request.app.state.repo
    tiler: TileService = request.app.state.tiler
    record = await asyncio.to_thread(repo.get_record, layer_id)
    if record is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Layer not found.")
    if record.detail.source == "preloaded":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Preloaded layers cannot be deleted.",
        )

    def _delete_artifacts() -> None:
        repo.delete(layer_id)
        tiler.invalidate_layer(layer_id)
        record.source_path.unlink(missing_ok=True)
        if record.cog_path is not None:
            record.cog_path.unlink(missing_ok=True)
        (settings.cogs_dir / f"{layer_id}.tif").unlink(missing_ok=True)

    await asyncio.to_thread(_delete_artifacts)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get(
    "/{layer_id}/point",
    response_model=PointQueryResponse,
    operation_id="queryLayerPoint",
    responses={
        400: {"description": "Invalid expression or unreadable raster"},
        404: {"description": "Layer not found or coordinate outside bounds"},
    },
)
async def query_layer_point(
    layer_id: str,
    request: Request,
    lon: Annotated[float, Query(ge=-180.0, le=180.0, allow_inf_nan=False)],
    lat: Annotated[float, Query(ge=-90.0, le=90.0, allow_inf_nan=False)],
    expression: Annotated[str | None, Query()] = None,
) -> PointQueryResponse:
    """Return sampled pixel values, expression value, or category label at WGS84 (lon, lat)."""
    repo: LayerRepository = request.app.state.repo
    tiler: TileService = request.app.state.tiler

    record = repo.get_record(layer_id)
    if record is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Layer not found.")

    try:
        loop = asyncio.get_running_loop()
        return await loop.run_in_executor(
            tiler.executor,
            functools.partial(tiler.query_point, record, lon, lat, expression),
        )
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    except (LookupError, FileNotFoundError) as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except RasterioIOError as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Raster file is temporarily unavailable.",
        ) from exc
    except RasterioError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Unable to sample raster at the requested coordinate.",
        ) from exc


@router.get(
    "/{layer_id}/preview.png",
    response_class=Response,
    operation_id="getLayerPreview",
    responses={
        200: {"description": "PNG preview image", "content": {"image/png": {}}},
        404: {"description": "Layer not found"},
    },
)
async def get_layer_preview(
    layer_id: str,
    request: Request,
    max_size: Annotated[int, Query(ge=32, le=1024)] = 256,
) -> Response:
    """Return a PNG thumbnail preview of the layer."""
    repo: LayerRepository = request.app.state.repo
    tiler: TileService = request.app.state.tiler

    record = repo.get_record(layer_id)
    if record is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Layer not found.")

    is_ready = record.detail.status == "ready"
    cache_control = CACHE_CONTROL_READY if is_ready else "no-store"
    headers: dict[str, str] = {"Cache-Control": cache_control}
    if is_ready:
        etag = compute_layer_etag(record, ("preview", max_size))
        headers["ETag"] = etag
        if matches_if_none_match(request.headers.get("if-none-match"), etag):
            return Response(status_code=status.HTTP_304_NOT_MODIFIED, headers=headers)

    cached_png = tiler.get_cached_preview(record, max_size)
    if cached_png is not None:
        return Response(
            content=cached_png,
            media_type="image/png",
            headers=headers,
        )

    try:
        loop = asyncio.get_running_loop()
        png_bytes = await loop.run_in_executor(
            tiler.executor,
            functools.partial(tiler.render_preview, record, max_size),
        )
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
            detail="Unable to render raster preview.",
        ) from exc

    return Response(
        content=png_bytes,
        media_type="image/png",
        headers=headers,
    )
