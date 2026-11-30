"""Layer catalog, streaming upload, rescan, point query, and preview endpoints."""

from __future__ import annotations

import asyncio
import threading
from pathlib import Path
from typing import Annotated

from fastapi import APIRouter, HTTPException, Query, Request, Response, status
from rasterio.errors import RasterioIOError

from app.config import Settings
from app.db import LayerRepository
from app.schemas import (
    DatumShiftUpdate,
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
    created_paths: list[Path] = []
    upserted_ids: list[str] = []
    commit_lock = threading.Lock()
    rollback_started = False

    def _commit_staged(staged_items: list[tuple[LayerDetail, Path, int]]) -> list[LayerSummary]:
        created: list[LayerSummary] = []
        for detail, target_path, mtime_ns in staged_items:
            with commit_lock:
                if rollback_started:
                    break
                repo.upsert(detail=detail, source_path=target_path, mtime_ns=mtime_ns)
                upserted_ids.append(detail.id)
                if not detail.processing_flags.is_zero_copy:
                    cog_pipeline.submit(
                        layer_id=detail.id,
                        source_path=target_path,
                        raster_kind=detail.raster_kind,
                        dtype=detail.dtype,
                        expected_mtime_ns=mtime_ns,
                    )
                created.append(LayerSummary.model_validate(detail.model_dump()))
        return created

    def _rollback_staged() -> None:
        nonlocal rollback_started
        with commit_lock:
            rollback_started = True
            for lid in upserted_ids:
                repo.delete(lid)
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
        await asyncio.to_thread(_rollback_staged)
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
        (settings.cogs_dir / f"{layer_id}.tmp.tif").unlink(missing_ok=True)

    await asyncio.to_thread(_delete_artifacts)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.put(
    "/{layer_id}/datum",
    response_model=LayerDetail,
    operation_id="updateLayerDatum",
    responses={
        400: {"description": "Parameters out of range or layer has a standard CRS"},
        404: {"description": "Layer not found"},
    },
)
async def update_layer_datum(
    layer_id: str, payload: DatumShiftUpdate, request: Request
) -> LayerDetail:
    """Set manual TOWGS84 parameters for a custom CRS (null restores the automatic choice)."""
    settings: Settings = request.app.state.settings
    repo: LayerRepository = request.app.state.repo
    tiler: TileService = request.app.state.tiler

    record = repo.get_record(layer_id)
    if record is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Layer not found.")
    if not record.detail.processing_flags.is_custom_crs:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Datum shift can be edited only for a custom CRS without an EPSG code.",
        )

    try:
        fresh = await asyncio.to_thread(
            inspect_geotiff_header,
            path=record.source_path,
            layer_id=record.detail.id,
            display_name=record.detail.name,
            relative_path=record.detail.relative_path,
            source=record.detail.source,
            max_pixels=settings.max_raster_pixels,
            towgs84_override=payload.towgs84,
        )
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    except (FileNotFoundError, RasterioIOError) as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Raster file is temporarily unavailable.",
        ) from exc

    # Only georeferencing changes. The row is re-read under the write lock, so a COG that
    # finished during the recompute above keeps its status, path and size.
    def _store() -> LayerDetail | None:
        updated = repo.update_georef(
            layer_id=layer_id,
            bounds_wgs84=fresh.bounds_wgs84,
            crs_wkt=fresh.crs_wkt,
            datum_shift=fresh.datum_shift,
            min_zoom=fresh.min_zoom,
            max_zoom=fresh.max_zoom,
        )
        tiler.invalidate_layer(layer_id)
        return updated

    stored = await asyncio.to_thread(_store)
    if stored is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Layer not found.")
    return stored


@router.get(
    "/{layer_id}/point",
    response_model=PointQueryResponse,
    operation_id="queryLayerPoint",
    responses={404: {"description": "Layer not found or coordinate outside bounds"}},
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
        return await asyncio.to_thread(tiler.query_point, record, lon, lat, expression)
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    except (LookupError, FileNotFoundError) as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except RasterioIOError as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Raster file is temporarily unavailable.",
        ) from exc


@router.get(
    "/{layer_id}/preview.png",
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

    cache_control = "public, max-age=300" if record.detail.status == "ready" else "no-store"
    cached_png = tiler.get_cached_preview(record, max_size)
    if cached_png is not None:
        return Response(
            content=cached_png,
            media_type="image/png",
            headers={"Cache-Control": cache_control},
        )

    try:
        png_bytes = await asyncio.to_thread(tiler.render_preview, record, max_size)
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
