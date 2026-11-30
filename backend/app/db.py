"""SQLite WAL repository for layer metadata and processing state."""

from __future__ import annotations

import sqlite3
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path

from app.schemas import LayerDetail, LayerStatus, LayerSummary


@dataclass(frozen=True)
class StoredLayerRecord:
    """Internal record linking layer metadata to source and COG file paths."""

    detail: LayerDetail
    source_path: Path
    cog_path: Path | None
    file_size_bytes: int
    mtime_ns: int


class LayerRepository:
    """Thread-safe SQLite WAL persistence for GeoTIFF layers."""

    def __init__(self, db_path: Path) -> None:
        self._db_path = db_path
        self._db_path.parent.mkdir(parents=True, exist_ok=True)
        self._init_schema()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self._db_path, timeout=30.0)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL;")
        conn.execute("PRAGMA synchronous=NORMAL;")
        return conn

    def _init_schema(self) -> None:
        with self._connect() as conn:
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS layers (
                    id TEXT PRIMARY KEY,
                    source TEXT NOT NULL,
                    relative_path TEXT NOT NULL,
                    source_path TEXT NOT NULL,
                    cog_path TEXT,
                    file_size_bytes INTEGER NOT NULL,
                    mtime_ns INTEGER NOT NULL,
                    status TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    detail_json TEXT NOT NULL
                );
                """
            )
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_layers_relpath ON layers(source, relative_path);"
            )

    def upsert(
        self,
        detail: LayerDetail,
        source_path: Path,
        cog_path: Path | None = None,
        mtime_ns: int = 0,
    ) -> None:
        """Insert or update a layer record atomically."""
        with self._connect() as conn:
            conn.execute(
                """
                INSERT INTO layers (
                    id, source, relative_path, source_path, cog_path,
                    file_size_bytes, mtime_ns, status, created_at, detail_json
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    source = excluded.source,
                    relative_path = excluded.relative_path,
                    source_path = excluded.source_path,
                    cog_path = excluded.cog_path,
                    file_size_bytes = excluded.file_size_bytes,
                    mtime_ns = excluded.mtime_ns,
                    status = excluded.status,
                    detail_json = excluded.detail_json;
                """,
                (
                    detail.id,
                    detail.source,
                    detail.relative_path,
                    str(source_path),
                    str(cog_path) if cog_path is not None else None,
                    detail.file_size_bytes,
                    mtime_ns,
                    detail.status,
                    detail.created_at.isoformat(),
                    detail.model_dump_json(),
                ),
            )

    def list_summaries(self) -> list[LayerSummary]:
        """Return all layer summaries ordered newest-first."""
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT detail_json FROM layers ORDER BY created_at DESC;"
            ).fetchall()
        summaries: list[LayerSummary] = []
        for row in rows:
            detail = LayerDetail.model_validate_json(row["detail_json"])
            summaries.append(LayerSummary.model_validate(detail.model_dump()))
        return summaries

    def get_record(self, layer_id: str) -> StoredLayerRecord | None:
        """Return full layer record including backing file paths, or None."""
        with self._connect() as conn:
            row = conn.execute(
                "SELECT * FROM layers WHERE id = ?;",
                (layer_id,),
            ).fetchone()
        if row is None:
            return None
        detail = LayerDetail.model_validate_json(row["detail_json"])
        cog_raw = row["cog_path"]
        return StoredLayerRecord(
            detail=detail,
            source_path=Path(row["source_path"]),
            cog_path=Path(cog_raw) if cog_raw else None,
            file_size_bytes=int(row["file_size_bytes"]),
            mtime_ns=int(row["mtime_ns"]),
        )

    def update_status(
        self,
        layer_id: str,
        status: LayerStatus,
        progress: int,
        status_message: str | None = None,
        cog_path: Path | None = None,
        cog_size_bytes: int | None = None,
        processing_time_ms: float | None = None,
    ) -> None:
        """Update layer processing status and optional COG metadata."""
        record = self.get_record(layer_id)
        if record is None:
            return
        updated = record.detail.model_copy(
            update={
                "status": status,
                "progress": progress,
                "status_message": status_message,
                "cog_size_bytes": (
                    cog_size_bytes if cog_size_bytes is not None else record.detail.cog_size_bytes
                ),
                "processing_time_ms": (
                    processing_time_ms
                    if processing_time_ms is not None
                    else record.detail.processing_time_ms
                ),
            }
        )
        self.upsert(
            detail=updated,
            source_path=record.source_path,
            cog_path=cog_path if cog_path is not None else record.cog_path,
            mtime_ns=record.mtime_ns,
        )

    def delete(self, layer_id: str) -> bool:
        """Delete layer by ID; returns True if a row was removed."""
        with self._connect() as conn:
            cursor = conn.execute("DELETE FROM layers WHERE id = ?;", (layer_id,))
        return cursor.rowcount > 0

    def count_ready(self) -> int:
        """Count layers currently in 'ready' status."""
        with self._connect() as conn:
            row = conn.execute(
                "SELECT COUNT(*) AS cnt FROM layers WHERE status = 'ready';"
            ).fetchone()
        return int(row["cnt"]) if row is not None else 0

    def find_by_fingerprint(
        self,
        source: str,
        relative_path: str,
        file_size_bytes: int,
        mtime_ns: int,
    ) -> StoredLayerRecord | None:
        """Look up an unchanged preloaded file by path, byte size, and mtime."""
        with self._connect() as conn:
            row = conn.execute(
                """
                SELECT id FROM layers
                WHERE source = ? AND relative_path = ? AND file_size_bytes = ? AND mtime_ns = ?;
                """,
                (source, relative_path, file_size_bytes, mtime_ns),
            ).fetchone()
        if row is None:
            return None
        return self.get_record(str(row["id"]))

    @staticmethod
    def parse_created_at(value: str) -> datetime:
        """Parse stored ISO timestamp."""
        return datetime.fromisoformat(value)
