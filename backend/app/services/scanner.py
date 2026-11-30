"""Recursive INPUT_DIR scanner with SQLite fingerprint idempotency and Zero-Copy routing."""

from __future__ import annotations

import hashlib
import logging
import os
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from app.config import Settings
from app.db import LayerRepository, StoredLayerRecord
from app.schemas import LayerDetail, RescanResponse
from app.services.cog_pipeline import CogPipeline
from app.services.inspector import inspect_geotiff_header
from app.services.tiler import TileService

logger = logging.getLogger(__name__)

_TIFF_EXTENSIONS = {".tif", ".tiff"}
_SCAN_LOCK = threading.Lock()


def _iter_geotiffs(input_dir: Path) -> list[Path]:
    """Return sorted non-symlink GeoTIFF paths strictly inside input_dir."""
    if not input_dir.exists() or not input_dir.is_dir():
        return []
    root = input_dir.resolve()
    found: list[Path] = []
    for path in input_dir.rglob("*"):
        if path.is_symlink() or not path.is_file():
            continue
        if path.suffix.lower() not in _TIFF_EXTENSIONS:
            continue
        try:
            resolved = path.resolve()
        except OSError:
            continue
        if not resolved.is_relative_to(root):
            continue
        found.append(path)
    return sorted(found)


def _cleanup_layer_cog_artifacts(
    settings: Settings,
    layer_id: str,
    cog_path: Path | None,
    tiler: TileService | None,
) -> None:
    if tiler is not None:
        tiler.invalidate_layer(layer_id)
    if cog_path is not None:
        cog_path.unlink(missing_ok=True)
    (settings.cogs_dir / f"{layer_id}.tif").unlink(missing_ok=True)
    (settings.cogs_dir / f"{layer_id}.tmp.tif").unlink(missing_ok=True)


def scan_input_directory(
    settings: Settings,
    repo: LayerRepository,
    cog_pipeline: CogPipeline,
    tiler: TileService | None = None,
) -> RescanResponse:
    """Scan INPUT_DIR for GeoTIFFs, prune vanished files, and queue non-COGs."""
    with _SCAN_LOCK:
        discovered = 0
        already_indexed = 0
        queued_for_cog = 0

        disk_files = _iter_geotiffs(settings.input_dir)
        disk_relpaths = {path.relative_to(settings.input_dir).as_posix() for path in disk_files}

        for rec in repo.list_records_by_source("preloaded"):
            if rec.detail.relative_path not in disk_relpaths:
                stale_id = rec.detail.id
                repo.delete(stale_id)
                _cleanup_layer_cog_artifacts(settings, stale_id, rec.cog_path, tiler)

        pending_inspect: list[tuple[Path, str, str, int]] = []
        previous_by_id: dict[str, StoredLayerRecord] = {}
        for path in disk_files:
            relative_path = path.relative_to(settings.input_dir).as_posix()
            try:
                stat = path.stat()
            except OSError as exc:
                logger.warning("Unable to stat %s: %s", path, exc)
                continue

            existing = repo.find_by_fingerprint(
                source="preloaded",
                relative_path=relative_path,
                file_size_bytes=stat.st_size,
                mtime_ns=stat.st_mtime_ns,
            )
            if existing is not None:
                already_indexed += 1
                needs_cog = existing.detail.processing_flags.needs_cog_conversion or (
                    existing.detail.status in ("queued", "converting")
                )
                cog_missing = existing.cog_path is None or not existing.cog_path.exists()
                if (
                    needs_cog
                    and cog_missing
                    and cog_pipeline.submit(
                        existing.detail.id,
                        path,
                        existing.detail.raster_kind,
                        existing.detail.dtype,
                        expected_mtime_ns=existing.mtime_ns,
                    )
                ):
                    queued_for_cog += 1
                continue

            layer_id = hashlib.sha256(relative_path.encode("utf-8")).hexdigest()[:12]
            previous = repo.get_record(layer_id)
            if previous is not None:
                previous_by_id[layer_id] = previous

            pending_inspect.append((path, layer_id, relative_path, stat.st_mtime_ns))

        def _inspect_one(item: tuple[Path, str, str, int]) -> LayerDetail | None:
            path, layer_id, relative_path, _ = item
            try:
                return inspect_geotiff_header(
                    path=path,
                    layer_id=layer_id,
                    display_name=path.name,
                    relative_path=relative_path,
                    source="preloaded",
                    max_pixels=settings.max_raster_pixels,
                )
            except Exception as exc:
                logger.warning("Skipping invalid or unreadable GeoTIFF %s: %s", path, exc)
                return None

        inspected_details: list[LayerDetail | None]
        if len(pending_inspect) > 1:
            workers = min(8, os.cpu_count() or 4, len(pending_inspect))
            with ThreadPoolExecutor(max_workers=workers, thread_name_prefix="scan-inspect") as pool:
                inspected_details = list(pool.map(_inspect_one, pending_inspect))
        elif len(pending_inspect) == 1:
            inspected_details = [_inspect_one(pending_inspect[0])]
        else:
            inspected_details = []

        for (path, layer_id, _rel, mtime_ns), detail in zip(
            pending_inspect, inspected_details, strict=True
        ):
            prev = previous_by_id.get(layer_id)
            if detail is None:
                if prev is not None:
                    repo.delete(layer_id)
                    _cleanup_layer_cog_artifacts(settings, layer_id, prev.cog_path, tiler)
                continue
            discovered += 1
            repo.upsert(
                detail=detail,
                source_path=path,
                cog_path=None,
                mtime_ns=mtime_ns,
            )
            if prev is not None:
                _cleanup_layer_cog_artifacts(settings, detail.id, prev.cog_path, tiler)
            if not detail.processing_flags.is_zero_copy and cog_pipeline.submit(
                detail.id,
                path,
                detail.raster_kind,
                detail.dtype,
                expected_mtime_ns=mtime_ns,
            ):
                queued_for_cog += 1

        return RescanResponse(
            discovered=discovered,
            already_indexed=already_indexed,
            queued_for_cog=queued_for_cog,
        )
