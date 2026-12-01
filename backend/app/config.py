"""Application configuration loaded from environment variables."""

import os
from functools import lru_cache
from pathlib import Path

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """Runtime settings for the GeoTIFF processing and tiling backend."""

    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8", extra="ignore")

    app_name: str = "GeoScan 3D GeoTIFF API"
    app_version: str = "0.1.0"

    # Repo-root tiff/ for local runs; Docker passes INPUT_DIR=/data/input explicitly.
    input_dir: Path = Field(default=Path(__file__).resolve().parents[2] / "tiff")
    storage_dir: Path = Field(default=Path("/data/storage"))

    max_upload_size_mb: int = Field(default=10240, ge=1)
    max_raster_pixels: int = Field(default=2_500_000_000, ge=1024)
    worker_concurrency: int = Field(default=2, ge=1, le=16)
    tile_workers: int = Field(
        default_factory=lambda: min(8, max(2, os.cpu_count() or 4)),
        ge=1,
        le=16,
    )
    tile_cache_size: int = Field(default=512, ge=0)
    tile_cache_max_mb: int = Field(default=64, ge=0)
    raw_cache_max_mb: int = Field(default=64, ge=0)
    terrain_cache_max_mb: int = Field(default=32, ge=0)
    max_open_datasets: int = Field(default=12, ge=4, le=64)
    tile_png_compress_level: int = Field(default=1, ge=0, le=9)

    cors_origins: str = Field(default="http://localhost:5173,http://localhost:8080")

    @property
    def cors_origin_list(self) -> list[str]:
        """Parse comma-separated CORS origins."""
        return [origin.strip() for origin in self.cors_origins.split(",") if origin.strip()]

    @property
    def uploads_dir(self) -> Path:
        """Directory where streamed user uploads are stored."""
        return self.storage_dir / "uploads"

    @property
    def cogs_dir(self) -> Path:
        """Directory where converted Cloud Optimized GeoTIFFs are cached."""
        return self.storage_dir / "cogs"

    @property
    def db_path(self) -> Path:
        """Path to the SQLite WAL layer registry database."""
        return self.storage_dir / "registry.db"

    @property
    def max_upload_bytes(self) -> int:
        """Maximum accepted upload size in bytes."""
        return self.max_upload_size_mb * 1024 * 1024


@lru_cache
def get_settings() -> Settings:
    """Return cached application settings."""
    return Settings()
