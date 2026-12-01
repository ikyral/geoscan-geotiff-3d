"""Health check endpoint."""

import rasterio
from fastapi import APIRouter, Request

from app.config import Settings
from app.db import LayerRepository
from app.schemas import HealthResponse

router = APIRouter(prefix="/api", tags=["health"])


@router.get("/health", response_model=HealthResponse, operation_id="getHealth")
async def get_health(request: Request) -> HealthResponse:
    """Return service status, GDAL version, and count of ready layers."""
    settings: Settings = request.app.state.settings
    repo: LayerRepository = request.app.state.repo
    layers_ready = repo.count_ready()
    return HealthResponse(
        status="ok",
        version=settings.app_version,
        gdal_version=str(rasterio.__gdal_version__),
        layers_ready=layers_ready,
    )
