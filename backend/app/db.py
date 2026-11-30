"""SQLite WAL repository for layer metadata and processing state."""

from __future__ import annotations

import sqlite3
import threading
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path

from app.schemas import DatumShift, LayerDetail, LayerStatus, LayerSummary


@dataclass(frozen=True)
class StoredLayerRecord:
    """Internal record linking layer metadata to source and COG file paths."""

    detail: LayerDetail
    source_path: Path
    cog_path: Path | None
    file_size_bytes: int
    mtime_ns: int


class LayerRepository:
    """Thread-safe SQLite WAL persistence with in-memory write-through cache for GeoTIFF layers."""

    def __init__(self, db_path: Path) -> None:
        self._db_path = db_path
        self._db_path.parent.mkdir(parents=True, exist_ok=True)
        self._write_lock = threading.RLock()
        self._cache_lock = threading.RLock()
        self._records: dict[str, StoredLayerRecord] = {}
        self._summaries: dict[str, LayerSummary] = {}
        self._created_at_keys: dict[str, str] = {}
        self._init_schema()
        self._load_all()

    @contextmanager
    def _connect(self, *, immediate: bool = False) -> Iterator[sqlite3.Connection]:
        conn = sqlite3.connect(
            self._db_path,
            timeout=30.0,
            isolation_level=None if immediate else "DEFERRED",
        )
        conn.row_factory = sqlite3.Row
        try:
            conn.execute("PRAGMA busy_timeout=30000;")
            conn.execute("PRAGMA synchronous=NORMAL;")
            if immediate:
                conn.execute("BEGIN IMMEDIATE;")
                try:
                    yield conn
                    if conn.in_transaction:
                        conn.execute("COMMIT;")
                except BaseException:
                    if conn.in_transaction:
                        conn.execute("ROLLBACK;")
                    raise
            else:
                with conn:
                    yield conn
        finally:
            conn.close()

    def _init_schema(self) -> None:
        with self._connect() as conn:
            conn.execute("PRAGMA journal_mode=WAL;")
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

    def _load_all(self) -> None:
        with self._write_lock:
            with self._connect() as conn:
                rows = conn.execute("SELECT * FROM layers;").fetchall()
            records: dict[str, StoredLayerRecord] = {}
            summaries: dict[str, LayerSummary] = {}
            created_at_keys: dict[str, str] = {}
            for row in rows:
                record = self._row_to_record(row)
                lid = record.detail.id
                records[lid] = record
                summaries[lid] = LayerSummary.model_validate(record.detail.model_dump())
                created_at_keys[lid] = str(row["created_at"])
            with self._cache_lock:
                self._records = records
                self._summaries = summaries
                self._created_at_keys = created_at_keys

    @staticmethod
    def _row_to_record(row: sqlite3.Row) -> StoredLayerRecord:
        detail = LayerDetail.model_validate_json(row["detail_json"])
        cog_raw = row["cog_path"]
        return StoredLayerRecord(
            detail=detail,
            source_path=Path(row["source_path"]),
            cog_path=Path(cog_raw) if cog_raw else None,
            file_size_bytes=int(row["file_size_bytes"]),
            mtime_ns=int(row["mtime_ns"]),
        )

    def upsert(
        self,
        detail: LayerDetail,
        source_path: Path,
        cog_path: Path | None = None,
        mtime_ns: int = 0,
    ) -> None:
        """Insert or update a layer record atomically."""
        created_iso = detail.created_at.isoformat()
        detail_json = detail.model_dump_json()
        summary = LayerSummary.model_validate(detail.model_dump())
        record = StoredLayerRecord(
            detail=detail,
            source_path=source_path,
            cog_path=cog_path,
            file_size_bytes=detail.file_size_bytes,
            mtime_ns=mtime_ns,
        )
        with self._write_lock:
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
                        created_iso,
                        detail_json,
                    ),
                )
            with self._cache_lock:
                self._records[detail.id] = record
                self._summaries[detail.id] = summary
                self._created_at_keys.setdefault(detail.id, created_iso)

    def list_summaries(self) -> list[LayerSummary]:
        """Return all layer summaries ordered newest-first."""
        with self._cache_lock:
            ordered_ids = sorted(self._records.keys())
            ordered_ids.sort(key=lambda lid: self._created_at_keys[lid], reverse=True)
            return [self._summaries[lid] for lid in ordered_ids]

    def get_record(self, layer_id: str) -> StoredLayerRecord | None:
        """Return full layer record including backing file paths, or None."""
        with self._cache_lock:
            return self._records.get(layer_id)

    def list_records_by_source(self, source: str) -> list[StoredLayerRecord]:
        """Return all layer records matching a given source ('preloaded' or 'uploaded')."""
        with self._cache_lock:
            return [rec for rec in self._records.values() if rec.detail.source == source]

    def update_status(
        self,
        layer_id: str,
        status: LayerStatus,
        progress: int,
        status_message: str | None = None,
        cog_path: Path | None = None,
        cog_size_bytes: int | None = None,
        processing_time_ms: float | None = None,
        expected_mtime_ns: int | None = None,
    ) -> bool:
        """Atomically update layer processing status and optional COG metadata."""
        with self._write_lock:
            new_record: StoredLayerRecord | None = None
            new_summary: LayerSummary | None = None
            created_at_str = ""
            stale_mtime = False
            with self._connect(immediate=True) as conn:
                row = conn.execute(
                    "SELECT * FROM layers WHERE id = ?;",
                    (layer_id,),
                ).fetchone()
                if row is not None:
                    if expected_mtime_ns is not None and int(row["mtime_ns"]) != expected_mtime_ns:
                        stale_mtime = True
                    else:
                        detail = LayerDetail.model_validate_json(row["detail_json"])
                        updated = detail.model_copy(
                            update={
                                "status": status,
                                "progress": progress,
                                "status_message": status_message,
                                "cog_size_bytes": (
                                    cog_size_bytes
                                    if cog_size_bytes is not None
                                    else detail.cog_size_bytes
                                ),
                                "processing_time_ms": (
                                    processing_time_ms
                                    if processing_time_ms is not None
                                    else detail.processing_time_ms
                                ),
                            }
                        )
                        existing_cog = row["cog_path"]
                        new_cog_str = str(cog_path) if cog_path is not None else existing_cog
                        conn.execute(
                            """
                            UPDATE layers
                            SET cog_path = ?, status = ?, detail_json = ?
                            WHERE id = ?;
                            """,
                            (new_cog_str, updated.status, updated.model_dump_json(), layer_id),
                        )
                        new_cog_path = Path(new_cog_str) if new_cog_str else None
                        new_record = StoredLayerRecord(
                            detail=updated,
                            source_path=Path(row["source_path"]),
                            cog_path=new_cog_path,
                            file_size_bytes=int(row["file_size_bytes"]),
                            mtime_ns=int(row["mtime_ns"]),
                        )
                        new_summary = LayerSummary.model_validate(updated.model_dump())
                        created_at_str = str(row["created_at"])

            with self._cache_lock:
                if stale_mtime:
                    return False
                if new_record is None or new_summary is None:
                    self._records.pop(layer_id, None)
                    self._summaries.pop(layer_id, None)
                    self._created_at_keys.pop(layer_id, None)
                    return False
                self._records[layer_id] = new_record
                self._summaries[layer_id] = new_summary
                self._created_at_keys.setdefault(layer_id, created_at_str)
                return True

    def update_georef(
        self,
        layer_id: str,
        bounds_wgs84: list[float] | None,
        crs_wkt: str | None,
        datum_shift: DatumShift | None,
        min_zoom: int,
        max_zoom: int,
    ) -> LayerDetail | None:
        """Atomically replace only the georeferencing of a layer (datum edit).

        Reads the current row under the write lock, so processing state written meanwhile by
        the COG pipeline (status, COG path and size) is kept. Returns the new detail.
        """
        with self._write_lock:
            with self._connect(immediate=True) as conn:
                row = conn.execute("SELECT * FROM layers WHERE id = ?;", (layer_id,)).fetchone()
                if row is None:
                    return None
                detail = LayerDetail.model_validate_json(row["detail_json"]).model_copy(
                    update={
                        "bounds_wgs84": bounds_wgs84,
                        "crs_wkt": crs_wkt,
                        "datum_shift": datum_shift,
                        "min_zoom": min_zoom,
                        "max_zoom": max_zoom,
                    }
                )
                conn.execute(
                    "UPDATE layers SET detail_json = ? WHERE id = ?;",
                    (detail.model_dump_json(), layer_id),
                )
                cog_raw = row["cog_path"]
                record = StoredLayerRecord(
                    detail=detail,
                    source_path=Path(row["source_path"]),
                    cog_path=Path(cog_raw) if cog_raw else None,
                    file_size_bytes=int(row["file_size_bytes"]),
                    mtime_ns=int(row["mtime_ns"]),
                )
                created_at_str = str(row["created_at"])
            with self._cache_lock:
                self._records[layer_id] = record
                self._summaries[layer_id] = LayerSummary.model_validate(detail.model_dump())
                self._created_at_keys.setdefault(layer_id, created_at_str)
            return detail

    def delete(self, layer_id: str) -> bool:
        """Delete layer by ID; returns True if a row was removed."""
        with self._write_lock:
            with self._connect() as conn:
                cursor = conn.execute("DELETE FROM layers WHERE id = ?;", (layer_id,))
            with self._cache_lock:
                self._records.pop(layer_id, None)
                self._summaries.pop(layer_id, None)
                self._created_at_keys.pop(layer_id, None)
            return cursor.rowcount > 0

    def count_ready(self) -> int:
        """Count layers currently in 'ready' status."""
        with self._cache_lock:
            return sum(1 for rec in self._records.values() if rec.detail.status == "ready")

    def find_by_fingerprint(
        self,
        source: str,
        relative_path: str,
        file_size_bytes: int,
        mtime_ns: int,
    ) -> StoredLayerRecord | None:
        """Look up an unchanged preloaded file by path, byte size, and mtime."""
        with self._cache_lock:
            for rec in self._records.values():
                if (
                    rec.detail.source == source
                    and rec.detail.relative_path == relative_path
                    and rec.file_size_bytes == file_size_bytes
                    and rec.mtime_ns == mtime_ns
                ):
                    return rec
            return None

    @staticmethod
    def parse_created_at(value: str) -> datetime:
        """Parse stored ISO timestamp."""
        return datetime.fromisoformat(value)
