"""Asynchronous background COG conversion pipeline powered by rio-cogeo."""

from __future__ import annotations

import contextlib
import logging
import math
import os
import threading
import time
import uuid
import warnings
from collections.abc import Callable
from concurrent.futures import Future, ThreadPoolExecutor
from pathlib import Path

import rasterio
from rio_cogeo.cogeo import cog_translate
from rio_cogeo.profiles import cog_profiles

from app.config import Settings
from app.db import LayerRepository
from app.schemas import RasterKind

logger = logging.getLogger(__name__)


def cleanup_orphan_temp_files(cogs_dir: Path) -> None:
    """Remove leftover temporary COG translation artifacts from previous interrupted runs."""
    if not cogs_dir.exists() or not cogs_dir.is_dir():
        return
    for pattern in ("*.tmp.tif", "*.tmp.tif.aux.xml", "*.tmp.tif.msk"):
        for path in cogs_dir.glob(pattern):
            with contextlib.suppress(OSError):
                path.unlink(missing_ok=True)


class CogPipeline:
    """Thread-pool worker queue converting non-COG GeoTIFFs into Cloud Optimized GeoTIFFs."""

    def __init__(
        self,
        settings: Settings,
        repo: LayerRepository,
        on_layer_ready: Callable[[str], None] | None = None,
    ) -> None:
        self._settings = settings
        self._repo = repo
        self._on_layer_ready = on_layer_ready
        self._executor = ThreadPoolExecutor(
            max_workers=settings.worker_concurrency,
            thread_name_prefix="cog-worker",
        )
        self._lock = threading.Lock()
        self._futures: dict[str, Future[None]] = {}
        self._active_mtime: dict[str, int | None] = {}
        self._pending_resubmit: dict[str, tuple[Path, RasterKind, str, int | None]] = {}
        self._closed = False

    def _submit_locked(
        self,
        layer_id: str,
        source_path: Path,
        raster_kind: RasterKind,
        dtype: str,
        expected_mtime_ns: int | None,
    ) -> None:
        future = self._executor.submit(
            self._run_conversion,
            layer_id,
            source_path,
            raster_kind,
            dtype,
            expected_mtime_ns,
        )
        self._futures[layer_id] = future
        self._active_mtime[layer_id] = expected_mtime_ns

        def _on_done(_fut: Future[None], lid: str = layer_id) -> None:
            self._cleanup_future(lid)

        future.add_done_callback(_on_done)

    def submit(
        self,
        layer_id: str,
        source_path: Path,
        raster_kind: RasterKind,
        dtype: str,
        expected_mtime_ns: int | None = None,
    ) -> bool:
        """Queue a layer for background COG translation; deduplicates active jobs."""
        with self._lock:
            if self._closed:
                return False
            existing = self._futures.get(layer_id)
            if existing is not None and not existing.done():
                if (
                    expected_mtime_ns is not None
                    and self._active_mtime.get(layer_id) != expected_mtime_ns
                ):
                    self._pending_resubmit[layer_id] = (
                        source_path,
                        raster_kind,
                        dtype,
                        expected_mtime_ns,
                    )
                    return True
                return False
            self._submit_locked(layer_id, source_path, raster_kind, dtype, expected_mtime_ns)
            return True

    def _cleanup_future(self, layer_id: str) -> None:
        with self._lock:
            fut = self._futures.get(layer_id)
            if fut is not None and fut.done():
                self._futures.pop(layer_id, None)
                self._active_mtime.pop(layer_id, None)
                pending = self._pending_resubmit.pop(layer_id, None)
                if pending is not None and not self._closed:
                    src_path, raster_kind, dtype, mtime_ns = pending
                    with contextlib.suppress(RuntimeError):
                        self._submit_locked(layer_id, src_path, raster_kind, dtype, mtime_ns)

    def _run_conversion(
        self,
        layer_id: str,
        source_path: Path,
        raster_kind: RasterKind,
        dtype: str,
        expected_mtime_ns: int | None = None,
    ) -> None:
        started = time.perf_counter()
        self._settings.cogs_dir.mkdir(parents=True, exist_ok=True)
        tmp_path = self._settings.cogs_dir / f"{layer_id}.{uuid.uuid4().hex[:8]}.tmp.tif"
        dst_path = self._settings.cogs_dir / f"{layer_id}.tif"

        def _is_current_record() -> bool:
            rec = self._repo.get_record(layer_id)
            return rec is not None and (
                expected_mtime_ns is None or rec.mtime_ns == expected_mtime_ns
            )

        def _cleanup_tmp() -> None:
            tmp_path.unlink(missing_ok=True)
            Path(f"{tmp_path}.aux.xml").unlink(missing_ok=True)
            Path(f"{tmp_path}.msk").unlink(missing_ok=True)

        try:
            started_ok = self._repo.update_status(
                layer_id=layer_id,
                status="converting",
                progress=15,
                status_message="Converting to Cloud Optimized GeoTIFF...",
                expected_mtime_ns=expected_mtime_ns,
            )
            if not started_ok:
                return

            with rasterio.open(source_path) as src:
                max_dim = max(int(src.width), int(src.height))
            overview_level = max(0, int(math.floor(math.log2(max(max_dim, 1) / 256.0))))

            with warnings.catch_warnings():
                warnings.filterwarnings(
                    "ignore",
                    message=r"Non-standard compression schema: zstd.*",
                    category=UserWarning,
                )
                output_profile = dict(cog_profiles.get("zstd"))  # type: ignore[no-untyped-call]
            output_profile["BIGTIFF"] = "IF_SAFER"
            output_profile["PREDICTOR"] = 3 if dtype in ("float32", "float64") else 2
            output_profile["ZSTD_LEVEL"] = 1
            output_profile["blockxsize"] = 256
            output_profile["blockysize"] = 256

            overview_resampling: str = "nearest" if raster_kind == "categorical" else "average"
            gdal_threads = str(
                min(4, max(1, (os.cpu_count() or 4) // max(self._settings.worker_concurrency, 1)))
            )

            cog_translate(
                source_path,
                tmp_path,
                output_profile,
                overview_level=overview_level,
                overview_resampling=overview_resampling,  # type: ignore[arg-type]
                in_memory=False,
                quiet=True,
                use_cog_driver=True,
                config={
                    "GDAL_NUM_THREADS": gdal_threads,
                    "GDAL_TIFF_OVR_BLOCKSIZE": "256",
                },
            )

            # Guard against race if layer was deleted or replaced during conversion.
            if not _is_current_record():
                _cleanup_tmp()
                return

            tmp_path.replace(dst_path)
            if not _is_current_record():
                cur = self._repo.get_record(layer_id)
                if cur is None or cur.cog_path is None:
                    dst_path.unlink(missing_ok=True)
                return

            cog_size_bytes = dst_path.stat().st_size
            elapsed_ms = round((time.perf_counter() - started) * 1000.0, 2)

            updated = self._repo.update_status(
                layer_id=layer_id,
                status="ready",
                progress=100,
                status_message="COG conversion complete",
                cog_path=dst_path,
                cog_size_bytes=cog_size_bytes,
                processing_time_ms=elapsed_ms,
                expected_mtime_ns=expected_mtime_ns,
            )
            if not updated:
                cur = self._repo.get_record(layer_id)
                if cur is None or cur.cog_path is None:
                    dst_path.unlink(missing_ok=True)
                return

            if self._on_layer_ready is not None:
                self._on_layer_ready(layer_id)
        except Exception as exc:
            _cleanup_tmp()
            if not _is_current_record():
                return
            logger.exception("COG conversion failed for layer %s", layer_id)
            self._repo.update_status(
                layer_id=layer_id,
                status="error",
                progress=0,
                status_message=f"COG conversion error ({type(exc).__name__}).",
                expected_mtime_ns=expected_mtime_ns,
            )

    def wait_all(self, timeout: float | None = None) -> None:
        """Wait for all currently queued or active COG conversions to finish."""
        while True:
            with self._lock:
                pending = list(self._futures.values())
            if not pending:
                break
            for future in pending:
                future.result(timeout=timeout)

    def shutdown(self, wait: bool = True, *, cancel_futures: bool | None = None) -> None:
        """Shut down the worker executor cleanly."""
        with self._lock:
            self._closed = True
            self._pending_resubmit.clear()
        eff_cancel = (not wait) if cancel_futures is None else cancel_futures
        self._executor.shutdown(wait=wait, cancel_futures=eff_cancel)
