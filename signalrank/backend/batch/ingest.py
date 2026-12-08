import asyncio
import atexit
import concurrent.futures
import html
import inspect
import logging
import multiprocessing
import os
import re
import signal
import threading
import time as time_module
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, date, datetime, time, timedelta, timezone
from queue import Empty, Queue
from threading import Thread
from time import perf_counter
from typing import Any
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

import httpx
import pandas as pd
from api.models import JobRaw
from batch.sources.amazon_jobs import (
    AMAZON_CACHE_LOCATION,
    AMAZON_CACHE_QUERY,
    AMAZON_CACHE_SOURCE,
    DEFAULT_AMAZON_INTERACTIVE_MAX_JOBS,
    amazon_cache_key,
    fetch_amazon_jobs,
)
from batch.sources.ats_direct import (
    ATS_CACHE_TTL_SECONDS,
    ATS_NEGATIVE_CACHE_TTL_SECONDS,
    ATS_PROVIDERS,
    DEFAULT_DEEP_ATS_TIMEOUT_SECONDS,
    DEFAULT_INTERACTIVE_ATS_TIMEOUT_SECONDS,
    CompanyBoard,
    ats_cache_key,
    fetch_ats_direct_jobs,
    load_company_boards,
)
from jobspy import scrape_jobs
from llm.company_reputation import canonicalize_company_name
from sqlalchemy import func, select
from sqlalchemy.dialects.postgresql import insert as postgresql_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.ext.asyncio import AsyncSession

logger = logging.getLogger(__name__)

REMOTIVE_URL = "https://remotive.com/api/remote-jobs"
HIMALAYAS_URL = "https://himalayas.app/jobs/api"
JOBICY_URL = "https://jobicy.com/api/v2/remote-jobs"
_HTML_TAG = re.compile(r"<[^>]+>")
_TRACKING_QUERY_KEYS = {
    "fbclid",
    "gclid",
    "ref",
    "referrer",
    "source",
    "trk",
}
_SENIORITY_PREFIX = re.compile(
    r"^(?:junior|jr\.?|senior|sr\.?|staff|principal|lead|head)\s+", re.IGNORECASE
)
JOBSPY_INTER_QUERY_DELAY = 3.0
JOBSPY_LINKEDIN_INTER_QUERY_DELAY = 2.0
JOBSPY_RETRY_BACKOFF = 2.0
JOBSPY_MAX_ATTEMPTS = 2
JOBSPY_REQUEST_TIMEOUT_SECONDS = 20.0
JOBSPY_REFRESH_TIMEOUT_SECONDS = 90.0
DEFAULT_SCAN_HOURS_OLD = 72
DEEP_SEARCH_HOURS_OLD = 360
DEFAULT_RESULTS_WANTED = 150
DEEP_SEARCH_RESULTS_WANTED = 300
DEEP_SEARCH_REFRESH_TIMEOUT_SECONDS = 180.0
DEFAULT_MAX_QUERIES = 8
DEEP_SEARCH_MAX_QUERIES = 10
FREE_SOURCE_MAX_QUERIES = 5
ATS_INTERACTIVE_MAX_BOARDS = 45
ATS_CACHE_SOURCES = frozenset(
    (*(f"ats:{provider}" for provider in ATS_PROVIDERS), AMAZON_CACHE_SOURCE)
)
SOURCE_QUERY_CACHE_TTL_SECONDS = 45 * 60


def resolve_scan_budget(
    deep_search: bool = False, hours_old: int | None = None
) -> tuple[int, int, float]:
    """Return (hours_old, results_wanted, refresh_timeout_seconds) for normal vs 15-day deep search."""
    is_deep = bool(deep_search) or (
        hours_old is not None and hours_old >= DEEP_SEARCH_HOURS_OLD
    )
    if is_deep:
        effective_hours_old = (
            int(hours_old)
            if hours_old is not None and hours_old >= DEEP_SEARCH_HOURS_OLD
            else DEEP_SEARCH_HOURS_OLD
        )
        return (
            effective_hours_old,
            DEEP_SEARCH_RESULTS_WANTED,
            DEEP_SEARCH_REFRESH_TIMEOUT_SECONDS,
        )
    effective_hours_old = (
        int(hours_old)
        if hours_old is not None and hours_old > 0
        else DEFAULT_SCAN_HOURS_OLD
    )
    return (
        effective_hours_old,
        DEFAULT_RESULTS_WANTED,
        JOBSPY_REFRESH_TIMEOUT_SECONDS,
    )
UPSERT_BATCH_SIZE = 100
_JOB_FIELD_LIMITS = {
    "title": 500,
    "company": 255,
    "canonical_company": 255,
    "location": 255,
    "site": 100,
}
_BASE_JOB_RAW_COLUMNS = (
    "job_url",
    "title",
    "company",
    "description",
    "location",
    "site",
    "date_posted",
)


@dataclass(frozen=True)
class SearchRequest:
    query: str
    location: str


@dataclass(frozen=True)
class SourceReport:
    source: str
    query: str | None
    location: str | None
    status: str
    jobs_found: int
    duration_ms: int
    error_summary: str | None = None
    job_urls: tuple[str, ...] = ()

    @property
    def jobs_persisted(self) -> int:
        return self.jobs_found


@dataclass(frozen=True)
class IngestResult:
    jobs_discovered: int
    jobs_persisted: int
    reports: tuple[SourceReport, ...]
    net_new_jobs: int = 0
    all_cached: bool = False
    jobs_preembedded: int = 0

    def __int__(self) -> int:
        return self.jobs_persisted


def _canonicalize_url(value: Any) -> str:
    raw = str(value or "").strip()
    if not raw:
        return ""
    try:
        parts = urlsplit(raw)
    except ValueError:
        return raw
    query = [
        (key, value)
        for key, value in parse_qsl(parts.query, keep_blank_values=True)
        if not key.lower().startswith("utm_")
        and key.lower() not in _TRACKING_QUERY_KEYS
    ]
    return urlunsplit(
        (
            parts.scheme.lower(),
            parts.netloc.lower(),
            parts.path.rstrip("/"),
            urlencode(query),
            "",
        )
    )


def _plain_text(value: Any) -> str:
    text = html.unescape(_HTML_TAG.sub(" ", str(value or "")))
    return re.sub(r"\s+", " ", text).strip()


def _parse_posted(value: Any) -> datetime | None:
    if isinstance(value, date) and not isinstance(value, datetime):
        return datetime.combine(value, time.min, tzinfo=timezone.utc)
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    if not value:
        return None
    if isinstance(value, (int, float)) or str(value).strip().isdigit():
        try:
            timestamp = float(value)
            if timestamp > 1_000_000_000_000:
                timestamp /= 1000
            return datetime.fromtimestamp(timestamp, tz=timezone.utc)
        except (OverflowError, TypeError, ValueError):
            return None
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        logger.warning("Invalid publication date: %s", value)
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def normalize_remotive_job(job: dict) -> dict | None:
    url = _canonicalize_url(job.get("url"))
    title = str(job.get("title") or "").strip()
    if not url or not title:
        return None
    return {
        "job_url": url,
        "title": title,
        "company": str(job.get("company_name") or "").strip() or None,
        "description": _plain_text(job.get("description")) or None,
        "location": str(job.get("candidate_required_location") or "Remote").strip(),
        "site": "remotive",
        "date_posted": _parse_posted(job.get("publication_date")),
    }


def normalize_himalayas_job(job: dict) -> dict | None:
    url = _canonicalize_url(job.get("applicationLink") or job.get("guid"))
    title = str(job.get("title") or "").strip()
    if not url or not title:
        return None
    restrictions = job.get("locationRestrictions") or []
    location = ", ".join(str(item) for item in restrictions if item) or "Remote"
    return {
        "job_url": url,
        "title": title,
        "company": str(job.get("companyName") or "").strip() or None,
        "description": _plain_text(job.get("description") or job.get("excerpt"))
        or None,
        "location": location,
        "site": "himalayas",
        "date_posted": _parse_posted(job.get("pubDate")),
    }


def normalize_jobicy_job(job: dict) -> dict | None:
    url = _canonicalize_url(job.get("url"))
    title = str(job.get("jobTitle") or "").strip()
    if not url or not title:
        return None
    return {
        "job_url": url,
        "title": title,
        "company": str(job.get("companyName") or "").strip() or None,
        "description": _plain_text(job.get("jobDescription") or job.get("jobExcerpt"))
        or None,
        "location": str(job.get("jobGeo") or "Remote").strip(),
        "site": "jobicy",
        "date_posted": _parse_posted(job.get("pubDate")),
    }


def _clean(value: Any) -> str | None:
    if value is None or (not isinstance(value, (list, dict)) and pd.isna(value)):
        return None
    text = str(value).strip()
    return text or None


def _load_company_aliases() -> dict[str, str]:
    try:
        from batch.context import load_base_config

        cfg = load_base_config()
        aliases = (cfg.get("company_scoring") or {}).get("aliases") or {}
        if isinstance(aliases, Mapping):
            return {
                str(k): str(v)
                for k, v in aliases.items()
                if isinstance(k, str) and isinstance(v, str)
            }
    except Exception:
        logger.debug("Could not load company aliases from base.yaml", exc_info=True)
    return {}


def _job_raw_has_canonical_company() -> bool:
    table = getattr(JobRaw, "__table__", None)
    if table is not None and hasattr(table, "columns"):
        return "canonical_company" in table.columns
    return hasattr(JobRaw, "canonical_company")


def _fit_storage_fields(job: dict) -> dict:
    fitted = dict(job)
    for field, limit in _JOB_FIELD_LIMITS.items():
        value = fitted.get(field)
        if value is not None:
            fitted[field] = str(value)[:limit]
    return fitted


def _prepare_db_row(
    job: dict,
    *,
    aliases: Mapping[str, str],
    include_canonical_company: bool,
) -> dict:
    fitted = _fit_storage_fields(job)
    row = {col: fitted.get(col) for col in _BASE_JOB_RAW_COLUMNS}
    if include_canonical_company:
        canonical = fitted.get("canonical_company")
        if not canonical:
            company = fitted.get("company")
            canonical = (
                canonicalize_company_name(company, aliases)
                if isinstance(company, str) and company.strip()
                else None
            )
        row["canonical_company"] = (
            str(canonical)[: _JOB_FIELD_LIMITS["canonical_company"]]
            if canonical
            else None
        )
    return row


def normalize_jobspy_job(job: dict) -> dict | None:
    url = _canonicalize_url(
        _clean(job.get("job_url_direct")) or _clean(job.get("job_url"))
    )
    title = _clean(job.get("title"))
    if not url or not title:
        return None
    return {
        "job_url": url,
        "title": title,
        "company": _clean(job.get("company")),
        "description": _clean(job.get("description")),
        "location": _clean(job.get("location")),
        "site": _clean(job.get("site")) or "jobspy",
        "date_posted": _parse_posted(job.get("date_posted")),
    }


def expand_role_queries(
    roles: list[str] | None, max_queries: int = DEFAULT_MAX_QUERIES
) -> list[str]:
    candidates: list[str] = []
    for role in roles or []:
        for value in re.split(r"[,;\n]+", str(role)):
            cleaned = re.sub(r"\s+", " ", value.replace("/", " ")).strip()
            if not cleaned:
                continue
            candidates.append(cleaned)
            without_seniority = _SENIORITY_PREFIX.sub("", cleaned).strip()
            if without_seniority and without_seniority != cleaned:
                candidates.append(without_seniority)

    unique: list[str] = []
    seen: set[str] = set()
    for query in candidates:
        key = query.casefold()
        if key not in seen:
            unique.append(query)
            seen.add(key)
        if len(unique) >= max(1, max_queries):
            break
    return unique


def _normalize_location_lane(location: str) -> str | None:
    value = re.sub(r"\s+", " ", str(location or "")).strip()
    lower = value.casefold()
    if not value or lower in {"open to relocation", "open relocation"}:
        return None
    if lower in {"remote", "remote only", "worldwide"}:
        return "Remote"
    if lower in {"any india", "india", "anywhere in india"}:
        return "India"
    if lower in {"bangalore", "bengaluru"}:
        return "Bengaluru, India"
    if lower in {"delhi/ncr", "delhi ncr", "ncr"}:
        return "Delhi NCR, India"
    if "," not in value and lower in {"hyderabad", "mumbai", "pune", "chennai"}:
        return f"{value}, India"
    return value


def build_query_plan(
    roles: list[str] | None,
    locations: list[str] | None = None,
    default_location: str = "India",
    max_queries: int = DEFAULT_MAX_QUERIES,
) -> list[SearchRequest]:
    queries = expand_role_queries(roles, max_queries=max_queries)
    lanes: list[str] = []
    for value in locations or [default_location]:
        lane = _normalize_location_lane(value)
        if lane and lane.casefold() not in {item.casefold() for item in lanes}:
            lanes.append(lane)
    if not lanes:
        lanes.append(default_location)

    return [
        SearchRequest(query=query, location=lanes[index % len(lanes)])
        for index, query in enumerate(queries)
    ]


def _scrape_jobspy_worker(kwargs: dict[str, Any]) -> pd.DataFrame:
    return scrape_jobs(**kwargs)


class _SiteWorkerPool:
    """Persistent single-process worker pool for one JobSpy site lane.

    Keeping one persistent spawned worker per site (2 total: indeed + linkedin)
    avoids paying Python interpreter + pandas/jobspy import overhead on every
    query, while allowing a timed-out worker on one site to be recycled without
    interrupting the other site lane.
    """

    def __init__(self, site: str) -> None:
        self.site = site
        self._lock = threading.Lock()
        self._executor: concurrent.futures.ProcessPoolExecutor | None = None

    def _ensure_executor(self) -> concurrent.futures.ProcessPoolExecutor:
        if self._executor is None:
            context = multiprocessing.get_context("spawn")
            self._executor = concurrent.futures.ProcessPoolExecutor(
                max_workers=1,
                mp_context=context,
            )
        return self._executor

    def _recycle(self) -> None:
        executor = self._executor
        self._executor = None
        if executor is None:
            return
        processes = list((getattr(executor, "_processes", None) or {}).values())
        for proc in processes:
            try:
                if proc.is_alive():
                    proc.terminate()
            except Exception:
                pass
        for proc in processes:
            try:
                proc.join(timeout=1)
                if proc.is_alive():
                    if hasattr(proc, "kill"):
                        proc.kill()
                        proc.join(timeout=1)
                    if proc.is_alive() and getattr(proc, "pid", None):
                        try:
                            os.kill(int(proc.pid), getattr(signal, "SIGKILL", signal.SIGTERM))
                        except OSError:
                            pass
                        proc.join(timeout=0.5)
                if hasattr(proc, "close") and not proc.is_alive():
                    proc.close()
            except Exception:
                pass
        try:
            executor.shutdown(wait=False, cancel_futures=True)
        except Exception:
            pass

    def run(self, kwargs: dict[str, Any], timeout_seconds: float) -> pd.DataFrame:
        with self._lock:
            executor = self._ensure_executor()
            future = executor.submit(_scrape_jobspy_worker, kwargs)
            try:
                payload = future.result(timeout=max(0.0, timeout_seconds))
            except concurrent.futures.TimeoutError as exc:
                future.cancel()
                self._recycle()
                raise TimeoutError(
                    f"JobSpy request exceeded {max(0.0, timeout_seconds):.1f} seconds"
                ) from exc
            except concurrent.futures.process.BrokenProcessPool as exc:
                self._recycle()
                raise RuntimeError(
                    f"JobSpy {self.site} worker crashed: {exc}"
                ) from exc
            if not isinstance(payload, pd.DataFrame):
                raise TypeError("JobSpy request returned no dataframe")
            return payload

    def shutdown(self) -> None:
        with self._lock:
            self._recycle()


_SITE_POOLS_LOCK = threading.Lock()
_SITE_POOLS: dict[str, _SiteWorkerPool] = {}


def _get_site_pool(site: str) -> _SiteWorkerPool:
    key = site.strip().lower() or "default"
    with _SITE_POOLS_LOCK:
        pool = _SITE_POOLS.get(key)
        if pool is None:
            pool = _SiteWorkerPool(key)
            _SITE_POOLS[key] = pool
        return pool


def shutdown_jobspy_pools() -> None:
    with _SITE_POOLS_LOCK:
        pools = list(_SITE_POOLS.values())
        _SITE_POOLS.clear()
    for pool in pools:
        pool.shutdown()


atexit.register(shutdown_jobspy_pools)


def _scrape_jobspy_with_thread_timeout(
    *, timeout_seconds: float, **kwargs: Any
) -> pd.DataFrame:
    result: Queue[tuple[pd.DataFrame | None, Exception | None]] = Queue(maxsize=1)

    def invoke() -> None:
        try:
            result.put((scrape_jobs(**kwargs), None))
        except Exception as exc:
            result.put((None, exc))

    thread = Thread(target=invoke, daemon=True)
    thread.start()
    thread.join(timeout=max(0.0, timeout_seconds))
    if thread.is_alive():
        raise TimeoutError(
            f"JobSpy request exceeded {max(0.0, timeout_seconds):.1f} seconds"
        )
    try:
        frame, error = result.get_nowait()
    except Empty as exc:
        raise RuntimeError("JobSpy request ended without a result") from exc
    if error is not None:
        raise error
    if frame is None:
        raise RuntimeError("JobSpy request returned no dataframe")
    return frame


def _scrape_jobspy_with_timeout(
    *, timeout_seconds: float, site_lane: str | None = None, **kwargs: Any
) -> pd.DataFrame:
    if getattr(scrape_jobs, "__module__", "") != "jobspy":
        return _scrape_jobspy_with_thread_timeout(
            timeout_seconds=timeout_seconds, **kwargs
        )
    lane = site_lane
    if not lane:
        site_names = kwargs.get("site_name")
        if isinstance(site_names, list) and site_names:
            lane = str(site_names[0])
        else:
            lane = "default"
    return _get_site_pool(lane).run(kwargs, timeout_seconds)


def _scrape_site_lane(
    site: str,
    requests: list[SearchRequest],
    *,
    sleep_fn: Callable[[float], None],
    max_attempts: int,
    request_timeout_seconds: float,
    deadline: float,
    results_wanted: int = DEFAULT_RESULTS_WANTED,
    hours_old: int = DEFAULT_SCAN_HOURS_OLD,
) -> tuple[list[dict], list[SourceReport]]:
    rows: list[dict] = []
    reports: list[SourceReport] = []
    inter_query_delay = (
        JOBSPY_INTER_QUERY_DELAY
        if site == "indeed"
        else JOBSPY_LINKEDIN_INTER_QUERY_DELAY
    )
    for index, request in enumerate(requests):
        if index > 0 and inter_query_delay > 0:
            remaining = deadline - perf_counter()
            if remaining > 0:
                sleep_fn(min(inter_query_delay, remaining))
        started = perf_counter()
        found: list[dict] = []
        error = None
        for attempt in range(max(1, max_attempts)):
            remaining = deadline - perf_counter()
            if remaining <= 0:
                error = "JobSpy refresh time budget exceeded"
                break
            try:
                frame = _scrape_jobspy_with_timeout(
                    timeout_seconds=min(request_timeout_seconds, remaining),
                    site_lane=site,
                    site_name=[site],
                    search_term=request.query,
                    location=request.location,
                    country_indeed="India",
                    results_wanted=results_wanted,
                    hours_old=hours_old,
                )
                normalized = [
                    normalize_jobspy_job(job) for job in frame.to_dict("records")
                ]
                found = [job for job in normalized if job]
                error = None
                break
            except Exception as exc:
                error = str(exc)[:500]
                if attempt + 1 < max_attempts:
                    remaining = deadline - perf_counter()
                    if remaining <= 0:
                        break
                    sleep_fn(
                        min(
                            JOBSPY_RETRY_BACKOFF * (attempt + 1),
                            remaining,
                        )
                    )
                else:
                    logger.exception(
                        "JobSpy %s query failed after %d attempts: %s",
                        site,
                        max_attempts,
                        request.query,
                    )
        rows.extend(found)
        status = "success" if found else ("error" if error else "empty")
        reports.append(
            SourceReport(
                source=site,
                query=request.query,
                location=request.location,
                status=status,
                jobs_found=len(found),
                duration_ms=round((perf_counter() - started) * 1000),
                error_summary=error,
                job_urls=tuple(job["job_url"] for job in found),
            )
        )
    return rows, reports


def scrape_jobspy_jobs(
    plan: list[SearchRequest],
    sleep_fn: Callable[[float], None] = time_module.sleep,
    max_attempts: int = JOBSPY_MAX_ATTEMPTS,
    request_timeout_seconds: float = JOBSPY_REQUEST_TIMEOUT_SECONDS,
    refresh_timeout_seconds: float = JOBSPY_REFRESH_TIMEOUT_SECONDS,
    site_plans: dict[str, list[SearchRequest]] | None = None,
    results_wanted: int = DEFAULT_RESULTS_WANTED,
    hours_old: int = DEFAULT_SCAN_HOURS_OLD,
) -> tuple[list[dict], list[SourceReport]]:
    sites = ("indeed",)
    plans_by_site = (
        {site: list(site_plans.get(site, ())) for site in sites}
        if site_plans is not None
        else {site: list(plan) for site in sites}
    )
    active_sites = [site for site in sites if plans_by_site[site]]
    if not active_sites:
        return [], []

    deadline = perf_counter() + max(0.0, refresh_timeout_seconds)
    lane_results: dict[str, tuple[list[dict], list[SourceReport]]] = {}

    if len(active_sites) == 1:
        site = active_sites[0]
        lane_results[site] = _scrape_site_lane(
            site,
            plans_by_site[site],
            sleep_fn=sleep_fn,
            max_attempts=max_attempts,
            request_timeout_seconds=request_timeout_seconds,
            deadline=deadline,
            results_wanted=results_wanted,
            hours_old=hours_old,
        )
    else:
        with concurrent.futures.ThreadPoolExecutor(
            max_workers=len(active_sites)
        ) as pool:
            futures = {
                site: pool.submit(
                    _scrape_site_lane,
                    site,
                    plans_by_site[site],
                    sleep_fn=sleep_fn,
                    max_attempts=max_attempts,
                    request_timeout_seconds=request_timeout_seconds,
                    deadline=deadline,
                    results_wanted=results_wanted,
                    hours_old=hours_old,
                )
                for site in active_sites
            }
            for site in active_sites:
                lane_results[site] = futures[site].result()

    rows: list[dict] = []
    reports: list[SourceReport] = []
    # Reassemble deterministically per query index (indeed, then linkedin)
    max_len = max(
        (len(lane_results[site][1]) for site in active_sites),
        default=0,
    )
    for site in active_sites:
        rows.extend(lane_results[site][0])
    for idx in range(max_len):
        for site in active_sites:
            site_reports = lane_results[site][1]
            if idx < len(site_reports):
                reports.append(site_reports[idx])
    return rows, reports


async def _fetch_api(
    client: httpx.AsyncClient,
    source: str,
    url: str,
    params: dict,
    query: str | None,
    normalizer: Callable[[dict], dict | None],
) -> tuple[list[dict], SourceReport]:
    started = perf_counter()
    try:
        response = await client.get(url, params=params)
        response.raise_for_status()
        payload = response.json()
        raw_jobs = payload.get("jobs", [])
        rows = [normalizer(job) for job in raw_jobs]
        found = [row for row in rows if row]
        status = "success" if found else "empty"
        error = None
    except Exception as exc:
        logger.exception("%s refresh failed for query %r", source, query)
        found = []
        status = "error"
        error = str(exc)[:500]
    return found, SourceReport(
        source=source,
        query=query,
        location="Remote",
        status=status,
        jobs_found=len(found),
        duration_ms=round((perf_counter() - started) * 1000),
        error_summary=error,
        job_urls=tuple(job["job_url"] for job in found),
    )


def _cache_key(
    source: str, query: str | None, location: str | None
) -> tuple[str, str, str]:
    return (
        source.strip().casefold()[:100],
        " ".join(str(query or "").split()).casefold()[:500],
        " ".join(str(location or "").split()).casefold()[:255],
    )


def _as_utc(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value.replace(tzinfo=UTC)
    return value.astimezone(UTC)


async def _load_fresh_query_cache(
    db: AsyncSession,
    sources: set[str],
    ttl_seconds: int,
    *,
    negative_ttl_seconds: int = 0,
) -> dict[tuple[str, str, str], Any]:
    if not sources or (ttl_seconds <= 0 and negative_ttl_seconds <= 0):
        return {}
    try:
        from api.models import SourceQueryCache
    except ImportError:
        return {}
    now = datetime.now(UTC)
    positive_cutoff = now - timedelta(seconds=ttl_seconds) if ttl_seconds > 0 else None
    negative_cutoff = (
        now - timedelta(seconds=negative_ttl_seconds)
        if negative_ttl_seconds > 0
        else None
    )
    try:
        result = await db.execute(
            select(SourceQueryCache).where(SourceQueryCache.source.in_(sources))
        )
        rows = result.scalars().all()
    except Exception:
        return {}
    fresh: dict[tuple[str, str, str], Any] = {}
    for row in rows:
        fetched = _as_utc(row.last_fetched_at)
        if row.status in {"success", "empty", "ok"}:
            if positive_cutoff is not None and fetched >= positive_cutoff:
                fresh[(row.source, row.query_norm, row.location_norm)] = row
        elif row.status == "error":
            if negative_cutoff is not None and fetched >= negative_cutoff:
                fresh[(row.source, row.query_norm, row.location_norm)] = row
    return fresh


async def _update_query_cache(
    db: AsyncSession,
    reports: Sequence[SourceReport],
    fetched_at: datetime,
) -> None:
    try:
        from api.models import SourceQueryCache
    except ImportError:
        return
    entries: dict[tuple[str, str, str], dict[str, Any]] = {}
    for report in reports:
        is_positive = report.status in {"success", "empty", "ok"}
        is_ats_negative = (
            report.status == "error"
            and str(report.source or "").strip().casefold().startswith("ats:")
        )
        if not is_positive and not is_ats_negative:
            continue
        key = _cache_key(report.source, report.query, report.location)
        entries[key] = {
            "source": key[0],
            "query_norm": key[1],
            "location_norm": key[2],
            "last_fetched_at": fetched_at,
            "status": report.status,
            "jobs_found": int(report.jobs_found or 0) if is_positive else 0,
        }
    if not entries:
        return
    insert_fn = (
        sqlite_insert if db.get_bind().dialect.name == "sqlite" else postgresql_insert
    )
    rows = list(entries.values())
    try:
        for start in range(0, len(rows), UPSERT_BATCH_SIZE):
            chunk = rows[start : start + UPSERT_BATCH_SIZE]
            statement = insert_fn(SourceQueryCache).values(chunk)
            statement = statement.on_conflict_do_update(
                index_elements=[
                    SourceQueryCache.source,
                    SourceQueryCache.query_norm,
                    SourceQueryCache.location_norm,
                ],
                set_={
                    "last_fetched_at": statement.excluded.last_fetched_at,
                    "status": statement.excluded.status,
                    "jobs_found": statement.excluded.jobs_found,
                },
            )
            await db.execute(statement)
    except Exception:
        logger.debug("Skipping source_query_cache update", exc_info=True)


async def _fetch_free_sources(
    queries: list[str],
    *,
    skip_keys: set[tuple[str, str, str]] | None = None,
    hours_old: int = DEFAULT_SCAN_HOURS_OLD,
    deep_search: bool = False,
) -> tuple[list[dict], list[SourceReport]]:
    del hours_old  # Store date_posted faithfully; recency filtering happens at query/ranking time.
    skipped = skip_keys or set()
    remotive_limit = 500 if deep_search else 300
    remote_query_limit = 150 if deep_search else 100
    tasks: list[Awaitable[tuple[list[dict], SourceReport]]] = []
    async with httpx.AsyncClient(timeout=20, follow_redirects=True) as client:
        if _cache_key("remotive", None, "Remote") not in skipped:
            tasks.append(
                _fetch_api(
                    client,
                    "remotive",
                    REMOTIVE_URL,
                    {"limit": remotive_limit},
                    None,
                    normalize_remotive_job,
                )
            )
        for query in queries[:FREE_SOURCE_MAX_QUERIES]:
            if _cache_key("himalayas", query, "Remote") not in skipped:
                tasks.append(
                    _fetch_api(
                        client,
                        "himalayas",
                        HIMALAYAS_URL,
                        {"q": query, "limit": remote_query_limit, "offset": 0},
                        query,
                        normalize_himalayas_job,
                    )
                )
            if _cache_key("jobicy", query, "Remote") not in skipped:
                tasks.append(
                    _fetch_api(
                        client,
                        "jobicy",
                        JOBICY_URL,
                        {"count": remote_query_limit, "tag": query},
                        query,
                        normalize_jobicy_job,
                    )
                )
        if not tasks:
            return [], []
        results = await asyncio.gather(*tasks)
    rows = [row for result_rows, _ in results for row in result_rows]
    reports = [report for _, report in results]
    return rows, reports


async def _fetch_ats_sources(
    *,
    boards: Sequence[CompanyBoard] | None = None,
    providers: Sequence[str] | None = None,
    max_boards: int | None = None,
    skip_keys: set[tuple[str, str, str]] | None = None,
    overall_timeout: float | None = DEFAULT_INTERACTIVE_ATS_TIMEOUT_SECONDS,
    aliases: Mapping[str, str] | None = None,
    low_memory: bool | None = None,
) -> tuple[list[dict], list[SourceReport]]:
    ats_rows, board_reports = await fetch_ats_direct_jobs(
        boards=boards,
        providers=providers,
        max_boards=max_boards,
        skip_keys=skip_keys,
        low_memory=low_memory,
        overall_timeout=overall_timeout,
        aliases=aliases,
    )
    reports = [
        SourceReport(
            source=report.source,
            query=report.query,
            location=report.location,
            status=report.status,
            jobs_found=report.jobs_found,
            duration_ms=report.duration_ms,
            error_summary=report.error_summary,
            job_urls=report.job_urls,
        )
        for report in board_reports
    ]
    return ats_rows, reports


async def _fetch_amazon_source(
    *,
    max_jobs: int = DEFAULT_AMAZON_INTERACTIVE_MAX_JOBS,
    aliases: Mapping[str, str] | None = None,
) -> tuple[list[dict], list[SourceReport]]:
    rows, report = await fetch_amazon_jobs(max_jobs=max_jobs, aliases=aliases)
    return rows, [
        SourceReport(
            source=report.source,
            query=report.query,
            location=report.location,
            status=report.status,
            jobs_found=report.jobs_found,
            duration_ms=report.duration_ms,
            error_summary=report.error_summary,
            job_urls=report.job_urls,
        )
    ]


async def persist_jobs(
    db: AsyncSession,
    raw_rows: Sequence[dict[str, Any]],
    *,
    reports: Sequence[SourceReport] = (),
    live_reports: Sequence[SourceReport] = (),
    fetched_at: datetime | None = None,
    pre_embed: bool = False,
    aliases: Mapping[str, str] | None = None,
) -> IngestResult:
    timestamp = fetched_at or datetime.now(UTC)
    resolved_aliases = aliases if aliases is not None else _load_company_aliases()
    include_canonical = _job_raw_has_canonical_company()
    prepared_all = [
        _prepare_db_row(
            row,
            aliases=resolved_aliases,
            include_canonical_company=include_canonical,
        )
        for row in raw_rows
        if row.get("job_url")
    ]
    rows = list({row["job_url"]: row for row in prepared_all}.values())

    if not rows:
        await _update_query_cache(db, live_reports, timestamp)
        await db.commit()
        return IngestResult(
            jobs_discovered=0,
            jobs_persisted=0,
            reports=tuple(reports),
            net_new_jobs=0,
            all_cached=False,
            jobs_preembedded=0,
        )

    changed_rows = await _find_changed_or_new_rows(db, rows)

    insert_fn = (
        sqlite_insert if db.get_bind().dialect.name == "sqlite" else postgresql_insert
    )
    for start in range(0, len(rows), UPSERT_BATCH_SIZE):
        chunk = rows[start : start + UPSERT_BATCH_SIZE]
        statement = insert_fn(JobRaw).values(chunk)
        update_values = {
            "title": statement.excluded.title,
            "company": statement.excluded.company,
            "description": statement.excluded.description,
            "location": statement.excluded.location,
            "site": statement.excluded.site,
            "date_posted": statement.excluded.date_posted,
        }
        if include_canonical:
            update_values["canonical_company"] = statement.excluded.canonical_company
        if hasattr(JobRaw, "last_seen"):
            update_values.update(
                last_seen=func.now(),
                last_verified=func.now(),
                active=True,
            )
        statement = statement.on_conflict_do_update(
            index_elements=[JobRaw.job_url],
            set_=update_values,
        )
        await db.execute(statement)

    await _update_query_cache(db, live_reports, timestamp)
    await db.commit()

    jobs_preembedded = 0
    if pre_embed and changed_rows:
        try:
            from batch.embedding_cache import preembed_jobs

            jobs_preembedded = await preembed_jobs(db, changed_rows)
            await db.commit()
        except Exception:
            await db.rollback()
            logger.warning(
                "Pre-embedding net-new jobs during ingest failed; will embed during ranking",
                exc_info=True,
            )

    return IngestResult(
        jobs_discovered=len(prepared_all),
        jobs_persisted=len(rows),
        reports=tuple(reports),
        net_new_jobs=len(changed_rows),
        all_cached=False,
        jobs_preembedded=jobs_preembedded,
    )


async def _find_changed_or_new_rows(
    db: AsyncSession, rows: list[dict]
) -> list[dict]:
    urls = [row["job_url"] for row in rows]
    existing_by_url: dict[str, tuple[str | None, str | None]] = {}
    for start in range(0, len(urls), 500):
        chunk = urls[start : start + 500]
        result = await db.execute(
            select(JobRaw.job_url, JobRaw.title, JobRaw.description).where(
                JobRaw.job_url.in_(chunk)
            )
        )
        for url, title, description in result.all():
            existing_by_url[url] = (title, description)
    changed: list[dict] = []
    for row in rows:
        prev = existing_by_url.get(row["job_url"])
        if prev is None or prev != (row.get("title"), row.get("description")):
            changed.append(row)
    return changed


async def refresh_job_catalog(
    db: AsyncSession,
    roles: list[str] | None = None,
    locations: list[str] | None = None,
    location: str = "India",
    max_queries: int | None = None,
    query_plan: list[SearchRequest] | None = None,
    *,
    force_refresh: bool = False,
    cache_ttl_seconds: int = SOURCE_QUERY_CACHE_TTL_SECONDS,
    pre_embed: bool = False,
    deep_search: bool = False,
    hours_old: int | None = None,
    include_ats: bool | None = None,
    include_amazon: bool | None = None,
    ats_max_boards: int | None = None,
    ats_timeout_seconds: float | None = None,
    ats_cache_ttl_seconds: int = ATS_CACHE_TTL_SECONDS,
    ats_negative_cache_ttl_seconds: int = ATS_NEGATIVE_CACHE_TTL_SECONDS,
    amazon_max_jobs: int = DEFAULT_AMAZON_INTERACTIVE_MAX_JOBS,
    low_memory: bool | None = None,
) -> IngestResult:
    effective_hours_old, results_wanted, refresh_timeout_seconds = resolve_scan_budget(
        deep_search=deep_search, hours_old=hours_old
    )
    is_deep = effective_hours_old >= DEEP_SEARCH_HOURS_OLD
    effective_max_queries = (
        max_queries
        if max_queries is not None
        else (DEEP_SEARCH_MAX_QUERIES if is_deep else DEFAULT_MAX_QUERIES)
    )
    plan = query_plan or build_query_plan(
        roles,
        locations=locations,
        default_location=location,
        max_queries=effective_max_queries,
    )
    free_queries = [request.query for request in plan]
    effective_include_ats = (
        (query_plan is None) if include_ats is None else bool(include_ats)
    )
    effective_include_amazon = (
        (is_deep and effective_include_ats)
        if include_amazon is None
        else bool(include_amazon)
    )
    effective_ats_max_boards = (
        ats_max_boards
        if ats_max_boards is not None
        else (None if is_deep else ATS_INTERACTIVE_MAX_BOARDS)
    )
    effective_ats_timeout = (
        ats_timeout_seconds
        if ats_timeout_seconds is not None
        else (
            DEFAULT_DEEP_ATS_TIMEOUT_SECONDS
            if is_deep
            else DEFAULT_INTERACTIVE_ATS_TIMEOUT_SECONDS
        )
    )

    fresh_cache: dict[tuple[str, str, str], Any] = {}
    if not force_refresh and cache_ttl_seconds > 0:
        fresh_cache = await _load_fresh_query_cache(
            db,
            {"remotive", "himalayas", "jobicy", "indeed"},
            cache_ttl_seconds,
        )

    fresh_ats_cache: dict[tuple[str, str, str], Any] = {}
    planned_ats_boards: list[CompanyBoard] = []
    skip_ats_keys: set[tuple[str, str, str]] = set()
    if effective_include_ats:
        planned_ats_boards = load_company_boards(max_boards=effective_ats_max_boards)
    if (
        not force_refresh
        and (ats_cache_ttl_seconds > 0 or ats_negative_cache_ttl_seconds > 0)
        and (planned_ats_boards or effective_include_amazon)
    ):
        fresh_ats_cache = await _load_fresh_query_cache(
            db,
            set(ATS_CACHE_SOURCES),
            ats_cache_ttl_seconds,
            negative_ttl_seconds=ats_negative_cache_ttl_seconds,
        )

    cached_reports: list[SourceReport] = []
    skip_free_keys: set[tuple[str, str, str]] = set()

    # Check free source cache hits
    planned_free_entries: list[tuple[str, str | None, str]] = [
        ("remotive", None, "Remote")
    ]
    for query in free_queries[:FREE_SOURCE_MAX_QUERIES]:
        planned_free_entries.append(("himalayas", query, "Remote"))
        planned_free_entries.append(("jobicy", query, "Remote"))

    need_free_fetch = False
    for source, query, loc in planned_free_entries:
        key = _cache_key(source, query, loc)
        hit = fresh_cache.get(key)
        if hit is not None:
            skip_free_keys.add(key)
            cached_reports.append(
                SourceReport(
                    source=source,
                    query=query,
                    location=loc,
                    status="cached",
                    jobs_found=int(hit.jobs_found or 0),
                    duration_ms=0,
                )
            )
        else:
            need_free_fetch = True

    # Check JobSpy cache hits per site lane
    site_plans: dict[str, list[SearchRequest]] = {"indeed": []}
    for request in plan:
        for site in ("indeed",):
            key = _cache_key(site, request.query, request.location)
            hit = fresh_cache.get(key)
            if hit is not None:
                cached_reports.append(
                    SourceReport(
                        source=site,
                        query=request.query,
                        location=request.location,
                        status="cached",
                        jobs_found=int(hit.jobs_found or 0),
                        duration_ms=0,
                    )
                )
            else:
                site_plans[site].append(request)

    need_jobspy_fetch = bool(site_plans["indeed"])

    # Check direct ATS board cache hits (6-hour TTL)
    need_ats_fetch = False
    if effective_include_ats and planned_ats_boards:
        for board in planned_ats_boards:
            key = ats_cache_key(board)
            hit = fresh_ats_cache.get(key)
            if hit is not None:
                skip_ats_keys.add(key)
                cached_reports.append(
                    SourceReport(
                        source=board.cache_source,
                        query=board.slug,
                        location=board.region,
                        status="cached",
                        jobs_found=int(hit.jobs_found or 0),
                        duration_ms=0,
                    )
                )
            else:
                need_ats_fetch = True

    # Check Amazon Jobs cache hit (6h positive / 2h negative TTL)
    need_amazon_fetch = False
    if effective_include_amazon:
        amz_key = amazon_cache_key()
        amz_hit = fresh_ats_cache.get(amz_key)
        if amz_hit is not None:
            cached_reports.append(
                SourceReport(
                    source=AMAZON_CACHE_SOURCE,
                    query=AMAZON_CACHE_QUERY,
                    location=AMAZON_CACHE_LOCATION,
                    status="cached",
                    jobs_found=int(amz_hit.jobs_found or 0),
                    duration_ms=0,
                )
            )
        else:
            need_amazon_fetch = True

    if (
        not need_free_fetch
        and not need_jobspy_fetch
        and not need_ats_fetch
        and not need_amazon_fetch
    ):
        return IngestResult(
            jobs_discovered=0,
            jobs_persisted=0,
            reports=tuple(cached_reports),
            net_new_jobs=0,
            all_cached=True,
            jobs_preembedded=0,
        )

    aliases = _load_company_aliases()

    async def _run_free() -> tuple[list[dict], Sequence[SourceReport]]:
        if not need_free_fetch:
            return [], ()
        free_params = inspect.signature(_fetch_free_sources).parameters
        free_kwargs: dict[str, Any] = {}
        if skip_free_keys and "skip_keys" in free_params:
            free_kwargs["skip_keys"] = skip_free_keys
        if "hours_old" in free_params:
            free_kwargs["hours_old"] = effective_hours_old
        if "deep_search" in free_params:
            free_kwargs["deep_search"] = is_deep
        return await _fetch_free_sources(free_queries, **free_kwargs)

    async def _run_jobspy() -> tuple[list[dict], Sequence[SourceReport]]:
        if not need_jobspy_fetch:
            return [], ()
        jobspy_params = inspect.signature(scrape_jobspy_jobs).parameters
        jobspy_kwargs: dict[str, Any] = {}
        if fresh_cache and "site_plans" in jobspy_params:
            jobspy_kwargs["site_plans"] = site_plans
        if "results_wanted" in jobspy_params:
            jobspy_kwargs["results_wanted"] = results_wanted
        if "hours_old" in jobspy_params:
            jobspy_kwargs["hours_old"] = effective_hours_old
        if "refresh_timeout_seconds" in jobspy_params:
            jobspy_kwargs["refresh_timeout_seconds"] = refresh_timeout_seconds
        return await asyncio.to_thread(scrape_jobspy_jobs, plan, **jobspy_kwargs)

    async def _run_ats() -> tuple[list[dict], Sequence[SourceReport]]:
        if not need_ats_fetch:
            return [], ()
        ats_params = inspect.signature(_fetch_ats_sources).parameters
        ats_kwargs: dict[str, Any] = {}
        if "boards" in ats_params:
            ats_kwargs["boards"] = planned_ats_boards
        if skip_ats_keys and "skip_keys" in ats_params:
            ats_kwargs["skip_keys"] = skip_ats_keys
        if "overall_timeout" in ats_params:
            ats_kwargs["overall_timeout"] = effective_ats_timeout
        if "aliases" in ats_params:
            ats_kwargs["aliases"] = aliases
        if "low_memory" in ats_params and low_memory is not None:
            ats_kwargs["low_memory"] = low_memory
        return await _fetch_ats_sources(**ats_kwargs)

    async def _run_amazon() -> tuple[list[dict], Sequence[SourceReport]]:
        if not need_amazon_fetch:
            return [], ()
        amz_params = inspect.signature(_fetch_amazon_source).parameters
        amz_kwargs: dict[str, Any] = {}
        if "max_jobs" in amz_params:
            amz_kwargs["max_jobs"] = amazon_max_jobs
        if "aliases" in amz_params:
            amz_kwargs["aliases"] = aliases
        return await _fetch_amazon_source(**amz_kwargs)

    free_result, jobspy_result, ats_result, amazon_result = await asyncio.gather(
        _run_free(), _run_jobspy(), _run_ats(), _run_amazon()
    )
    free_rows, free_reports = free_result
    jobspy_rows, jobspy_reports = jobspy_result
    ats_rows, ats_reports = ats_result
    amazon_rows, amazon_reports = amazon_result

    fetched_at = datetime.now(UTC)
    live_reports = [*free_reports, *jobspy_reports, *ats_reports, *amazon_reports]
    all_reports = [*cached_reports, *live_reports]
    merged_rows = [*free_rows, *jobspy_rows, *ats_rows, *amazon_rows]

    return await persist_jobs(
        db,
        merged_rows,
        reports=all_reports,
        live_reports=live_reports,
        fetched_at=fetched_at,
        pre_embed=pre_embed,
        aliases=aliases,
    )
