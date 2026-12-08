"""On-demand CLI to hydrate the shared jobs_raw catalog from ATS boards & free APIs.

Strictly manual / on-demand execution (no background scheduler or recurring cron).
Works against both PostgreSQL (server mode) and SQLite (desktop mode or --database-url).

Usage:
    python -m batch.catalog_sync
    python -m batch.catalog_sync --providers greenhouse,ashby,lever,smartrecruiters,free
    python -m batch.catalog_sync --providers greenhouse,ashby --max-boards 25 --force-refresh
"""

from __future__ import annotations

import argparse
import asyncio
import logging
from collections import Counter
from collections.abc import Sequence
from datetime import UTC, datetime
from time import perf_counter
from typing import Any

import httpx
from api.database import AsyncSessionLocal, _build_engine, initialize_database
from batch.ingest import (
    ATS_CACHE_SOURCES,
    SOURCE_QUERY_CACHE_TTL_SECONDS,
    IngestResult,
    SourceReport,
    _cache_key,
    _fetch_free_sources,
    _load_company_aliases,
    _load_fresh_query_cache,
    persist_jobs,
)
from batch.sources.amazon_jobs import (
    AMAZON_CACHE_LOCATION,
    AMAZON_CACHE_QUERY,
    AMAZON_CACHE_SOURCE,
    DEFAULT_AMAZON_SYNC_MAX_JOBS,
    amazon_cache_key,
    fetch_amazon_jobs,
)
from batch.sources.ats_direct import (
    ATS_CACHE_TTL_SECONDS,
    ATS_NEGATIVE_CACHE_TTL_SECONDS,
    ATS_PROVIDERS,
    DEFAULT_ATS_CONCURRENCY,
    DEFAULT_PER_BOARD_TIMEOUT_SECONDS,
    ats_cache_key,
    fetch_ats_direct_jobs,
    load_company_boards,
)
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

logger = logging.getLogger(__name__)

VALID_SYNC_PROVIDERS: tuple[str, ...] = (*ATS_PROVIDERS, "amazon", "free")
DEFAULT_SYNC_OVERALL_TIMEOUT_SECONDS: float = 180.0


def parse_providers(raw: str | Sequence[str] | None) -> list[str]:
    if raw is None:
        return list(VALID_SYNC_PROVIDERS)
    if isinstance(raw, str):
        items = [part.strip().lower() for part in raw.split(",") if part.strip()]
    else:
        items = [str(part).strip().lower() for part in raw if str(part).strip()]
    invalid = [item for item in items if item not in VALID_SYNC_PROVIDERS]
    if invalid:
        raise ValueError(
            f"Unsupported provider(s): {', '.join(invalid)}. "
            f"Valid options: {', '.join(VALID_SYNC_PROVIDERS)}"
        )
    return list(dict.fromkeys(items))


async def sync_catalog(
    db: AsyncSession,
    *,
    providers: Sequence[str] | None = None,
    max_boards: int | None = None,
    amazon_max_jobs: int = DEFAULT_AMAZON_SYNC_MAX_JOBS,
    force_refresh: bool = False,
    pre_embed: bool = False,
    concurrency: int = DEFAULT_ATS_CONCURRENCY,
    per_board_timeout: float = DEFAULT_PER_BOARD_TIMEOUT_SECONDS,
    overall_timeout: float | None = DEFAULT_SYNC_OVERALL_TIMEOUT_SECONDS,
    ats_cache_ttl_seconds: int = ATS_CACHE_TTL_SECONDS,
    ats_negative_cache_ttl_seconds: int = ATS_NEGATIVE_CACHE_TTL_SECONDS,
    free_cache_ttl_seconds: int = SOURCE_QUERY_CACHE_TTL_SECONDS,
    client: httpx.AsyncClient | None = None,
) -> IngestResult:
    selected_providers = parse_providers(providers)
    ats_providers = [p for p in selected_providers if p in ATS_PROVIDERS]
    include_amazon = "amazon" in selected_providers
    include_free = "free" in selected_providers

    boards = (
        load_company_boards(providers=ats_providers, max_boards=max_boards)
        if ats_providers
        else []
    )

    fresh_ats_cache: dict[tuple[str, str, str], Any] = {}
    if (
        not force_refresh
        and (ats_cache_ttl_seconds > 0 or ats_negative_cache_ttl_seconds > 0)
        and (boards or include_amazon)
    ):
        fresh_ats_cache = await _load_fresh_query_cache(
            db,
            set(ATS_CACHE_SOURCES),
            ats_cache_ttl_seconds,
            negative_ttl_seconds=ats_negative_cache_ttl_seconds,
        )

    fresh_free_cache: dict[tuple[str, str, str], Any] = {}
    if not force_refresh and free_cache_ttl_seconds > 0 and include_free:
        fresh_free_cache = await _load_fresh_query_cache(
            db, {"remotive", "himalayas", "jobicy"}, free_cache_ttl_seconds
        )

    cached_reports: list[SourceReport] = []
    skip_ats_keys: set[tuple[str, str, str]] = set()
    need_ats = False
    for board in boards:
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
            need_ats = True

    skip_free_keys: set[tuple[str, str, str]] = set()
    need_free = False
    if include_free:
        remotive_key = _cache_key("remotive", None, "Remote")
        hit = fresh_free_cache.get(remotive_key)
        if hit is not None:
            skip_free_keys.add(remotive_key)
            cached_reports.append(
                SourceReport(
                    source="remotive",
                    query=None,
                    location="Remote",
                    status="cached",
                    jobs_found=int(hit.jobs_found or 0),
                    duration_ms=0,
                )
            )
        else:
            need_free = True

    need_amazon = False
    if include_amazon:
        amz_hit = fresh_ats_cache.get(amazon_cache_key())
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
            need_amazon = True

    if not need_ats and not need_free and not need_amazon:
        return IngestResult(
            jobs_discovered=0,
            jobs_persisted=0,
            reports=tuple(cached_reports),
            net_new_jobs=0,
            all_cached=True,
            jobs_preembedded=0,
        )

    aliases = _load_company_aliases()

    async def _run_ats() -> tuple[list[dict[str, Any]], list[SourceReport]]:
        if not need_ats:
            return [], []
        ats_rows, board_reports = await fetch_ats_direct_jobs(
            boards=boards,
            skip_keys=skip_ats_keys,
            concurrency=concurrency,
            per_board_timeout=per_board_timeout,
            overall_timeout=overall_timeout,
            aliases=aliases,
            client=client,
        )
        return ats_rows, [
            SourceReport(
                source=r.source,
                query=r.query,
                location=r.location,
                status=r.status,
                jobs_found=r.jobs_found,
                duration_ms=r.duration_ms,
                error_summary=r.error_summary,
                job_urls=r.job_urls,
            )
            for r in board_reports
        ]

    async def _run_free() -> tuple[list[dict[str, Any]], list[SourceReport]]:
        if not need_free:
            return [], []
        return await _fetch_free_sources(
            [],
            skip_keys=skip_free_keys,
            deep_search=True,
        )

    async def _run_amazon() -> tuple[list[dict[str, Any]], list[SourceReport]]:
        if not need_amazon:
            return [], []
        try:
            amz_rows, amz_report = await fetch_amazon_jobs(
                max_jobs=amazon_max_jobs,
                per_page_timeout=per_board_timeout,
                aliases=aliases,
                client=client,
            )
            return amz_rows, [
                SourceReport(
                    source=amz_report.source,
                    query=amz_report.query,
                    location=amz_report.location,
                    status=amz_report.status,
                    jobs_found=amz_report.jobs_found,
                    duration_ms=amz_report.duration_ms,
                    error_summary=amz_report.error_summary,
                    job_urls=amz_report.job_urls,
                )
            ]
        except Exception as exc:
            logger.warning("Amazon catalog sync failed cleanly: %s", exc)
            return [], [
                SourceReport(
                    source=AMAZON_CACHE_SOURCE,
                    query=AMAZON_CACHE_QUERY,
                    location=AMAZON_CACHE_LOCATION,
                    status="error",
                    jobs_found=0,
                    duration_ms=0,
                    error_summary=f"{type(exc).__name__}: {exc}"[:500],
                )
            ]

    (
        (ats_rows, ats_reports),
        (amazon_rows, amazon_reports),
        (free_rows, free_reports),
    ) = await asyncio.gather(_run_ats(), _run_amazon(), _run_free())

    fetched_at = datetime.now(UTC)
    live_reports = [*ats_reports, *amazon_reports, *free_reports]
    all_reports = [*cached_reports, *live_reports]
    return await persist_jobs(
        db,
        [*ats_rows, *amazon_rows, *free_rows],
        reports=all_reports,
        live_reports=live_reports,
        fetched_at=fetched_at,
        pre_embed=pre_embed,
        aliases=aliases,
    )


def _build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python -m batch.catalog_sync",
        description=(
            "On-demand SignalRank catalog sync across configured ATS boards "
            "(Greenhouse, Ashby, Lever, SmartRecruiters) and free job APIs."
        ),
    )
    parser.add_argument(
        "--providers",
        default=",".join(VALID_SYNC_PROVIDERS),
        help=(
            "Comma-separated providers to sync "
            f"(default: {','.join(VALID_SYNC_PROVIDERS)})."
        ),
    )
    parser.add_argument(
        "--max-boards",
        type=int,
        default=None,
        help="Optional cap on the number of ATS boards fetched (ordered by priority).",
    )
    parser.add_argument(
        "--amazon-max-jobs",
        type=int,
        default=DEFAULT_AMAZON_SYNC_MAX_JOBS,
        help=(
            "Maximum Amazon postings to fetch when 'amazon' provider is enabled "
            f"(default: {DEFAULT_AMAZON_SYNC_MAX_JOBS})."
        ),
    )
    parser.add_argument(
        "--force-refresh",
        action="store_true",
        help="Bypass SourceQueryCache TTL and refetch all selected boards/sources.",
    )
    parser.add_argument(
        "--pre-embed",
        action="store_true",
        help="Pre-compute embeddings for newly discovered/updated jobs.",
    )
    parser.add_argument(
        "--concurrency",
        type=int,
        default=DEFAULT_ATS_CONCURRENCY,
        help=f"Maximum concurrent ATS HTTP requests (default: {DEFAULT_ATS_CONCURRENCY}).",
    )
    parser.add_argument(
        "--per-board-timeout",
        type=float,
        default=DEFAULT_PER_BOARD_TIMEOUT_SECONDS,
        help=(
            "Per-board HTTP timeout in seconds "
            f"(default: {DEFAULT_PER_BOARD_TIMEOUT_SECONDS})."
        ),
    )
    parser.add_argument(
        "--overall-timeout",
        type=float,
        default=DEFAULT_SYNC_OVERALL_TIMEOUT_SECONDS,
        help=(
            "Overall ATS batch timeout in seconds; 0 disables "
            f"(default: {DEFAULT_SYNC_OVERALL_TIMEOUT_SECONDS})."
        ),
    )
    parser.add_argument(
        "--database-url",
        default=None,
        help="Optional SQLAlchemy database URL override (PostgreSQL or SQLite).",
    )
    return parser


async def _run_cli(args: argparse.Namespace) -> int:
    providers = parse_providers(args.providers)
    overall_timeout = args.overall_timeout if args.overall_timeout > 0 else None
    started = perf_counter()

    custom_engine = None
    if args.database_url:
        custom_engine = _build_engine(args.database_url)
        await initialize_database(custom_engine)
        session_factory = async_sessionmaker(custom_engine, expire_on_commit=False)
    else:
        await initialize_database()
        session_factory = AsyncSessionLocal

    try:
        async with session_factory() as db:
            result = await sync_catalog(
                db,
                providers=providers,
                max_boards=args.max_boards,
                amazon_max_jobs=args.amazon_max_jobs,
                force_refresh=args.force_refresh,
                pre_embed=args.pre_embed,
                concurrency=args.concurrency,
                per_board_timeout=args.per_board_timeout,
                overall_timeout=overall_timeout,
            )
    finally:
        if custom_engine is not None:
            await custom_engine.dispose()

    elapsed = perf_counter() - started
    status_counts = Counter(report.status for report in result.reports)
    provider_jobs: Counter[str] = Counter()
    for report in result.reports:
        if report.status in {"success", "ok"}:
            provider_jobs[report.source] += int(report.jobs_found or 0)

    print(
        f"Catalog sync complete in {elapsed:.1f}s | "
        f"discovered={result.jobs_discovered} persisted={result.jobs_persisted} "
        f"net_new={result.net_new_jobs} preembedded={result.jobs_preembedded} "
        f"all_cached={result.all_cached}"
    )
    print(f"Source statuses: {dict(sorted(status_counts.items()))}")
    if provider_jobs:
        print(f"Live jobs by source: {dict(sorted(provider_jobs.items()))}")
    return 0


def main(argv: Sequence[str] | None = None) -> int:
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )
    parser = _build_arg_parser()
    args = parser.parse_args(argv)
    return asyncio.run(_run_cli(args))


if __name__ == "__main__":
    raise SystemExit(main())
