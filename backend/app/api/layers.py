"""Layer catalog, streaming upload, point query, and preview endpoints."""

from __future__ import annotations

import io
import re
import uuid
from pathlib import Path
from typing import Annotated

from fastapi import APIRouter, File, HTTPException, Query, Request, Response, UploadFile, status
from PIL import Image

from app.config import Settings, get_settings
from app.db import LayerRepository
from app.schemas import (
    LayerDetail,
    LayerSummary,
    PointQueryResponse,
    RescanResponse,
    UploadResponse,
)
from app.services.inspector import inspect_geotiff_header, is_tiff_magic

router = APIRouter(prefix="/api/layers", tags=["layers"])

CHUNK_SIZE_BYTES = 1024 * 1024
ALLOWED_EXTENSIONS = {".tif", ".tiff"}
_CONTROL_CHARS_RE = re.compile(r"[\x00-\x1f\x7f/\\]+")


def _sanitize_display_name(raw_name: str | None) -> str:
    """Keep human-readable filenames (including Cyrillic/spaces) while stripping paths/control."""
    if not raw_name:
        return "uploaded.tif"
    base = Path(raw_name).name
    cleaned = _CONTROL_CHARS_RE.sub("_", base).strip()
    return cleaned or "uploaded.tif"


def _resolve_upload_target(settings: Settings, layer_id: str) -> Path:
    """Generate a safe UUID-based destination path strictly inside uploads_dir."""
    uploads_root = settings.uploads_dir.resolve()
    target = (uploads_root / f"{layer_id}.tif").resolve()
    if not target.is_relative_to(uploads_root):
        raise HTTPException(status_code=400, detail="Invalid upload path.")
    return target


async def _stream_upload_to_disk(
    upload: UploadFile,
    target_path: Path,
    max_bytes: int,
) -> None:
    """Stream multipart UploadFile in 1 MiB chunks with early magic-byte and size checks."""
    total_bytes = 0
    first_chunk = True
    try:
        with target_path.open("wb") as out:
            while chunk := await upload.read(CHUNK_SIZE_BYTES):
                if first_chunk:
                    first_chunk = False
                    if not is_tiff_magic(chunk[:4]):
                        raise HTTPException(
                            status_code=status.HTTP_400_BAD_REQUEST,
                            detail="Uploaded file is not a valid TIFF/BigTIFF.",
                        )
                total_bytes += len(chunk)
                if total_bytes > max_bytes:
                    max_mb = max_bytes // (1024 * 1024)
                    raise HTTPException(
                        status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                        detail=f"File exceeds MAX_UPLOAD_SIZE_MB ({max_mb} MB).",
                    )
                out.write(chunk)
        if first_chunk:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Uploaded file is empty.",
            )
    except Exception:
        target_path.unlink(missing_ok=True)
        raise
    finally:
        await upload.close()


@router.get("", response_model=list[LayerSummary])
async def list_layers(request: Request) -> list[LayerSummary]:
    """List all catalogued layers."""
    repo: LayerRepository = request.app.state.repo
    return repo.list_summaries()


@router.get("/{layer_id}", response_model=LayerDetail)
async def get_layer_detail(layer_id: str, request: Request) -> LayerDetail:
    """Return full metadata, statistics, and render defaults for a layer."""
    repo: LayerRepository = request.app.state.repo
    record = repo.get_record(layer_id)
    if record is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Layer not found.")
    return record.detail


@router.post("/upload", response_model=UploadResponse, status_code=status.HTTP_202_ACCEPTED)
async def upload_layers(
    request: Request,
    files: Annotated[list[UploadFile], File()],
) -> UploadResponse:
    """Stream-upload one or more GeoTIFF files and register them in the catalog."""
    settings = get_settings()
    repo: LayerRepository = request.app.state.repo
    created: list[LayerSummary] = []

    for upload in files:
        display_name = _sanitize_display_name(upload.filename)
        if Path(display_name).suffix.lower() not in ALLOWED_EXTENSIONS:
            await upload.close()
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"Unsupported file extension for '{display_name}'. Expected .tif or .tiff.",
            )

        layer_id = uuid.uuid4().hex[:12]
        target_path = _resolve_upload_target(settings, layer_id)
        await _stream_upload_to_disk(upload, target_path, settings.max_upload_bytes)

        try:
            detail = inspect_geotiff_header(
                path=target_path,
                layer_id=layer_id,
                display_name=display_name,
                relative_path=f"uploads/{target_path.name}",
                source="uploaded",
                max_pixels=settings.max_raster_pixels,
            )
        except ValueError as exc:
            target_path.unlink(missing_ok=True)
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=str(exc),
            ) from exc

        stat = target_path.stat()
        repo.upsert(detail=detail, source_path=target_path, mtime_ns=stat.st_mtime_ns)
        created.append(LayerSummary.model_validate(detail.model_dump()))

    return UploadResponse(layers=created)


@router.post("/rescan", response_model=RescanResponse)
async def rescan_input_directory() -> RescanResponse:
    """Trigger a rescan of INPUT_DIR (stub for Developer A to wire scanner service)."""
    return RescanResponse(discovered=0, already_indexed=0, queued_for_cog=0)


@router.delete("/{layer_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_layer(layer_id: str, request: Request) -> Response:
    """Delete an uploaded layer; preloaded layers are protected."""
    repo: LayerRepository = request.app.state.repo
    record = repo.get_record(layer_id)
    if record is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Layer not found.")
    if record.detail.source == "preloaded":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Preloaded layers cannot be deleted.",
        )

    record.source_path.unlink(missing_ok=True)
    if record.cog_path is not None:
        record.cog_path.unlink(missing_ok=True)
    repo.delete(layer_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get("/{layer_id}/point", response_model=PointQueryResponse)
async def query_layer_point(
    layer_id: str,
    request: Request,
    lon: Annotated[float, Query()],
    lat: Annotated[float, Query()],
    expression: Annotated[str | None, Query()] = None,
) -> PointQueryResponse:
    """Return sampled pixel values at WGS84 (lon, lat); stub for Developer A."""
    _ = expression
    repo: LayerRepository = request.app.state.repo
    record = repo.get_record(layer_id)
    if record is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Layer not found.")
    return PointQueryResponse(
        layer_id=layer_id,
        lon=lon,
        lat=lat,
        band_values={f"b{idx}": None for idx in record.detail.data_bands},
        expression_value=None,
        category_label=None,
    )


@router.get("/{layer_id}/preview.png")
async def get_layer_preview(
    layer_id: str,
    request: Request,
    max_size: Annotated[int, Query(ge=32, le=1024)] = 256,
) -> Response:
    """Return a PNG thumbnail preview of the layer (stub for Developer A)."""
    repo: LayerRepository = request.app.state.repo
    if repo.get_record(layer_id) is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Layer not found.")
    buf = io.BytesIO()
    Image.new("RGBA", (max_size, max_size), (18, 29, 44, 255)).save(buf, format="PNG")
    return Response(content=buf.getvalue(), media_type="image/png")
