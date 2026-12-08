import asyncio
import gc
import inspect
import logging
import math
import socket
import uuid
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from copy import deepcopy
from datetime import UTC, datetime, timedelta
from typing import Any

from sqlalchemy import delete, func, insert, or_, select, text, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from api.config import is_desktop_mode, settings
from api.db_types import gen_uuid
from api.models import (
    CompanyReputation,
    JobRaw,
    JobResult,
    Profile,
    Run,
    RunSourceTelemetry,
)
from batch.context import load_base_config
from llm.company_reputation import canonicalize_company_name

logger = logging.getLogger(__name__)

LEASE_SECONDS = 300
HEARTBEAT_SECONDS = 30
POLL_SECONDS = 2
DESKTOP_POLL_SECONDS = 1
RESULT_INSERT_BATCH_SIZE = 100
ENRICHMENT_TOP_CANDIDATES = 50
COMPANY_ENRICHMENT_MAX_UNIQUE = 100
DESKTOP_COMPANY_ENRICHMENT_MIN_CAP = 40

_queue: asyncio.Queue | None = None
_run_subscribers: dict[str, set[asyncio.Queue[tuple[str, dict[str, Any]]]]] = {}
get_llm_client = None
enrich_company_reputations = None
refresh_job_catalog = None
enrich_job_postings = None
score_jobs_for_user = None


def _load_run_dependencies() -> None:
    global get_llm_client
    global enrich_company_reputations
    global refresh_job_catalog
    global enrich_job_postings
    global score_jobs_for_user

    if get_llm_client is None:
        from api.deps_llm import get_llm_client as dependency

        get_llm_client = dependency
    if enrich_company_reputations is None:
        from batch.company_enrichment import enrich_company_reputations as dependency

        enrich_company_reputations = dependency
    if refresh_job_catalog is None:
        from batch.ingest import refresh_job_catalog as dependency

        refresh_job_catalog = dependency
    if enrich_job_postings is None:
        from batch.job_enrichment import enrich_job_postings as dependency

        enrich_job_postings = dependency
    if score_jobs_for_user is None:
        from batch.ranker import score_jobs_for_user as dependency

        score_jobs_for_user = dependency


def get_queue() -> asyncio.Queue:
    global _queue
    if _queue is None:
        _queue = asyncio.Queue(maxsize=100)
    return _queue


def wake_worker() -> None:
    queue = get_queue()
    try:
        queue.put_nowait(None)
    except asyncio.QueueFull:
        pass


@asynccontextmanager
async def subscribe_run_events(
    run_id: str,
) -> AsyncIterator[asyncio.Queue[tuple[str, dict[str, Any]]]]:
    subscriber: asyncio.Queue[tuple[str, dict[str, Any]]] = asyncio.Queue(maxsize=64)
    subscribers = _run_subscribers.setdefault(run_id, set())
    subscribers.add(subscriber)
    try:
        yield subscriber
    finally:
        subscribers.discard(subscriber)
        if not subscribers:
            _run_subscribers.pop(run_id, None)


def publish_run_event(
    run_id: str,
    event_name: str,
    payload: dict[str, Any],
) -> None:
    subscribers = _run_subscribers.get(run_id)
    if not subscribers:
        return
    for subscriber in list(subscribers):
        if subscriber.full():
            try:
                subscriber.get_nowait()
            except asyncio.QueueEmpty:
                pass
        try:
            subscriber.put_nowait((event_name, payload))
        except asyncio.QueueFull:
            pass


def build_run_event_payload(
    *,
    run_id: str,
    status: str,
    stage: str,
    progress: int,
    phase: str | None = None,
    job_count: int | None = None,
    strong_count: int | None = None,
    source_counts: dict[str, int] | None = None,
    results_ready: bool = False,
    results_version: int = 0,
    error_summary: str | None = None,
    finished_at: datetime | str | None = None,
) -> dict[str, Any]:
    return {
        "run_id": run_id,
        "status": status,
        "stage": stage,
        "phase": phase,
        "progress": progress,
        "job_count": job_count,
        "strong_count": strong_count,
        "source_counts": source_counts,
        "results_ready": results_ready,
        "results_version": results_version,
        "error_summary": error_summary,
        "finished_at": (
            finished_at.isoformat()
            if isinstance(finished_at, datetime)
            else finished_at
        ),
    }


def _now() -> datetime:
    return datetime.now(UTC)


def _worker_id() -> str:
    return f"{socket.gethostname()}:{uuid.uuid4().hex[:12]}"


async def _claim_next_run(
    session_factory: async_sessionmaker,
    owner: str,
) -> tuple[str, str] | None:
    now = _now()
    async with session_factory() as db:
        sqlite = db.get_bind().dialect.name == "sqlite"
        if sqlite:
            await db.execute(text("BEGIN IMMEDIATE"))
        statement = (
            select(Run)
            .where(
                or_(
                    Run.status == "pending",
                    (Run.status == "running")
                    & or_(Run.lease_expires_at.is_(None), Run.lease_expires_at < now),
                )
            )
            .order_by(Run.started_at.asc())
            .limit(1)
        )
        if not sqlite:
            statement = statement.with_for_update(skip_locked=True)
        result = await db.execute(statement)
        run = result.scalar_one_or_none()
        if run is None:
            await db.rollback()
            return None

        run.status = "running"
        run.stage = "starting"
        run.progress = max(run.progress or 0, 2)
        run.error_summary = None
        run.lease_owner = owner
        run.lease_expires_at = now + timedelta(seconds=LEASE_SECONDS)
        run.heartbeat_at = now
        run.attempt_count = (run.attempt_count or 0) + 1
        await db.commit()
        return run.id, run.user_id


async def _claim_run(
    run_id: str,
    session_factory: async_sessionmaker,
    owner: str,
) -> tuple[str, str] | None:
    now = _now()
    async with session_factory() as db:
        sqlite = db.get_bind().dialect.name == "sqlite"
        if sqlite:
            await db.execute(text("BEGIN IMMEDIATE"))
        statement = select(Run).where(Run.id == run_id)
        if not sqlite:
            statement = statement.with_for_update(skip_locked=True)
        result = await db.execute(statement)
        run = result.scalar_one_or_none()
        if run is None or run.status not in {"pending", "running"}:
            await db.rollback()
            return None
        if (
            run.status == "running"
            and run.lease_expires_at is not None
            and run.lease_expires_at >= now
            and run.lease_owner != owner
        ):
            await db.rollback()
            return None

        run.status = "running"
        run.stage = "starting"
        run.progress = max(run.progress or 0, 2)
        run.error_summary = None
        run.lease_owner = owner
        run.lease_expires_at = now + timedelta(seconds=LEASE_SECONDS)
        run.heartbeat_at = now
        run.attempt_count = (run.attempt_count or 0) + 1
        await db.commit()
        return run.id, run.user_id


async def _heartbeat(
    run_id: str,
    owner: str,
    session_factory: async_sessionmaker,
) -> None:
    while True:
        await asyncio.sleep(HEARTBEAT_SECONDS)
        now = _now()
        async with session_factory() as db:
            await db.execute(
                update(Run)
                .where(
                    Run.id == run_id,
                    Run.status == "running",
                    Run.lease_owner == owner,
                )
                .values(
                    heartbeat_at=now,
                    lease_expires_at=now + timedelta(seconds=LEASE_SECONDS),
                )
            )
            await db.commit()


async def _update_progress(
    db: AsyncSession,
    run_id: str,
    owner: str,
    stage: str,
    progress: int,
    *,
    phase: str | None = None,
    event_name: str = "status",
    job_count: int | None = None,
    strong_count: int | None = None,
    source_counts: dict[str, int] | None = None,
    results_ready: bool = False,
    results_version: int = 0,
) -> None:
    values: dict[str, Any] = {"stage": stage, "progress": progress}
    if phase is not None and hasattr(Run, "phase"):
        values["phase"] = phase
    if job_count is not None:
        values["job_count"] = job_count
    if strong_count is not None and hasattr(Run, "strong_count"):
        values["strong_count"] = strong_count
    if source_counts is not None and hasattr(Run, "source_counts_json"):
        values["source_counts_json"] = source_counts
    await db.execute(
        update(Run)
        .where(Run.id == run_id, Run.lease_owner == owner)
        .values(**values)
    )
    await db.commit()
    publish_run_event(
        run_id,
        event_name,
        build_run_event_payload(
            run_id=run_id,
            status="running",
            stage=stage,
            phase=phase,
            progress=progress,
            job_count=job_count,
            strong_count=strong_count,
            source_counts=source_counts,
            results_ready=results_ready,
            results_version=results_version,
        ),
    )


async def _persist_ranked_results(
    db: AsyncSession,
    run_id: str,
    user_id: str,
    ranked_df: Any,
) -> tuple[int, int, dict[str, int]]:
    await db.execute(delete(JobResult).where(JobResult.run_id == run_id))
    if ranked_df is None or len(ranked_df) == 0:
        return 0, 0, {}

    records = ranked_df.to_dict("records")
    has_site = "site" in getattr(ranked_df, "columns", ())
    rows_to_insert: list[dict[str, Any]] = []
    strong_count = 0
    source_counts: dict[str, int] = {}
    job_ids: list[str] = []

    for row in records:
        final_score = float(row.get("final_score", 0))
        if final_score >= 70.0:
            strong_count += 1
        job_id = row["id"]
        job_ids.append(job_id)
        if has_site:
            site_label = str(_optional_text(row.get("site")) or "unknown")
            source_counts[site_label] = source_counts.get(site_label, 0) + 1
        rows_to_insert.append(
            {
                "id": gen_uuid(),
                "run_id": run_id,
                "user_id": user_id,
                "job_id": job_id,
                "semantic_score": float(row.get("semantic_score", 0)),
                "skills_score": float(row.get("skills_score", 0)),
                "company_score": float(row.get("company_score", 0)),
                "seniority_score": float(row.get("seniority_score_dim", 0)),
                "location_score": float(row.get("location_score", 0)),
                "recency_score": float(row.get("recency_score", 0)),
                "final_score": final_score,
                "company_tier": str(row.get("company_tier", "")),
                "company_reputation_confidence": _optional_float(
                    row.get("company_reputation_confidence")
                ),
                "company_reputation_rationale": _optional_text(
                    row.get("company_reputation_rationale")
                ),
                "explanation": row.get("explanation"),
                "is_contract": bool(row.get("is_contract", False)),
            }
        )

    for start in range(0, len(rows_to_insert), RESULT_INSERT_BATCH_SIZE):
        chunk = rows_to_insert[start : start + RESULT_INSERT_BATCH_SIZE]
        await db.execute(insert(JobResult), chunk)

    if not has_site and job_ids:
        try:
            site_rows = (
                await db.execute(
                    select(JobRaw.site, func.count())
                    .where(JobRaw.id.in_(job_ids))
                    .group_by(JobRaw.site)
                )
            ).all()
            source_counts = {
                str(site or "unknown"): int(count) for site, count in site_rows
            }
        except Exception:
            source_counts = {}

    return len(rows_to_insert), strong_count, source_counts


def _configured_company_aliases() -> dict[str, str]:
    try:
        base = load_base_config()
    except Exception:
        return {}
    raw = (base.get("company_scoring", {}) or {}).get("aliases", {}) or {}
    return {
        str(k): str(v)
        for k, v in raw.items()
        if isinstance(k, str) and isinstance(v, str)
    }


def _extract_enrichment_targets(
    ranked_df: Any,
    limit: int = ENRICHMENT_TOP_CANDIDATES,
    *,
    company_limit: int = COMPANY_ENRICHMENT_MAX_UNIQUE,
    fresh_assessed_canonicals: set[str] | None = None,
    aliases: dict[str, str] | None = None,
) -> tuple[list[str], list[str]]:
    if ranked_df is None or len(ranked_df) == 0:
        return [], []
    effective_aliases = (
        aliases if aliases is not None else _configured_company_aliases()
    )
    skip_canonicals = fresh_assessed_canonicals or set()

    # Keep job enrichment bounded to top-N ranked jobs
    job_ids: list[str] = []
    seen_jobs: set[str] = set()
    for row in ranked_df.head(limit).to_dict("records"):
        jid = _optional_text(row.get("id"))
        if jid and jid not in seen_jobs:
            seen_jobs.add(jid)
            job_ids.append(jid)

    # Expand company enrichment across the entire viable ranked pool, prioritizing
    # posting frequency + peak semantic score while skipping fresh AI-assessed rows.
    company_stats: dict[str, dict[str, Any]] = {}
    for idx, row in enumerate(ranked_df.to_dict("records")):
        company = _optional_text(row.get("company"))
        if not company:
            continue
        cleaned = company.strip()
        if not cleaned:
            continue
        rep_source = _optional_text(row.get("company_reputation_source"))
        if rep_source in {"ai_assessed", "manual_override"}:
            continue
        canonical = (
            canonicalize_company_name(cleaned, effective_aliases)
            or cleaned.casefold()
        )
        if canonical in skip_canonicals:
            continue
        sem = _optional_float(row.get("semantic_score"))
        sem_val = sem if sem is not None else 0.0
        entry = company_stats.get(canonical)
        if entry is None:
            company_stats[canonical] = {
                "display": cleaned,
                "count": 1,
                "max_sem": sem_val,
                "first_idx": idx,
            }
        else:
            entry["count"] += 1
            if sem_val > entry["max_sem"]:
                entry["max_sem"] = sem_val

    ordered_companies = sorted(
        company_stats.values(),
        key=lambda item: (-item["count"], -item["max_sem"], item["first_idx"]),
    )
    companies = [item["display"] for item in ordered_companies[: max(0, company_limit)]]
    return job_ids, companies


async def _load_fresh_assessed_company_canonicals(
    db: AsyncSession,
    ranked_df: Any,
    aliases: dict[str, str],
) -> set[str]:
    if ranked_df is None or len(ranked_df) == 0 or "company" not in getattr(
        ranked_df, "columns", ()
    ):
        return set()
    canonicals: set[str] = set()
    for raw in ranked_df["company"].tolist():
        if isinstance(raw, str) and raw.strip():
            canon = canonicalize_company_name(raw, aliases)
            if canon:
                canonicals.add(canon)
    if not canonicals:
        return set()
    now = _now()
    fresh: set[str] = set()
    sorted_canonicals = sorted(canonicals)
    for start in range(0, len(sorted_canonicals), 500):
        chunk = sorted_canonicals[start : start + 500]
        rows = (
            await db.execute(
                select(
                    CompanyReputation.canonical_name,
                    CompanyReputation.assessment_status,
                    CompanyReputation.manual_override,
                    CompanyReputation.expires_at,
                ).where(CompanyReputation.canonical_name.in_(chunk))
            )
        ).all()
        for row in rows:
            if row.manual_override:
                fresh.add(row.canonical_name)
                continue
            if row.assessment_status == "assessed" and row.expires_at is not None:
                exp = (
                    row.expires_at.replace(tzinfo=UTC)
                    if row.expires_at.tzinfo is None
                    else row.expires_at
                )
                if exp > now:
                    fresh.add(row.canonical_name)
    return fresh


async def _run_catalog_refresh(
    db: AsyncSession,
    *,
    roles: Any,
    locations: Any,
    force_refresh: bool,
    deep_search: bool = False,
    hours_old: int | None = None,
    low_memory: bool | None = None,
) -> tuple[Any, str | None, datetime]:
    ingest_started_at = _now()
    ingestion_error = None
    try:
        params = inspect.signature(refresh_job_catalog).parameters
        kwargs: dict[str, Any] = {"roles": roles}
        if "locations" in params:
            kwargs["locations"] = locations
        if "force_refresh" in params:
            kwargs["force_refresh"] = force_refresh
        if "pre_embed" in params:
            kwargs["pre_embed"] = True
        if "deep_search" in params:
            kwargs["deep_search"] = deep_search
        if "hours_old" in params and hours_old is not None:
            kwargs["hours_old"] = hours_old
        if "low_memory" in params and low_memory is not None:
            kwargs["low_memory"] = low_memory
        catalog_result = await refresh_job_catalog(db, **kwargs)
        logger.info("Refreshed job catalog: %d jobs", _catalog_count(catalog_result))
    except Exception as exc:
        logger.exception("Job catalog refresh failed; ranking cached jobs")
        await db.rollback()
        ingestion_error = f"Catalog refresh failed: {type(exc).__name__}: {exc}"
        catalog_result = {
            "count": 0,
            "net_new_jobs": 0,
            "reports": [
                {
                    "source": "catalog",
                    "status": "failed",
                    "jobs_found": 0,
                    "jobs_persisted": 0,
                    "error_summary": ingestion_error,
                    "started_at": ingest_started_at,
                    "finished_at": _now(),
                }
            ],
        }
    return catalog_result, ingestion_error, ingest_started_at


async def _run_concurrent_enrichment(
    session_factory: async_sessionmaker,
    *,
    top_job_ids: list[str],
    top_companies: list[str],
) -> bool:
    """Run company and job LLM enrichment concurrently on top ranked candidates.

    Uses separate AsyncSessions for each concurrent task (SQLAlchemy AsyncSession
    is not safe for concurrent coroutines) and returns True if any new assessed
    records were persisted.
    """
    if not top_job_ids and not top_companies:
        return False

    llm_client = get_llm_client()
    company_timeout = (
        settings.desktop_company_enrichment_timeout_seconds
        if is_desktop_mode()
        else settings.company_enrichment_timeout_seconds
    )
    job_timeout = (
        settings.desktop_job_enrichment_timeout_seconds
        if is_desktop_mode()
        else settings.job_enrichment_timeout_seconds
    )

    async def _enrich_companies() -> int:
        if not top_companies:
            return 0
        async with session_factory() as enrich_db:
            try:
                params = inspect.signature(enrich_company_reputations).parameters
                kwargs: dict[str, Any] = {
                    "max_companies": (
                        max(
                            settings.desktop_company_enrichment_limit,
                            DESKTOP_COMPANY_ENRICHMENT_MIN_CAP,
                        )
                        if is_desktop_mode()
                        else COMPANY_ENRICHMENT_MAX_UNIQUE
                    )
                }
                if "companies" in params:
                    kwargs["companies"] = top_companies
                enrichment = await asyncio.wait_for(
                    enrich_company_reputations(enrich_db, llm_client, **kwargs),
                    timeout=company_timeout,
                )
                logger.info(
                    "Company reputation enrichment: %d assessed, %d unknown, %d cached (%s)",
                    enrichment.assessed,
                    enrichment.unknown,
                    enrichment.cached,
                    enrichment.status,
                )
                return int(getattr(enrichment, "assessed", 0) or 0)
            except TimeoutError:
                logger.warning(
                    "Company reputation enrichment exceeded the time budget; "
                    "continuing with deterministic ranking"
                )
                await enrich_db.rollback()
                return 0
            except Exception:
                logger.exception(
                    "Company reputation enrichment failed; ranking without new assessments"
                )
                await enrich_db.rollback()
                return 0

    async def _enrich_jobs() -> int:
        if not top_job_ids:
            return 0
        async with session_factory() as enrich_db:
            try:
                params = inspect.signature(enrich_job_postings).parameters
                kwargs: dict[str, Any] = {
                    "max_jobs": (
                        settings.desktop_job_enrichment_limit
                        if is_desktop_mode()
                        else min(settings.job_enrichment_limit, ENRICHMENT_TOP_CANDIDATES)
                    )
                }
                if "job_ids" in params:
                    kwargs["job_ids"] = top_job_ids
                listing_enrichment = await asyncio.wait_for(
                    enrich_job_postings(enrich_db, llm_client, **kwargs),
                    timeout=job_timeout,
                )
                logger.info(
                    "Job enrichment: %d assessed, %d unavailable, %d cached (%s)",
                    listing_enrichment.assessed,
                    listing_enrichment.unavailable,
                    listing_enrichment.cached,
                    listing_enrichment.status,
                )
                return int(getattr(listing_enrichment, "assessed", 0) or 0)
            except TimeoutError:
                logger.warning(
                    "Job enrichment exceeded the time budget; "
                    "continuing with neutral listing assessments"
                )
                await enrich_db.rollback()
                return 0
            except Exception:
                logger.exception(
                    "Job enrichment failed; ranking without new listing assessments"
                )
                await enrich_db.rollback()
                return 0

    company_assessed, job_assessed = await asyncio.gather(
        _enrich_companies(),
        _enrich_jobs(),
    )
    return (company_assessed + job_assessed) > 0


def _field(value: Any, name: str, default: Any = None) -> Any:
    if isinstance(value, dict):
        return value.get(name, default)
    return getattr(value, name, default)


def _optional_float(value: Any) -> float | None:
    if value is None:
        return None
    parsed = float(value)
    return None if math.isnan(parsed) else parsed


def _optional_text(value: Any) -> str | None:
    if value is None or (isinstance(value, float) and math.isnan(value)):
        return None
    return str(value)


def _catalog_count(result: Any) -> int:
    if isinstance(result, int):
        return result
    for name in (
        "jobs_persisted",
        "count",
        "persisted",
        "unique_jobs",
        "total",
    ):
        value = _field(result, name)
        if value is not None:
            return int(value)
    return 0


def _catalog_reports(result: Any) -> list[Any]:
    reports = _field(result, "reports", [])
    return list(reports or [])


def _as_datetime(value: Any, fallback: datetime) -> datetime:
    if isinstance(value, datetime):
        if value.tzinfo is None:
            return value.replace(tzinfo=UTC)
        return value
    if isinstance(value, str):
        try:
            parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
            return parsed if parsed.tzinfo else parsed.replace(tzinfo=UTC)
        except ValueError:
            pass
    return fallback


def _summarize_source_errors(reports: list[Any]) -> str | None:
    sources: dict[str, dict[str, Any]] = {}
    for report in reports:
        source = str(_field(report, "source", "source"))
        summary = sources.setdefault(source, {"completed": False, "errors": []})
        status = _field(report, "status", "success")
        if status not in {"partial", "failed", "error"}:
            summary["completed"] = True
            continue
        if status == "partial" and int(_field(report, "jobs_found", 0) or 0) > 0:
            summary["completed"] = True
            continue
        query = _field(report, "query")
        error = str(_field(report, "error_summary") or "source did not complete")
        label = f"{source} ({query})" if query else source
        summary["errors"].append(f"{label}: {error}")

    errors = [
        error
        for summary in sources.values()
        if not summary["completed"]
        for error in summary["errors"]
    ]
    if not errors:
        return None
    return "; ".join(errors)[:2000]


async def _persist_source_telemetry(
    db: AsyncSession,
    run_id: str,
    catalog_result: Any,
    fallback_started_at: datetime,
) -> list[Any]:
    reports = _catalog_reports(catalog_result)
    await db.execute(
        delete(RunSourceTelemetry).where(RunSourceTelemetry.run_id == run_id)
    )

    if not reports:
        now = _now()
        reports = [
            {
                "source": "catalog",
                "status": "success",
                "jobs_found": _catalog_count(catalog_result),
                "jobs_persisted": _catalog_count(catalog_result),
                "started_at": fallback_started_at,
                "finished_at": now,
                "duration_ms": int((now - fallback_started_at).total_seconds() * 1000),
            }
        ]

    for report in reports:
        finished_at = _as_datetime(_field(report, "finished_at"), _now())
        started_at = _as_datetime(_field(report, "started_at"), fallback_started_at)
        duration_ms = _field(report, "duration_ms")
        if duration_ms is None:
            duration_ms = max(0, int((finished_at - started_at).total_seconds() * 1000))
        db.add(
            RunSourceTelemetry(
                run_id=run_id,
                source=str(_field(report, "source", "unknown"))[:100],
                query=(
                    str(query)[:500] if (query := _field(report, "query")) else None
                ),
                location=(
                    str(location)[:255]
                    if (location := _field(report, "location"))
                    else None
                ),
                status=str(_field(report, "status", "success"))[:50],
                jobs_found=int(_field(report, "jobs_found", 0) or 0),
                jobs_persisted=int(_field(report, "jobs_persisted", 0) or 0),
                duration_ms=int(duration_ms),
                error_summary=(
                    str(error)[:2000]
                    if (error := _field(report, "error_summary"))
                    else None
                ),
                started_at=started_at,
                finished_at=finished_at,
            )
        )
    await db.commit()
    return reports


async def _call_score_jobs_for_user(
    *,
    db: AsyncSession,
    user_id: str,
    resume_text: str,
    distilled_text: str | None,
    resume_skills: list[str] | None,
    config_overrides: dict,
    low_memory: bool,
):
    params = inspect.signature(score_jobs_for_user).parameters
    kwargs: dict[str, Any] = {
        "db": db,
        "user_id": user_id,
        "resume_text": resume_text,
        "distilled_text": distilled_text,
        "resume_skills": resume_skills,
        "config_overrides": config_overrides,
    }
    if "low_memory" in params:
        kwargs["low_memory"] = low_memory
    return await score_jobs_for_user(**kwargs)


def _release_low_memory_resources() -> None:
    """Release child pools, vector slabs, and embedding models after a low-memory run."""
    try:
        from batch.ingest import shutdown_jobspy_pools

        shutdown_jobspy_pools()
    except Exception:
        logger.debug("Low-memory JobSpy pool cleanup skipped", exc_info=True)
    try:
        from batch.embedding_cache import clear_memory_cache

        clear_memory_cache()
    except Exception:
        logger.debug("Low-memory embedding cache cleanup skipped", exc_info=True)
    try:
        from domain.embeddings import unload_embedding_engine

        unload_embedding_engine()
    except Exception:
        logger.debug("Low-memory embedding engine unload skipped", exc_info=True)
    gc.collect()


async def _execute_claimed_run(
    run_id: str,
    user_id: str,
    owner: str,
    session_factory: async_sessionmaker,
) -> None:
    _load_run_dependencies()
    effective_low_memory = settings.is_low_memory_mode()

    heartbeat_task = asyncio.create_task(
        _heartbeat(run_id, owner, session_factory),
        name=f"signalrank-heartbeat-{run_id}",
    )
    try:
        async with session_factory() as db:
            await _update_progress(db, run_id, owner, "loading_profile", 5)

            run_row = (
                await db.execute(select(Run).where(Run.id == run_id))
            ).scalar_one_or_none()
            force_refresh = bool(getattr(run_row, "force_refresh", False))

            profile_result = await db.execute(
                select(Profile).where(Profile.user_id == user_id)
            )
            profile = profile_result.scalar_one_or_none()
            resume_text = profile.resume_text if profile else ""
            distilled_text = profile.distilled_text if profile else None
            resume_skills = (
                list(profile.skills)
                if profile and isinstance(profile.skills, list)
                else None
            )
            config_overrides = (
                deepcopy(profile.config_overrides or {}) if profile else {}
            )
            overrides = config_overrides
            roles = overrides.get("profile_intent", {}).get("roles")
            if not roles and profile:
                roles = profile.target_roles
                if roles:
                    overrides.setdefault("profile_intent", {})["roles"] = roles
            locations = overrides.get("scraping", {}).get("locations")
            if not locations and profile:
                locations = profile.preferred_locations
            if profile and profile.max_yoe is not None:
                overrides.setdefault("experience", {})["max_yoe"] = profile.max_yoe
            scraping_overrides = overrides.get("scraping", {})
            raw_hours_old = (
                scraping_overrides.get("hours_old")
                if isinstance(scraping_overrides, dict)
                else None
            )
            scan_hours_old = (
                int(raw_hours_old)
                if isinstance(raw_hours_old, (int, float))
                and not isinstance(raw_hours_old, bool)
                else None
            )
            deep_search = bool(overrides.get("deep_search", False)) or (
                scan_hours_old is not None and scan_hours_old >= 360
            )
            effective_low_memory = settings.is_low_memory_mode(
                overrides.get("low_memory_mode")
            )

            active_catalog_count = (
                await db.execute(
                    select(func.count())
                    .select_from(JobRaw)
                    .where(JobRaw.active.is_(True))
                )
            ).scalar() or 0

            results_version = 0
            job_count = 0
            strong_count = 0
            source_counts: dict[str, int] = {}
            ingestion_error: str | None = None
            source_error: str | None = None

            if active_catalog_count > 0:
                # Phase 1: Immediate rank on active catalog (<500ms) & publish via SSE
                await _update_progress(db, run_id, owner, "ranking_jobs", 20)
                ranked_df = await _call_score_jobs_for_user(
                    db=db,
                    user_id=user_id,
                    resume_text=resume_text,
                    distilled_text=distilled_text,
                    resume_skills=resume_skills,
                    config_overrides=config_overrides,
                    low_memory=effective_low_memory,
                )
                job_count, strong_count, source_counts = await _persist_ranked_results(
                    db, run_id, user_id, ranked_df
                )
                results_version = 1
                await _update_progress(
                    db,
                    run_id,
                    owner,
                    "phase1_ready",
                    50,
                    phase="phase1_ready",
                    event_name="phase1_ready",
                    job_count=job_count,
                    strong_count=strong_count,
                    source_counts=source_counts,
                    results_ready=True,
                    results_version=results_version,
                )

                # Phase 2: Refresh stale/forced sources (query cache skips fresh ones)
                await _update_progress(
                    db,
                    run_id,
                    owner,
                    "discovering_jobs",
                    60,
                    phase="phase2_enriching",
                    job_count=job_count,
                    strong_count=strong_count,
                    source_counts=source_counts,
                    results_ready=True,
                    results_version=results_version,
                )
                catalog_result, ingestion_error, ingest_started_at = (
                    await _run_catalog_refresh(
                        db,
                        roles=roles,
                        locations=locations,
                        force_refresh=force_refresh,
                        deep_search=deep_search,
                        hours_old=scan_hours_old,
                        low_memory=effective_low_memory,
                    )
                )
                reports = await _persist_source_telemetry(
                    db, run_id, catalog_result, ingest_started_at
                )
                source_error = _summarize_source_errors(reports)

                net_new = _field(catalog_result, "net_new_jobs", None)
                ingest_changed = (
                    int(net_new) > 0
                    if net_new is not None
                    else _catalog_count(catalog_result) > 0
                )
                if ingest_changed:
                    await _update_progress(
                        db,
                        run_id,
                        owner,
                        "reranking_jobs",
                        72,
                        phase="phase2_enriching",
                        job_count=job_count,
                        strong_count=strong_count,
                        source_counts=source_counts,
                        results_ready=True,
                        results_version=results_version,
                    )
                    ranked_df = await _call_score_jobs_for_user(
                        db=db,
                        user_id=user_id,
                        resume_text=resume_text,
                        distilled_text=distilled_text,
                        resume_skills=resume_skills,
                        config_overrides=config_overrides,
                        low_memory=effective_low_memory,
                    )
                    (
                        job_count,
                        strong_count,
                        source_counts,
                    ) = await _persist_ranked_results(db, run_id, user_id, ranked_df)
                    results_version += 1
                    await _update_progress(
                        db,
                        run_id,
                        owner,
                        "saving_results",
                        78,
                        phase="phase2_enriching",
                        event_name="results_updated",
                        job_count=job_count,
                        strong_count=strong_count,
                        source_counts=source_counts,
                        results_ready=True,
                        results_version=results_version,
                    )
            else:
                # Cold start (empty catalog): parallel ingest + pre-embed -> Phase 1 rank
                # BEFORE LLM enrichment so first results arrive rapidly.
                await _update_progress(db, run_id, owner, "discovering_jobs", 15)
                catalog_result, ingestion_error, ingest_started_at = (
                    await _run_catalog_refresh(
                        db,
                        roles=roles,
                        locations=locations,
                        force_refresh=force_refresh,
                        deep_search=deep_search,
                        hours_old=scan_hours_old,
                        low_memory=effective_low_memory,
                    )
                )
                reports = await _persist_source_telemetry(
                    db, run_id, catalog_result, ingest_started_at
                )
                source_error = _summarize_source_errors(reports)

                await _update_progress(db, run_id, owner, "ranking_jobs", 55)
                ranked_df = await _call_score_jobs_for_user(
                    db=db,
                    user_id=user_id,
                    resume_text=resume_text,
                    distilled_text=distilled_text,
                    resume_skills=resume_skills,
                    config_overrides=config_overrides,
                    low_memory=effective_low_memory,
                )
                job_count, strong_count, source_counts = await _persist_ranked_results(
                    db, run_id, user_id, ranked_df
                )
                results_version = 1
                await _update_progress(
                    db,
                    run_id,
                    owner,
                    "phase1_ready",
                    75,
                    phase="phase1_ready",
                    event_name="phase1_ready",
                    job_count=job_count,
                    strong_count=strong_count,
                    source_counts=source_counts,
                    results_ready=True,
                    results_version=results_version,
                )

            # Phase 2 LLM Enrichment (off critical path, concurrent, expanded unique
            # uncached companies across viable ranked pool + top 50 jobs)
            company_aliases = _configured_company_aliases()
            fresh_assessed = await _load_fresh_assessed_company_canonicals(
                db, ranked_df, company_aliases
            )
            company_cap = (
                max(
                    settings.desktop_company_enrichment_limit,
                    DESKTOP_COMPANY_ENRICHMENT_MIN_CAP,
                )
                if is_desktop_mode()
                else COMPANY_ENRICHMENT_MAX_UNIQUE
            )
            top_job_ids, top_companies = _extract_enrichment_targets(
                ranked_df,
                limit=ENRICHMENT_TOP_CANDIDATES,
                company_limit=company_cap,
                fresh_assessed_canonicals=fresh_assessed,
                aliases=company_aliases,
            )
            if top_job_ids or top_companies:
                await _update_progress(
                    db,
                    run_id,
                    owner,
                    "assessing_enrichment",
                    82,
                    phase="phase2_enriching",
                    job_count=job_count,
                    strong_count=strong_count,
                    source_counts=source_counts,
                    results_ready=True,
                    results_version=results_version,
                )
                enrichment_changed = await _run_concurrent_enrichment(
                    session_factory,
                    top_job_ids=top_job_ids,
                    top_companies=top_companies,
                )
                if enrichment_changed:
                    await _update_progress(
                        db,
                        run_id,
                        owner,
                        "reranking_jobs",
                        92,
                        phase="phase2_enriching",
                        job_count=job_count,
                        strong_count=strong_count,
                        source_counts=source_counts,
                        results_ready=True,
                        results_version=results_version,
                    )
                    ranked_df = await _call_score_jobs_for_user(
                        db=db,
                        user_id=user_id,
                        resume_text=resume_text,
                        distilled_text=distilled_text,
                        resume_skills=resume_skills,
                        config_overrides=config_overrides,
                        low_memory=effective_low_memory,
                    )
                    (
                        job_count,
                        strong_count,
                        source_counts,
                    ) = await _persist_ranked_results(db, run_id, user_id, ranked_df)
                    results_version += 1
                    await _update_progress(
                        db,
                        run_id,
                        owner,
                        "saving_results",
                        96,
                        phase="phase2_enriching",
                        event_name="results_updated",
                        job_count=job_count,
                        strong_count=strong_count,
                        source_counts=source_counts,
                        results_ready=True,
                        results_version=results_version,
                    )

            status = "partial" if ingestion_error or source_error else "success"
            error_summary = source_error or ingestion_error
            finished_at = _now()
            final_values: dict[str, Any] = {
                "status": status,
                "stage": "complete",
                "progress": 100,
                "finished_at": finished_at,
                "job_count": job_count,
                "error_summary": error_summary,
                "lease_owner": None,
                "lease_expires_at": None,
            }
            if hasattr(Run, "phase"):
                final_values["phase"] = "complete"
            if hasattr(Run, "strong_count"):
                final_values["strong_count"] = strong_count
            if hasattr(Run, "source_counts_json"):
                final_values["source_counts_json"] = source_counts

            await db.execute(
                update(Run)
                .where(Run.id == run_id, Run.lease_owner == owner)
                .values(**final_values)
            )
            await db.commit()
            publish_run_event(
                run_id,
                "complete",
                build_run_event_payload(
                    run_id=run_id,
                    status=status,
                    stage="complete",
                    phase="complete",
                    progress=100,
                    job_count=job_count,
                    strong_count=strong_count,
                    source_counts=source_counts,
                    results_ready=True,
                    results_version=results_version,
                    error_summary=error_summary,
                    finished_at=finished_at,
                ),
            )
            logger.info(
                "Run %s completed with status %s: %d results (strong=%d)",
                run_id,
                status,
                job_count,
                strong_count,
            )
    except asyncio.CancelledError:
        raise
    except Exception as exc:
        logger.exception("Run %s failed", run_id)
        finished_at = _now()
        error_text = f"{type(exc).__name__}: {exc}"[:2000]
        fail_values: dict[str, Any] = {
            "status": "failed",
            "stage": "failed",
            "progress": 100,
            "error_summary": error_text,
            "finished_at": finished_at,
            "lease_owner": None,
            "lease_expires_at": None,
        }
        if hasattr(Run, "phase"):
            fail_values["phase"] = "complete"
        async with session_factory() as db:
            await db.execute(
                update(Run)
                .where(Run.id == run_id, Run.lease_owner == owner)
                .values(**fail_values)
            )
            await db.commit()
        publish_run_event(
            run_id,
            "complete",
            build_run_event_payload(
                run_id=run_id,
                status="failed",
                stage="failed",
                phase="complete",
                progress=100,
                error_summary=error_text,
                finished_at=finished_at,
            ),
        )
    finally:
        heartbeat_task.cancel()
        try:
            await heartbeat_task
        except asyncio.CancelledError:
            pass
        if effective_low_memory:
            _release_low_memory_resources()


async def process_run(
    run_id: str,
    user_id: str,
    session_factory: async_sessionmaker,
) -> None:
    owner = _worker_id()
    claimed = await _claim_run(run_id, session_factory, owner)
    if claimed is None:
        return
    _, claimed_user_id = claimed
    if claimed_user_id != user_id:
        logger.warning("Run %s user mismatch; processing persisted owner", run_id)
    await _execute_claimed_run(run_id, claimed_user_id, owner, session_factory)


async def worker_loop(session_factory: async_sessionmaker) -> None:
    queue = get_queue()
    owner = _worker_id()
    poll_seconds = DESKTOP_POLL_SECONDS if is_desktop_mode() else POLL_SECONDS
    logger.info("Durable background worker started as %s", owner)
    while True:
        try:
            claimed = await _claim_next_run(session_factory, owner)
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("Worker %s could not claim a run", owner)
            await asyncio.sleep(poll_seconds)
            continue
        if claimed is not None:
            run_id, user_id = claimed
            await _execute_claimed_run(run_id, user_id, owner, session_factory)
            continue

        try:
            await asyncio.wait_for(queue.get(), timeout=poll_seconds)
        except TimeoutError:
            continue
        else:
            queue.task_done()
