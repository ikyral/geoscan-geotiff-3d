"""Single-pass streaming multipart parser for GeoTIFF uploads."""

from __future__ import annotations

import asyncio
import codecs
import contextlib
import re
import threading
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, BinaryIO

from fastapi import HTTPException, Request, status
from python_multipart import multipart
from python_multipart.exceptions import FormParserError

from app.services.inspector import is_tiff_magic

CHUNK_SIZE_BYTES = 1024 * 1024
ALLOWED_EXTENSIONS = {".tif", ".tiff"}
MAX_HEADER_NAME_BYTES = 4096
MAX_HEADER_VALUE_BYTES = 16384
MAX_PART_HEADER_BYTES = 65536
_CONTROL_CHARS_RE = re.compile(r"[\x00-\x1f\x7f/\\]+")
_CONTENT_LENGTH_HEADROOM_BYTES = 4 * 1024 * 1024


@dataclass(frozen=True)
class StreamedUploadFile:
    """Metadata for a single GeoTIFF streamed directly to uploads_dir."""

    layer_id: str
    display_name: str
    target_path: Path
    written_bytes: int


@dataclass
class _ActivePart:
    """Mutable streaming state for an active multipart 'files' entry."""

    layer_id: str
    display_name: str
    target_path: Path
    magic_buf: bytearray = field(default_factory=bytearray)
    magic_checked: bool = False
    write_buf: bytearray = field(default_factory=bytearray)
    file_bytes: int = 0
    finished: bool = False
    path_registered: bool = False
    fh: BinaryIO | None = None


def _user_safe_decode(src: bytes, codec: str) -> str:
    try:
        return src.decode(codec)
    except (UnicodeDecodeError, LookupError):
        return src.decode("latin-1")


def sanitize_display_name(raw_name: str | None) -> str:
    """Keep human-readable filenames (including Cyrillic/spaces) while stripping paths/control."""
    if not raw_name:
        return "uploaded.tif"
    normalized = raw_name.replace("\\", "/")
    base = Path(normalized).name
    cleaned = _CONTROL_CHARS_RE.sub("_", base).strip()
    if not cleaned:
        return "uploaded.tif"
    if len(cleaned) > 200:
        stem = Path(cleaned).stem[:190]
        suffix = Path(cleaned).suffix[:10]
        cleaned = f"{stem}{suffix}"
    return cleaned


def _resolve_upload_target(uploads_root: Path, layer_id: str) -> Path:
    """Generate a safe UUID-based destination path strictly inside uploads_root."""
    target = uploads_root / f"{layer_id}.tif"
    if target.parent != uploads_root:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid upload path.")
    return target


@dataclass
class _UploadIOState:
    """Thread-safe synchronization between chunk writes and cancellation cleanup."""

    lock: threading.Lock = field(default_factory=threading.Lock)
    aborted: bool = False


def _write_part_chunk(part: _ActivePart, payload: bytes, io_state: _UploadIOState) -> None:
    with io_state.lock:
        if io_state.aborted:
            return
        if part.fh is None:
            part.fh = part.target_path.open("wb")
        part.fh.write(payload)


def _close_part_file(part: _ActivePart, io_state: _UploadIOState) -> None:
    with io_state.lock:
        fh = part.fh
        part.fh = None
    if fh is not None:
        fh.close()


def _cleanup_parts(
    all_parts: list[_ActivePart],
    created_paths: list[Path],
    io_state: _UploadIOState,
) -> None:
    with io_state.lock:
        io_state.aborted = True
        for part in all_parts:
            if part.fh is not None:
                with contextlib.suppress(Exception):
                    part.fh.close()
                part.fh = None
        for path in created_paths:
            with contextlib.suppress(OSError):
                path.unlink(missing_ok=True)


async def _flush_dirty_parts(
    dirty_parts: list[_ActivePart],
    completed: list[StreamedUploadFile],
    created_paths: list[Path],
    chunk_size_bytes: int,
    io_state: _UploadIOState,
) -> None:
    for part in dirty_parts:
        if part.write_buf and (len(part.write_buf) >= chunk_size_bytes or part.finished):
            payload = bytes(part.write_buf)
            part.write_buf.clear()
            if not part.path_registered:
                created_paths.append(part.target_path)
                part.path_registered = True
            await asyncio.to_thread(_write_part_chunk, part, payload, io_state)
        if part.finished:
            if part.fh is not None:
                await asyncio.to_thread(_close_part_file, part, io_state)
            completed.append(
                StreamedUploadFile(
                    layer_id=part.layer_id,
                    display_name=part.display_name,
                    target_path=part.target_path,
                    written_bytes=part.file_bytes,
                )
            )
    dirty_parts.clear()


async def stream_multipart_geotiffs(
    request: Request,
    uploads_dir: Path,
    max_upload_bytes: int,
    *,
    max_files: int = 1000,
    max_fields: int = 1000,
    max_non_file_part_bytes: int = 1024 * 1024,
    chunk_size_bytes: int = CHUNK_SIZE_BYTES,
) -> list[StreamedUploadFile]:
    """Stream multipart/form-data GeoTIFF parts directly to disk without temp-file buffering."""
    content_type_header = request.headers.get("content-type")
    ctype, params = multipart.parse_options_header(content_type_header)
    if ctype != b"multipart/form-data":
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Expected multipart/form-data request.",
        )
    boundary = params.get(b"boundary")
    if not boundary:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Missing boundary in multipart/form-data request.",
        )

    charset_raw = params.get(b"charset", b"utf-8")
    charset_name = charset_raw.decode("latin-1") if isinstance(charset_raw, bytes) else charset_raw
    try:
        charset = codecs.lookup(charset_name).name
        b"".decode(charset)
    except LookupError:
        charset = "latin-1"

    content_length_raw = request.headers.get("content-length")
    if content_length_raw is not None:
        try:
            content_length = int(content_length_raw)
        except ValueError:
            content_length = -1
        if content_length > max_upload_bytes + _CONTENT_LENGTH_HEADROOM_BYTES:
            max_mb = max_upload_bytes // (1024 * 1024)
            raise HTTPException(
                status_code=status.HTTP_413_CONTENT_TOO_LARGE,
                detail=f"Upload exceeds MAX_UPLOAD_SIZE_MB ({max_mb} MB).",
            )

    uploads_root = await asyncio.to_thread(uploads_dir.resolve)

    all_parts: list[_ActivePart] = []
    created_paths: list[Path] = []
    dirty_parts: list[_ActivePart] = []
    completed: list[StreamedUploadFile] = []
    io_state = _UploadIOState()

    file_count = 0
    field_count = 0
    total_file_bytes = 0
    total_non_file_bytes = 0
    total_stream_bytes = 0
    epilogue_bytes = 0
    multipart_finished = False

    header_name = bytearray()
    header_value = bytearray()
    part_header_bytes = 0
    content_disposition = b""
    current_file_part: _ActivePart | None = None
    is_non_file_field = False
    non_file_bytes = 0

    def _mark_dirty(part: _ActivePart) -> None:
        if not dirty_parts or dirty_parts[-1] is not part:
            dirty_parts.append(part)

    def on_part_begin() -> None:
        nonlocal header_name, header_value, part_header_bytes, content_disposition
        nonlocal current_file_part, is_non_file_field, non_file_bytes
        header_name = bytearray()
        header_value = bytearray()
        part_header_bytes = 0
        content_disposition = b""
        current_file_part = None
        is_non_file_field = False
        non_file_bytes = 0

    def on_header_field(data: bytes, start: int, end: int) -> None:
        nonlocal part_header_bytes
        chunk_len = end - start
        if (
            len(header_name) + chunk_len > MAX_HEADER_NAME_BYTES
            or part_header_bytes + chunk_len > MAX_PART_HEADER_BYTES
        ):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Multipart header exceeds maximum allowed size.",
            )
        part_header_bytes += chunk_len
        header_name.extend(data[start:end])

    def on_header_value(data: bytes, start: int, end: int) -> None:
        nonlocal part_header_bytes
        chunk_len = end - start
        if (
            len(header_value) + chunk_len > MAX_HEADER_VALUE_BYTES
            or part_header_bytes + chunk_len > MAX_PART_HEADER_BYTES
        ):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Multipart header exceeds maximum allowed size.",
            )
        part_header_bytes += chunk_len
        header_value.extend(data[start:end])

    def on_header_end() -> None:
        nonlocal content_disposition
        if bytes(header_name).lower() == b"content-disposition":
            content_disposition = bytes(header_value)
        header_name.clear()
        header_value.clear()

    def on_headers_finished() -> None:
        nonlocal file_count, field_count, current_file_part, is_non_file_field
        _, options = multipart.parse_options_header(content_disposition)
        raw_field_name = options.get(b"name")
        if raw_field_name is None:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail='The Content-Disposition header field "name" must be provided.',
            )
        field_name = _user_safe_decode(raw_field_name, charset)
        if b"filename" in options:
            file_count += 1
            if file_count > max_files:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail=f"Too many files. Maximum number of files is {max_files}.",
                )
            if field_name == "files":
                raw_filename = _user_safe_decode(options[b"filename"], charset)
                display_name = sanitize_display_name(raw_filename)
                if Path(display_name).suffix.lower() not in ALLOWED_EXTENSIONS:
                    raise HTTPException(
                        status_code=status.HTTP_400_BAD_REQUEST,
                        detail=(
                            f"Unsupported file extension for '{display_name}'. "
                            "Expected .tif or .tiff."
                        ),
                    )
                layer_id = uuid.uuid4().hex[:12]
                target_path = _resolve_upload_target(uploads_root, layer_id)
                part = _ActivePart(
                    layer_id=layer_id,
                    display_name=display_name,
                    target_path=target_path,
                )
                all_parts.append(part)
                current_file_part = part
            else:
                current_file_part = None
        else:
            field_count += 1
            if field_count > max_fields:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail=f"Too many fields. Maximum number of fields is {max_fields}.",
                )
            is_non_file_field = True

    def on_part_data(data: bytes, start: int, end: int) -> None:
        nonlocal total_file_bytes, total_non_file_bytes, non_file_bytes
        piece = data[start:end]
        if not piece:
            return
        if is_non_file_field:
            non_file_bytes += len(piece)
            total_non_file_bytes += len(piece)
            if (
                non_file_bytes > max_non_file_part_bytes
                or total_non_file_bytes > max_non_file_part_bytes
            ):
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Multipart form field exceeds maximum allowed size.",
                )
            return
        part = current_file_part
        if part is None:
            total_file_bytes += len(piece)
            if total_file_bytes > max_upload_bytes:
                max_mb = max_upload_bytes // (1024 * 1024)
                raise HTTPException(
                    status_code=status.HTTP_413_CONTENT_TOO_LARGE,
                    detail=f"Upload exceeds MAX_UPLOAD_SIZE_MB ({max_mb} MB).",
                )
            return

        total_file_bytes += len(piece)
        part.file_bytes += len(piece)
        if total_file_bytes > max_upload_bytes:
            max_mb = max_upload_bytes // (1024 * 1024)
            raise HTTPException(
                status_code=status.HTTP_413_CONTENT_TOO_LARGE,
                detail=f"Upload exceeds MAX_UPLOAD_SIZE_MB ({max_mb} MB).",
            )

        if not part.magic_checked:
            need = 4 - len(part.magic_buf)
            part.magic_buf.extend(piece[:need])
            rest = piece[need:]
            if len(part.magic_buf) == 4:
                if not is_tiff_magic(bytes(part.magic_buf)):
                    raise HTTPException(
                        status_code=status.HTTP_400_BAD_REQUEST,
                        detail="Uploaded file is not a valid TIFF/BigTIFF.",
                    )
                part.magic_checked = True
                part.write_buf.extend(part.magic_buf)
                part.magic_buf.clear()
                if rest:
                    part.write_buf.extend(rest)
        else:
            part.write_buf.extend(piece)

        _mark_dirty(part)

    def on_part_end() -> None:
        part = current_file_part
        if part is None:
            return
        if part.file_bytes == 0:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Uploaded file is empty.",
            )
        if not part.magic_checked:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Uploaded file is not a valid TIFF/BigTIFF.",
            )
        part.finished = True
        _mark_dirty(part)

    def on_end() -> None:
        nonlocal multipart_finished
        multipart_finished = True

    callbacks: dict[str, Any] = {
        "on_part_begin": on_part_begin,
        "on_part_data": on_part_data,
        "on_part_end": on_part_end,
        "on_header_field": on_header_field,
        "on_header_value": on_header_value,
        "on_header_end": on_header_end,
        "on_headers_finished": on_headers_finished,
        "on_end": on_end,
    }

    try:
        try:
            parser = multipart.MultipartParser(boundary, callbacks)  # type: ignore[arg-type]
            async for chunk in request.stream():
                if not chunk:
                    continue
                total_stream_bytes += len(chunk)
                if total_stream_bytes > max_upload_bytes + _CONTENT_LENGTH_HEADROOM_BYTES:
                    max_mb = max_upload_bytes // (1024 * 1024)
                    raise HTTPException(
                        status_code=status.HTTP_413_CONTENT_TOO_LARGE,
                        detail=f"Upload exceeds MAX_UPLOAD_SIZE_MB ({max_mb} MB).",
                    )
                if multipart_finished:
                    epilogue_bytes += len(chunk)
                    if epilogue_bytes > 65536:
                        max_mb = max_upload_bytes // (1024 * 1024)
                        raise HTTPException(
                            status_code=status.HTTP_413_CONTENT_TOO_LARGE,
                            detail=f"Upload exceeds MAX_UPLOAD_SIZE_MB ({max_mb} MB).",
                        )
                    continue
                parser.write(chunk)
                await _flush_dirty_parts(
                    dirty_parts, completed, created_paths, chunk_size_bytes, io_state
                )
            parser.finalize()
            await _flush_dirty_parts(
                dirty_parts, completed, created_paths, chunk_size_bytes, io_state
            )
        except FormParserError as exc:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Invalid multipart upload.",
            ) from exc

        if not multipart_finished:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Incomplete multipart upload.",
            )
        if not completed:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="At least one GeoTIFF file must be provided.",
            )
        return completed
    except BaseException:
        await asyncio.to_thread(_cleanup_parts, all_parts, created_paths, io_state)
        raise
