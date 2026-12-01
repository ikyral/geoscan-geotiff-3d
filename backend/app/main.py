"""FastAPI application entry point and lifespan setup."""

from __future__ import annotations

import asyncio
import os
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

import numexpr
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.api import health, layers, presets, tiles
from app.config import get_settings
from app.db import LayerRepository
from app.services.cog_pipeline import CogPipeline, cleanup_orphan_temp_files
from app.services.scanner import scan_input_directory
from app.services.tiler import TileService


def _recover_pending_uploads(repo: LayerRepository, cog_pipeline: CogPipeline) -> None:
    """Re-queue pending uploaded COG jobs after restart or mark missing sources as error."""
    for rec in repo.list_records_by_source("uploaded"):
        if rec.detail.status not in ("queued", "converting"):
            continue
        if rec.source_path.exists():
            cog_pipeline.submit(
                layer_id=rec.detail.id,
                source_path=rec.source_path,
                raster_kind=rec.detail.raster_kind,
                dtype=rec.detail.dtype,
                expected_mtime_ns=rec.mtime_ns,
            )
        else:
            repo.update_status(
                layer_id=rec.detail.id,
                status="error",
                progress=0,
                status_message="Uploaded source file is missing on startup.",
            )


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncIterator[None]:
    """Initialize directories, SQLite WAL repository, tiler, COG pool, and startup scan."""
    os.environ.setdefault("GDAL_CACHEMAX", "256")
    os.environ.setdefault("GDAL_NUM_THREADS", "1")
    os.environ.setdefault("VSI_CACHE", "FALSE")
    os.environ.setdefault("GDAL_DISABLE_READDIR_ON_OPEN", "EMPTY_DIR")
    os.environ.setdefault("GDAL_PAM_ENABLED", "NO")
    os.environ.setdefault("CPL_LOG", "/dev/null")
    numexpr.set_num_threads(1)

    settings = get_settings()
    settings.storage_dir.mkdir(parents=True, exist_ok=True)
    settings.uploads_dir.mkdir(parents=True, exist_ok=True)
    settings.cogs_dir.mkdir(parents=True, exist_ok=True)

    repo = LayerRepository(settings.db_path)
    tiler = TileService(
        cache_size=settings.tile_cache_size,
        png_compress_level=settings.tile_png_compress_level,
        max_open_datasets=settings.max_open_datasets,
        max_workers=settings.tile_workers,
        tile_cache_max_bytes=(
            settings.tile_cache_max_mb * 1024 * 1024 if settings.tile_cache_size > 0 else 0
        ),
        raw_cache_max_bytes=(
            settings.raw_cache_max_mb * 1024 * 1024 if settings.tile_cache_size > 0 else 0
        ),
        terrain_cache_max_bytes=(
            settings.terrain_cache_max_mb * 1024 * 1024 if settings.tile_cache_size > 0 else 0
        ),
    )
    cog_pipeline = CogPipeline(
        settings=settings,
        repo=repo,
        on_layer_ready=tiler.invalidate_layer,
    )

    app.state.settings = settings
    app.state.repo = repo
    app.state.tiler = tiler
    app.state.cog_pipeline = cog_pipeline

    await asyncio.to_thread(cleanup_orphan_temp_files, settings.cogs_dir)
    await asyncio.to_thread(scan_input_directory, settings, repo, cog_pipeline, tiler)
    await asyncio.to_thread(_recover_pending_uploads, repo, cog_pipeline)
    try:
        yield
    finally:
        await asyncio.to_thread(cog_pipeline.shutdown, True, cancel_futures=True)
        tiler.close()


def create_app() -> FastAPI:
    """Create and configure the FastAPI application instance."""
    settings = get_settings()
    app = FastAPI(
        title=settings.app_name,
        version=settings.app_version,
        lifespan=lifespan,
    )

    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.cors_origin_list,
        allow_credentials=False,
        allow_methods=["*"],
        allow_headers=["*"],
        expose_headers=["X-Terrain-Size", "X-Terrain-Has-Data", "ETag"],
    )

    app.include_router(health.router)
    app.include_router(presets.router)
    app.include_router(layers.router)
    app.include_router(tiles.router)
    return app


app = create_app()
