"""Tests for single-pass streaming GeoTIFF uploads and non-blocking repository cache reads."""

from __future__ import annotations

import json
import tempfile
import threading
import time
from collections.abc import AsyncIterator
from contextlib import AbstractContextManager
from pathlib import Path

import morecantile
import pytest
from httpx import ASGITransport, AsyncClient

from app.config import get_settings
from app.db import LayerRepository
from app.main import create_app
from app.services.inspector import inspect_geotiff_header


def _build_multipart_chunks(
    boundary: str,
    parts: list[tuple[str, str, bytes]],
) -> tuple[bytes, bytes, bytes]:
    """Build multipart prefix, part payloads, and closing delimiter for custom chunking."""
    closing = f"\r\n--{boundary}--\r\n".encode()
    body = bytearray()
    for idx, (field_name, filename, payload) in enumerate(parts):
        if idx > 0:
            body.extend(b"\r\n")
        header = (
            f"--{boundary}\r\n"
            f'Content-Disposition: form-data; name="{field_name}"; filename="{filename}"\r\n'
            f"Content-Type: image/tiff\r\n\r\n"
        ).encode()
        body.extend(header)
        body.extend(payload)
    return bytes(body), closing, f"multipart/form-data; boundary={boundary}".encode()


async def test_upload_streaming_zero_tempfiles_and_early_abort_on_bad_magic(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Invalid TIFF magic aborts mid-stream without creating SpooledTemporaryFile or files."""
    input_dir = tmp_path / "input"
    storage_dir = tmp_path / "storage"
    input_dir.mkdir()
    storage_dir.mkdir()
    monkeypatch.setenv("INPUT_DIR", str(input_dir))
    monkeypatch.setenv("STORAGE_DIR", str(storage_dir))
    get_settings.cache_clear()

    temp_calls = 0
    orig_spooled = tempfile.SpooledTemporaryFile

    def _spy_spooled(*args, **kwargs):  # type: ignore[no-untyped-def]
        nonlocal temp_calls
        temp_calls += 1
        return orig_spooled(*args, **kwargs)

    monkeypatch.setattr(tempfile, "SpooledTemporaryFile", _spy_spooled)

    boundary = "----GeoScanBadMagicBoundary"
    header = (
        f"--{boundary}\r\n"
        'Content-Disposition: form-data; name="files"; filename="bad_magic.tif"\r\n'
        "Content-Type: image/tiff\r\n\r\n"
    ).encode()
    payload_chunk = b"\x00" * (64 * 1024)
    chunks_sent = 0

    async def _body_stream() -> AsyncIterator[bytes]:
        nonlocal chunks_sent
        yield header + b"NOT_A_TIFF_MAGIC"
        chunks_sent += 1
        for _ in range(40):
            yield payload_chunk
            chunks_sent += 1
        yield f"\r\n--{boundary}--\r\n".encode()

    app = create_app()
    try:
        async with app.router.lifespan_context(app):
            transport = ASGITransport(app=app)
            async with AsyncClient(transport=transport, base_url="http://testserver") as client:
                resp = await client.post(
                    "/api/layers/upload",
                    content=_body_stream(),
                    headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
                )
        assert resp.status_code == 400
        assert temp_calls == 0
        assert chunks_sent < 5
        assert list((storage_dir / "uploads").glob("*")) == []
    finally:
        get_settings.cache_clear()


async def test_upload_streaming_early_abort_on_max_upload_bytes_413(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Oversized stream aborts with 413 as soon as MAX_UPLOAD_SIZE_MB is exceeded."""
    input_dir = tmp_path / "input"
    storage_dir = tmp_path / "storage"
    input_dir.mkdir()
    storage_dir.mkdir()
    monkeypatch.setenv("INPUT_DIR", str(input_dir))
    monkeypatch.setenv("STORAGE_DIR", str(storage_dir))
    monkeypatch.setenv("MAX_UPLOAD_SIZE_MB", "1")
    get_settings.cache_clear()

    boundary = "----GeoScanSizeLimitBoundary"
    header = (
        f"--{boundary}\r\n"
        'Content-Disposition: form-data; name="files"; filename="huge.tif"\r\n'
        "Content-Type: image/tiff\r\n\r\n"
    ).encode()
    chunk_64k = b"\x01" * (64 * 1024)
    chunks_sent = 0

    async def _oversized_stream() -> AsyncIterator[bytes]:
        nonlocal chunks_sent
        yield header + b"II*\x00" + (b"\x01" * 1024)
        chunks_sent += 1
        for _ in range(40):
            yield chunk_64k
            chunks_sent += 1
        yield f"\r\n--{boundary}--\r\n".encode()

    app = create_app()
    try:
        async with app.router.lifespan_context(app):
            transport = ASGITransport(app=app)
            async with AsyncClient(transport=transport, base_url="http://testserver") as client:
                resp = await client.post(
                    "/api/layers/upload",
                    content=_oversized_stream(),
                    headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
                )
        assert resp.status_code == 413
        assert chunks_sent < 25
        assert list((storage_dir / "uploads").glob("*")) == []
    finally:
        get_settings.cache_clear()


async def test_upload_streaming_split_magic_bytes_cyrillic_and_tile_render(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    synthetic_rgba_ortho: Path,
) -> None:
    """TIFF magic split across chunks + Cyrillic filename streams cleanly with 0 temp files."""
    input_dir = tmp_path / "input"
    storage_dir = tmp_path / "storage"
    input_dir.mkdir()
    storage_dir.mkdir()
    monkeypatch.setenv("INPUT_DIR", str(input_dir))
    monkeypatch.setenv("STORAGE_DIR", str(storage_dir))
    get_settings.cache_clear()

    temp_calls = 0
    orig_spooled = tempfile.SpooledTemporaryFile

    def _spy_spooled(*args, **kwargs):  # type: ignore[no-untyped-def]
        nonlocal temp_calls
        temp_calls += 1
        return orig_spooled(*args, **kwargs)

    monkeypatch.setattr(tempfile, "SpooledTemporaryFile", _spy_spooled)

    raw_tiff = synthetic_rgba_ortho.read_bytes()
    boundary = "----GeoScanSplitMagicBoundary"
    header = (
        f"--{boundary}\r\n"
        'Content-Disposition: form-data; name="files"; filename="15 квартал ОРТО.tif"\r\n'
        "Content-Type: image/tiff\r\n\r\n"
    ).encode()
    closing = f"\r\n--{boundary}--\r\n".encode()

    async def _split_magic_stream() -> AsyncIterator[bytes]:
        # Split strictly inside the 4-byte TIFF magic header: first 2 bytes, then the rest
        yield header + raw_tiff[:2]
        yield raw_tiff[2:3]
        yield raw_tiff[3:] + closing

    app = create_app()
    try:
        async with app.router.lifespan_context(app):
            transport = ASGITransport(app=app)
            async with AsyncClient(transport=transport, base_url="http://testserver") as client:
                resp = await client.post(
                    "/api/layers/upload",
                    content=_split_magic_stream(),
                    headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
                )
                assert resp.status_code == 202
                assert temp_calls == 0
                layers = resp.json()["layers"]
                assert len(layers) == 1
                layer = layers[0]
                assert layer["name"] == "15 квартал ОРТО.tif"

                west, south, east, north = layer["bounds_wgs84"]
                tile = morecantile.tms.get("WebMercatorQuad").tile(
                    0.5 * (west + east),
                    0.5 * (south + north),
                    16,
                )
                tile_resp = await client.get(f"/tiles/{layer['id']}/{tile.z}/{tile.x}/{tile.y}.png")
                assert tile_resp.status_code == 200
                assert tile_resp.content.startswith(b"\x89PNG\r\n\x1a\n")
    finally:
        get_settings.cache_clear()


async def test_upload_streaming_rejects_truncated_multipart_and_cleans_up(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    synthetic_rgba_ortho: Path,
) -> None:
    """Truncated multipart body without closing boundary returns 400 and deletes partial files."""
    input_dir = tmp_path / "input"
    storage_dir = tmp_path / "storage"
    input_dir.mkdir()
    storage_dir.mkdir()
    monkeypatch.setenv("INPUT_DIR", str(input_dir))
    monkeypatch.setenv("STORAGE_DIR", str(storage_dir))
    get_settings.cache_clear()

    boundary = "----GeoScanTruncatedBoundary"
    body_prefix, _closing, ctype = _build_multipart_chunks(
        boundary,
        [("files", "valid.tif", synthetic_rgba_ortho.read_bytes())],
    )

    async def _truncated_stream() -> AsyncIterator[bytes]:
        yield body_prefix

    app = create_app()
    try:
        async with app.router.lifespan_context(app):
            transport = ASGITransport(app=app)
            async with AsyncClient(transport=transport, base_url="http://testserver") as client:
                resp = await client.post(
                    "/api/layers/upload",
                    content=_truncated_stream(),
                    headers={"Content-Type": ctype.decode("ascii")},
                )
                assert resp.status_code == 400
                assert (await client.get("/api/layers")).json() == []
        assert list((storage_dir / "uploads").glob("*")) == []
    finally:
        get_settings.cache_clear()


async def test_upload_streaming_batch_rollback_on_nth_file_failure(
    api_client: AsyncClient,
    tmp_path: Path,
    synthetic_rgba_ortho: Path,
) -> None:
    """Batch upload deletes earlier valid files if the Nth file fails streaming or inspection."""
    storage_uploads = tmp_path / "storage" / "uploads"

    # Case A: 2nd file fails extension check in multipart headers
    with synthetic_rgba_ortho.open("rb") as fh1:
        bad_ext_resp = await api_client.post(
            "/api/layers/upload",
            files=[
                ("files", ("first_good.tif", fh1, "image/tiff")),
                ("files", ("second_bad.png", b"\x89PNG\r\n\x1a\n", "image/png")),
            ],
        )
    assert bad_ext_resp.status_code == 400
    assert (await api_client.get("/api/layers")).json() == []
    assert list(storage_uploads.glob("*.tif")) == []

    # Case B: 2nd file has valid TIFF magic bytes but corrupted body (fails inspect_geotiff_header)
    with synthetic_rgba_ortho.open("rb") as fh1:
        bad_tiff_resp = await api_client.post(
            "/api/layers/upload",
            files=[
                ("files", ("first_good.tif", fh1, "image/tiff")),
                ("files", ("second_corrupt.tif", b"II*\x00corrupted-payload", "image/tiff")),
            ],
        )
    assert bad_tiff_resp.status_code == 400
    assert (await api_client.get("/api/layers")).json() == []
    assert list(storage_uploads.glob("*.tif")) == []


def test_layer_repository_reads_nonblocking_during_slow_sqlite_write(
    tmp_path: Path,
    synthetic_float32_dem: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """In-memory cache reads do not block behind slow SQLite write transactions."""
    repo = LayerRepository(tmp_path / "registry.db")
    detail = inspect_geotiff_header(
        path=synthetic_float32_dem,
        layer_id="dem-lock",
        display_name="dem.tif",
        relative_path="dem.tif",
        source="uploaded",
        max_pixels=10_000_000,
    )
    repo.upsert(detail=detail, source_path=synthetic_float32_dem, mtime_ns=1)

    in_slow_write = threading.Event()
    orig_connect = repo._connect

    def _slow_connect(*, immediate: bool = False) -> AbstractContextManager[object]:
        in_slow_write.set()
        time.sleep(0.25)
        return orig_connect(immediate=immediate)

    monkeypatch.setattr(repo, "_connect", _slow_connect)

    write_errors: list[Exception] = []

    def _writer() -> None:
        try:
            repo.update_status("dem-lock", status="converting", progress=50, status_message="busy")
        except Exception as exc:
            write_errors.append(exc)

    thread = threading.Thread(target=_writer)
    thread.start()
    try:
        assert in_slow_write.wait(timeout=2.0)
        started = time.perf_counter()
        rec = repo.get_record("dem-lock")
        summaries = repo.list_summaries()
        ready_count = repo.count_ready()
        elapsed = time.perf_counter() - started

        assert elapsed < 0.05
        assert rec is not None and rec.detail.id == "dem-lock"
        assert [s.id for s in summaries] == ["dem-lock"]
        assert ready_count == 0
    finally:
        thread.join(timeout=5.0)

    assert not write_errors
    updated = repo.get_record("dem-lock")
    assert updated is not None and updated.detail.status == "converting"


def test_openapi_upload_schema_matches_frozen_contract() -> None:
    """POST /api/layers/upload OpenAPI requestBody matches contracts/openapi.json."""
    contract_path = Path(__file__).resolve().parents[2] / "contracts" / "openapi.json"
    contract = json.loads(contract_path.read_text(encoding="utf-8"))
    expected_schema = contract["paths"]["/api/layers/upload"]["post"]["requestBody"]["content"][
        "multipart/form-data"
    ]["schema"]

    actual_openapi = create_app().openapi()
    actual_schema = actual_openapi["paths"]["/api/layers/upload"]["post"]["requestBody"]["content"][
        "multipart/form-data"
    ]["schema"]
    assert actual_schema == expected_schema


async def test_upload_streaming_rejects_oversized_multipart_headers(
    api_client: AsyncClient,
) -> None:
    """Reject oversized single header values (>16 KB) and cumulative part headers (>64 KB)."""
    boundary = "----GeoScanHeaderLimitBoundary"

    # 1. Single header value > 16 KB
    huge_val = "x" * 16385
    body_huge_val = (
        f"--{boundary}\r\n"
        'Content-Disposition: form-data; name="files"; filename="a.tif"\r\n'
        f"X-Custom-Header: {huge_val}\r\n\r\n"
        "II*\x00\x00\x00\x00\x00\r\n"
        f"--{boundary}--\r\n"
    ).encode()
    resp_val = await api_client.post(
        "/api/layers/upload",
        content=body_huge_val,
        headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
    )
    assert resp_val.status_code == 400

    # 2. Cumulative part headers > 64 KB across multiple headers
    many_headers = "".join(f"X-Pad-{i}: {'y' * 8192}\r\n" for i in range(9))
    body_huge_part = (
        f"--{boundary}\r\n"
        'Content-Disposition: form-data; name="files"; filename="b.tif"\r\n'
        f"{many_headers}\r\n"
        "II*\x00\x00\x00\x00\x00\r\n"
        f"--{boundary}--\r\n"
    ).encode()
    resp_part = await api_client.post(
        "/api/layers/upload",
        content=body_huge_part,
        headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
    )
    assert resp_part.status_code == 400
