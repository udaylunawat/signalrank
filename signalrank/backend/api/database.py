import asyncio
import logging
import re
from collections.abc import AsyncGenerator
from datetime import datetime, timezone
from pathlib import Path

from sqlalchemy import event, text
from sqlalchemy.engine import make_url
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.orm import DeclarativeBase

from api.config import is_desktop_mode, settings

logger = logging.getLogger(__name__)
DESKTOP_SCHEMA_VERSION = 7
desktop_writer_lock = asyncio.Lock()


def _normalize_database_url(url: str) -> str:
    if url.startswith("sqlite"):
        return url
    return re.sub(r"^postgresql(?:\+\w+)?://", "postgresql+asyncpg://", url)


def _build_engine(url: str):
    normalized = _normalize_database_url(url)
    engine_kwargs: dict = {"echo": False}
    if normalized.startswith("sqlite"):
        engine_kwargs["connect_args"] = {
            "timeout": settings.desktop_busy_timeout_ms / 1000
        }
    built_engine = create_async_engine(normalized, **engine_kwargs)
    if normalized.startswith("sqlite"):

        @event.listens_for(built_engine.sync_engine, "connect")
        def _set_sqlite_pragmas(dbapi_connection, _connection_record):
            low_memory = settings.is_low_memory_mode()
            cursor = dbapi_connection.cursor()
            cursor.execute("PRAGMA foreign_keys=ON")
            cursor.execute("PRAGMA journal_mode=WAL")
            cursor.execute("PRAGMA synchronous=NORMAL")
            if low_memory:
                cursor.execute("PRAGMA cache_size=-8000")
                cursor.execute("PRAGMA temp_store=FILE")
                cursor.execute("PRAGMA mmap_size=0")
            else:
                cursor.execute("PRAGMA cache_size=-64000")
                cursor.execute("PRAGMA temp_store=MEMORY")
                cursor.execute("PRAGMA mmap_size=268435456")
            cursor.execute(f"PRAGMA busy_timeout={settings.desktop_busy_timeout_ms}")
            cursor.close()

    return built_engine


engine = _build_engine(settings.database_url)
AsyncSessionLocal = async_sessionmaker(engine, expire_on_commit=False)


class Base(DeclarativeBase):
    pass


def _sqlite_path(url: str) -> Path | None:
    parsed = make_url(_normalize_database_url(url))
    if parsed.get_backend_name() != "sqlite" or not parsed.database:
        return None
    return Path(parsed.database)


def _read_desktop_schema_version(path: Path) -> int:
    if not path.exists() or path.stat().st_size == 0:
        return 0
    import sqlite3

    with sqlite3.connect(path) as connection:
        exists = connection.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' "
            "AND name='desktop_schema_version'"
        ).fetchone()
        if not exists:
            return 0
        row = connection.execute(
            "SELECT version FROM desktop_schema_version WHERE id=1"
        ).fetchone()
        return int(row[0]) if row else 0


def _backup_before_migration(path: Path, old_version: int) -> Path | None:
    if not path.exists() or path.stat().st_size == 0:
        return None
    backup_dir = path.parent / "backups"
    backup_dir.mkdir(parents=True, exist_ok=True)
    timestamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    backup = backup_dir / f"signalrank-v{old_version}-{timestamp}.db"
    import sqlite3

    with sqlite3.connect(path) as source, sqlite3.connect(backup) as destination:
        source.backup(destination)
    return backup


async def initialize_database(bind=None) -> None:
    target = bind or engine
    if target.dialect.name == "postgresql":
        try:
            async with target.begin() as connection:
                await connection.execute(text("CREATE EXTENSION IF NOT EXISTS pg_trgm"))
                await connection.execute(
                    text(
                        "CREATE INDEX IF NOT EXISTS ix_jobs_raw_title_trgm "
                        "ON jobs_raw USING gin (title gin_trgm_ops)"
                    )
                )
                await connection.execute(
                    text(
                        "CREATE INDEX IF NOT EXISTS ix_jobs_raw_company_trgm "
                        "ON jobs_raw USING gin (company gin_trgm_ops)"
                    )
                )
                await connection.execute(
                    text(
                        "CREATE INDEX IF NOT EXISTS ix_jobs_raw_location_trgm "
                        "ON jobs_raw USING gin (location gin_trgm_ops)"
                    )
                )
                await connection.execute(
                    text(
                        "CREATE INDEX IF NOT EXISTS ix_jobs_raw_fts_gin "
                        "ON jobs_raw USING gin ("
                        "to_tsvector('english', "
                        "coalesce(title, '') || ' ' || "
                        "coalesce(company, '') || ' ' || "
                        "coalesce(location, '') || ' ' || "
                        "left(coalesce(description, ''), 4000))"
                        ")"
                    )
                )
                await connection.execute(
                    text(
                        "CREATE INDEX IF NOT EXISTS ix_jobs_raw_fts_weighted_gin "
                        "ON jobs_raw USING gin (("
                        "setweight(to_tsvector('english', coalesce(title, '')), 'A') || "
                        "setweight(to_tsvector('english', coalesce(company, '')), 'B') || "
                        "setweight(to_tsvector('english', coalesce(location, '')), 'C') || "
                        "setweight(to_tsvector('english', left(coalesce(description, ''), 4000)), 'D')"
                        "))"
                    )
                )
        except Exception as exc:
            logger.debug("PostgreSQL pg_trgm index initialization skipped: %s", exc)
        return
    if target.dialect.name != "sqlite":
        return

    path = _sqlite_path(str(target.url))
    current_version = _read_desktop_schema_version(path) if path else 0
    if current_version > DESKTOP_SCHEMA_VERSION:
        raise RuntimeError("Desktop database was created by a newer SignalRank version")
    if path and current_version < DESKTOP_SCHEMA_VERSION:
        backup = _backup_before_migration(path, current_version)
        if backup:
            logger.info("Created desktop database migration backup at %s", backup)

    async with desktop_writer_lock, target.begin() as connection:
        await connection.run_sync(Base.metadata.create_all)
        # Idempotent JobRaw column migrations for existing SQLite databases
        jobs_raw_cols_result = await connection.execute(
            text("PRAGMA table_info(jobs_raw)")
        )
        existing_jobs_raw_cols = {row[1] for row in jobs_raw_cols_result.all()}
        if "canonical_company" not in existing_jobs_raw_cols:
            await connection.execute(
                text("ALTER TABLE jobs_raw ADD COLUMN canonical_company VARCHAR(255)")
            )
            await connection.execute(
                text(
                    "UPDATE jobs_raw "
                    "SET canonical_company = lower(trim(company)) "
                    "WHERE canonical_company IS NULL "
                    "AND company IS NOT NULL "
                    "AND trim(company) != ''"
                )
            )
        await connection.execute(
            text(
                "CREATE INDEX IF NOT EXISTS ix_jobs_raw_canonical_company "
                "ON jobs_raw (canonical_company)"
            )
        )
        await connection.execute(
            text(
                "CREATE INDEX IF NOT EXISTS ix_jobs_raw_active_last_seen "
                "ON jobs_raw (active, last_seen)"
            )
        )
        await connection.execute(
            text(
                "CREATE INDEX IF NOT EXISTS ix_jobs_raw_active_date_posted "
                "ON jobs_raw (active, date_posted DESC)"
            )
        )
        await connection.execute(
            text(
                "CREATE INDEX IF NOT EXISTS ix_jobs_raw_site "
                "ON jobs_raw (site)"
            )
        )
        await connection.execute(
            text(
                "CREATE INDEX IF NOT EXISTS ix_runs_user_status_finished_at "
                "ON runs (user_id, status, finished_at)"
            )
        )
        await connection.execute(
            text(
                "CREATE INDEX IF NOT EXISTS ix_job_results_run_user_score "
                "ON job_results (run_id, user_id, final_score)"
            )
        )
        await connection.execute(
            text(
                "CREATE INDEX IF NOT EXISTS ix_job_results_run_user_job "
                "ON job_results (run_id, user_id, job_id)"
            )
        )
        # Idempotent Run column migrations for existing SQLite databases
        cols_result = await connection.execute(text("PRAGMA table_info(runs)"))
        existing_run_cols = {row[1] for row in cols_result.all()}
        for col_name, col_ddl in (
            ("strong_count", "INTEGER"),
            ("source_counts_json", "TEXT"),
            ("force_refresh", "BOOLEAN NOT NULL DEFAULT 0"),
            ("phase", "VARCHAR(32)"),
        ):
            if col_name not in existing_run_cols:
                await connection.execute(
                    text(f"ALTER TABLE runs ADD COLUMN {col_name} {col_ddl}")
                )

        # SQLite FTS5 virtual table (porter unicode61 across title/company/location/description)
        # + sync triggers for fast tokenized multi-word search on jobs_raw
        try:
            fts_row = (
                await connection.execute(
                    text(
                        "SELECT sql FROM sqlite_master WHERE type='table' "
                        "AND name='jobs_raw_fts'"
                    )
                )
            ).first()
            fts_sql = (fts_row[0] or "").lower() if fts_row else ""
            needs_fts_rebuild = (
                not fts_row
                or "porter unicode61" not in fts_sql
                or "description" not in fts_sql
                or current_version < 7
            )
            if needs_fts_rebuild:
                for drop_stmt in (
                    "DROP TRIGGER IF EXISTS jobs_raw_fts_ai",
                    "DROP TRIGGER IF EXISTS jobs_raw_fts_ad",
                    "DROP TRIGGER IF EXISTS jobs_raw_fts_au",
                    "DROP TABLE IF EXISTS jobs_raw_fts",
                ):
                    await connection.execute(text(drop_stmt))
                await connection.execute(
                    text(
                        "CREATE VIRTUAL TABLE jobs_raw_fts USING fts5("
                        "title, company, location, description, "
                        "content='jobs_raw', content_rowid='rowid', "
                        "tokenize='porter unicode61')"
                    )
                )
                await connection.execute(
                    text("INSERT INTO jobs_raw_fts(jobs_raw_fts) VALUES('rebuild')")
                )
            await connection.execute(
                text(
                    "CREATE TRIGGER IF NOT EXISTS jobs_raw_fts_ai "
                    "AFTER INSERT ON jobs_raw BEGIN "
                    "INSERT INTO jobs_raw_fts(rowid, title, company, location, description) "
                    "VALUES (new.rowid, COALESCE(new.title, ''), "
                    "COALESCE(new.company, ''), COALESCE(new.location, ''), "
                    "COALESCE(new.description, '')); "
                    "END"
                )
            )
            await connection.execute(
                text(
                    "CREATE TRIGGER IF NOT EXISTS jobs_raw_fts_ad "
                    "AFTER DELETE ON jobs_raw BEGIN "
                    "INSERT INTO jobs_raw_fts(jobs_raw_fts, rowid, title, company, location, description) "
                    "VALUES ('delete', old.rowid, COALESCE(old.title, ''), "
                    "COALESCE(old.company, ''), COALESCE(old.location, ''), "
                    "COALESCE(old.description, '')); "
                    "END"
                )
            )
            await connection.execute(
                text(
                    "CREATE TRIGGER IF NOT EXISTS jobs_raw_fts_au "
                    "AFTER UPDATE OF title, company, location, description ON jobs_raw BEGIN "
                    "INSERT INTO jobs_raw_fts(jobs_raw_fts, rowid, title, company, location, description) "
                    "VALUES ('delete', old.rowid, COALESCE(old.title, ''), "
                    "COALESCE(old.company, ''), COALESCE(old.location, ''), "
                    "COALESCE(old.description, '')); "
                    "INSERT INTO jobs_raw_fts(rowid, title, company, location, description) "
                    "VALUES (new.rowid, COALESCE(new.title, ''), "
                    "COALESCE(new.company, ''), COALESCE(new.location, ''), "
                    "COALESCE(new.description, '')); "
                    "END"
                )
            )
        except Exception as exc:
            logger.debug("SQLite FTS5 initialization skipped: %s", exc)
        await connection.execute(
            text(
                "CREATE TABLE IF NOT EXISTS desktop_schema_version "
                "(id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL)"
            )
        )
        await connection.execute(
            text(
                "INSERT INTO desktop_schema_version (id, version) VALUES (1, :version) "
                "ON CONFLICT(id) DO UPDATE SET version=excluded.version"
            ),
            {"version": DESKTOP_SCHEMA_VERSION},
        )


async def get_db() -> AsyncGenerator[AsyncSession, None]:
    async with AsyncSessionLocal() as session:
        yield session


def desktop_database_path() -> Path | None:
    if not is_desktop_mode():
        return None
    return _sqlite_path(settings.database_url)
