"""Role-agnostic direct ATS job board fetchers (Greenhouse, Ashby, Lever, SmartRecruiters)."""

from __future__ import annotations

import asyncio
import html
import logging
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from functools import lru_cache
from pathlib import Path
from time import perf_counter
from typing import Any
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

import httpx
import yaml
from llm.company_reputation import canonicalize_company_name

logger = logging.getLogger(__name__)

ATS_PROVIDERS: tuple[str, ...] = ("greenhouse", "ashby", "lever", "smartrecruiters")
ATS_CACHE_TTL_SECONDS: int = 6 * 3600
ATS_NEGATIVE_CACHE_TTL_SECONDS: int = 2 * 3600
DEFAULT_ATS_CONCURRENCY: int = 10
LOW_MEMORY_ATS_CONCURRENCY: int = 4
DEFAULT_PER_BOARD_TIMEOUT_SECONDS: float = 12.0
DEFAULT_INTERACTIVE_ATS_TIMEOUT_SECONDS: float = 45.0
DEFAULT_DEEP_ATS_TIMEOUT_SECONDS: float = 120.0
SMARTRECRUITERS_PAGE_LIMIT: int = 100
SMARTRECRUITERS_MAX_PAGES: int = 2

_BOARDS_CONFIG_PATH = Path(__file__).resolve().parents[2] / "config" / "company_boards.yaml"
_HTML_TAG_RE = re.compile(r"<[^>]+>")
_TRACKING_QUERY_KEYS = frozenset(
    {"fbclid", "gclid", "ref", "referrer", "source", "trk"}
)


@dataclass(frozen=True)
class CompanyBoard:
    company: str
    canonical_name: str
    provider: str
    slug: str
    region: str = "global"
    tier_hint: str | None = None
    priority: int = 1

    @property
    def cache_source(self) -> str:
        return f"ats:{self.provider}"


@dataclass(frozen=True)
class BoardReport:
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


def _canonicalize_url(value: Any) -> str:
    raw = str(value or "").strip()
    if not raw:
        return ""
    try:
        parts = urlsplit(raw)
    except ValueError:
        return raw
    query = [
        (key, val)
        for key, val in parse_qsl(parts.query, keep_blank_values=True)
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
    if not value:
        return ""
    text = html.unescape(_HTML_TAG_RE.sub(" ", str(value)))
    return re.sub(r"\s+", " ", text).strip()


def _parse_datetime(value: Any) -> datetime | None:
    if value is None or value == "":
        return None
    if isinstance(value, datetime):
        return value.astimezone(UTC) if value.tzinfo else value.replace(tzinfo=UTC)
    if isinstance(value, (int, float)) or str(value).strip().isdigit():
        try:
            timestamp = float(value)
            if timestamp > 1_000_000_000_000:
                timestamp /= 1000.0
            return datetime.fromtimestamp(timestamp, tz=UTC)
        except (OverflowError, TypeError, ValueError):
            return None
    try:
        parsed = datetime.fromisoformat(str(value).strip().replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed.astimezone(UTC) if parsed.tzinfo else parsed.replace(tzinfo=UTC)


def _detect_remote(location: str | None, explicit_remote: bool = False) -> bool:
    if explicit_remote:
        return True
    lowered = str(location or "").casefold()
    return any(
        token in lowered
        for token in ("remote", "worldwide", "anywhere", "work from home")
    )


def _resolve_canonical_company(
    company: str,
    board: CompanyBoard,
    aliases: Mapping[str, str] | None = None,
) -> str:
    canonical = canonicalize_company_name(company, aliases)
    if canonical:
        return canonical
    return canonicalize_company_name(board.canonical_name or board.company, aliases)


@lru_cache(maxsize=4)
def _load_boards_from_disk(path_str: str) -> tuple[CompanyBoard, ...]:
    path = Path(path_str)
    if not path.exists():
        logger.warning("ATS board registry not found at %s", path)
        return ()
    with path.open(encoding="utf-8") as handle:
        raw = yaml.safe_load(handle) or {}
    entries = raw.get("boards", []) if isinstance(raw, dict) else []
    boards: list[CompanyBoard] = []
    seen: set[tuple[str, str]] = set()
    for item in entries:
        if not isinstance(item, dict):
            continue
        provider = str(item.get("provider") or "").strip().lower()
        slug = str(item.get("slug") or "").strip()
        company = str(item.get("company") or "").strip()
        if provider not in ATS_PROVIDERS or not slug or not company:
            continue
        dedupe_key = (provider, slug.casefold())
        if dedupe_key in seen:
            continue
        seen.add(dedupe_key)
        canonical = str(item.get("canonical_name") or "").strip() or canonicalize_company_name(
            company
        )
        boards.append(
            CompanyBoard(
                company=company,
                canonical_name=canonical,
                provider=provider,
                slug=slug,
                region=str(item.get("region") or "global").strip().lower(),
                tier_hint=(
                    str(item["tier_hint"]).strip().lower()
                    if item.get("tier_hint")
                    else None
                ),
                priority=int(item.get("priority") or 1),
            )
        )
    boards.sort(key=lambda b: (b.priority, b.company.casefold()))
    return tuple(boards)


def reset_board_registry_cache() -> None:
    _load_boards_from_disk.cache_clear()


def load_company_boards(
    *,
    providers: Sequence[str] | None = None,
    max_boards: int | None = None,
    max_priority: int | None = None,
    config_path: Path | None = None,
) -> list[CompanyBoard]:
    path = config_path or _BOARDS_CONFIG_PATH
    boards = list(_load_boards_from_disk(str(path)))
    if providers is not None:
        allowed = {p.strip().lower() for p in providers if str(p).strip()}
        boards = [b for b in boards if b.provider in allowed]
    if max_priority is not None:
        boards = [b for b in boards if b.priority <= max_priority]
    if max_boards is not None and max_boards >= 0:
        boards = boards[:max_boards]
    return boards


def board_api_url(board: CompanyBoard) -> str:
    if board.provider == "greenhouse":
        return f"https://boards-api.greenhouse.io/v1/boards/{board.slug}/jobs?content=true"
    if board.provider == "ashby":
        return f"https://api.ashbyhq.com/posting-api/job-board/{board.slug}"
    if board.provider == "lever":
        return f"https://api.lever.co/v0/postings/{board.slug}?mode=json"
    if board.provider == "smartrecruiters":
        return f"https://api.smartrecruiters.com/v1/companies/{board.slug}/postings"
    raise ValueError(f"Unsupported ATS provider: {board.provider!r}")


def normalize_greenhouse_payload(
    payload: Any,
    board: CompanyBoard,
    *,
    aliases: Mapping[str, str] | None = None,
) -> list[dict[str, Any]]:
    raw_jobs = payload.get("jobs", []) if isinstance(payload, dict) else []
    rows: list[dict[str, Any]] = []
    for item in raw_jobs:
        if not isinstance(item, dict):
            continue
        url = _canonicalize_url(item.get("absolute_url"))
        title = str(item.get("title") or "").strip()
        if not url or not title:
            continue
        loc_obj = item.get("location")
        location = (
            str(loc_obj.get("name") or "").strip()
            if isinstance(loc_obj, dict)
            else str(loc_obj or "").strip()
        )
        description = _plain_text(item.get("content")) or None
        date_posted = _parse_datetime(
            item.get("first_published") or item.get("updated_at")
        )
        # Prefer curated board.company over Greenhouse API company_name to avoid
        # noisy board labels such as "Rubrik Job Board" breaking canonical lookup.
        company = board.company or str(item.get("company_name") or "").strip()
        is_remote = _detect_remote(location)
        rows.append(
            {
                "job_url": url,
                "title": title,
                "company": company,
                "canonical_company": _resolve_canonical_company(company, board, aliases),
                "description": description,
                "location": location or ("Remote" if is_remote else None),
                "site": "greenhouse",
                "date_posted": date_posted,
                "is_remote": is_remote,
            }
        )
    return rows


def normalize_ashby_payload(
    payload: Any,
    board: CompanyBoard,
    *,
    aliases: Mapping[str, str] | None = None,
) -> list[dict[str, Any]]:
    raw_jobs = payload.get("jobs", []) if isinstance(payload, dict) else []
    rows: list[dict[str, Any]] = []
    for item in raw_jobs:
        if not isinstance(item, dict):
            continue
        if item.get("isListed") is False:
            continue
        url = _canonicalize_url(item.get("jobUrl") or item.get("applyUrl"))
        title = str(item.get("title") or "").strip()
        if not url or not title:
            continue
        primary_loc = str(item.get("location") or "").strip()
        secondary = item.get("secondaryLocations") or []
        loc_parts = [primary_loc] if primary_loc else []
        if isinstance(secondary, list):
            for sec in secondary:
                if isinstance(sec, dict):
                    sec_name = str(sec.get("location") or "").strip()
                else:
                    sec_name = str(sec or "").strip()
                if sec_name and sec_name not in loc_parts:
                    loc_parts.append(sec_name)
        explicit_remote = bool(item.get("isRemote")) or (
            str(item.get("workplaceType") or "").strip().lower() == "remote"
        )
        location = "; ".join(loc_parts)
        is_remote = _detect_remote(location, explicit_remote=explicit_remote)
        if explicit_remote and "remote" not in location.casefold():
            location = f"{location} (Remote)" if location else "Remote"
        description = (
            _plain_text(
                item.get("descriptionPlain")
                or item.get("descriptionHtml")
                or item.get("description")
            )
            or None
        )
        date_posted = _parse_datetime(
            item.get("publishedAt") or item.get("updatedAt")
        )
        rows.append(
            {
                "job_url": url,
                "title": title,
                "company": board.company,
                "canonical_company": _resolve_canonical_company(
                    board.company, board, aliases
                ),
                "description": description,
                "location": location or None,
                "site": "ashby",
                "date_posted": date_posted,
                "is_remote": is_remote,
            }
        )
    return rows


def normalize_lever_payload(
    payload: Any,
    board: CompanyBoard,
    *,
    aliases: Mapping[str, str] | None = None,
) -> list[dict[str, Any]]:
    raw_jobs = payload if isinstance(payload, list) else []
    rows: list[dict[str, Any]] = []
    for item in raw_jobs:
        if not isinstance(item, dict):
            continue
        url = _canonicalize_url(item.get("hostedUrl") or item.get("applyUrl"))
        title = str(item.get("text") or "").strip()
        if not url or not title:
            continue
        categories = item.get("categories") if isinstance(item.get("categories"), dict) else {}
        location = str(categories.get("location") or "").strip()
        workplace = str(item.get("workplaceType") or "").strip().lower()
        explicit_remote = workplace == "remote"
        is_remote = _detect_remote(location, explicit_remote=explicit_remote)
        if explicit_remote and "remote" not in location.casefold():
            location = f"{location} (Remote)" if location else "Remote"

        desc_parts: list[str] = []
        base_desc = _plain_text(item.get("descriptionPlain") or item.get("description"))
        if base_desc:
            desc_parts.append(base_desc)
        lists = item.get("lists")
        if isinstance(lists, list):
            for section in lists:
                if not isinstance(section, dict):
                    continue
                sec_title = _plain_text(section.get("text"))
                sec_body = _plain_text(section.get("content"))
                combined = " ".join(part for part in (sec_title, sec_body) if part)
                if combined:
                    desc_parts.append(combined)
        additional = _plain_text(item.get("additionalPlain") or item.get("additional"))
        if additional:
            desc_parts.append(additional)
        description = "\n".join(desc_parts).strip() or None
        date_posted = _parse_datetime(item.get("createdAt"))
        rows.append(
            {
                "job_url": url,
                "title": title,
                "company": board.company,
                "canonical_company": _resolve_canonical_company(
                    board.company, board, aliases
                ),
                "description": description,
                "location": location or None,
                "site": "lever",
                "date_posted": date_posted,
                "is_remote": is_remote,
            }
        )
    return rows


def normalize_smartrecruiters_payload(
    payload: Any,
    board: CompanyBoard,
    *,
    aliases: Mapping[str, str] | None = None,
) -> list[dict[str, Any]]:
    raw_jobs = payload.get("content", []) if isinstance(payload, dict) else []
    rows: list[dict[str, Any]] = []
    for item in raw_jobs:
        if not isinstance(item, dict):
            continue
        posting_id = str(item.get("id") or "").strip()
        url = _canonicalize_url(
            item.get("applyUrl")
            or item.get("postingUrl")
            or (
                f"https://jobs.smartrecruiters.com/{board.slug}/{posting_id}"
                if posting_id
                else ""
            )
        )
        title = str(item.get("name") or "").strip()
        if not url or not title:
            continue
        loc_obj = item.get("location") if isinstance(item.get("location"), dict) else {}
        loc_parts = [
            str(loc_obj.get(field) or "").strip()
            for field in ("city", "region", "country")
            if loc_obj.get(field)
        ]
        location = ", ".join(loc_parts)
        explicit_remote = bool(loc_obj.get("remote"))
        is_remote = _detect_remote(location, explicit_remote=explicit_remote)
        if explicit_remote and "remote" not in location.casefold():
            location = f"{location} (Remote)" if location else "Remote"

        desc_parts: list[str] = []
        job_ad = item.get("jobAd")
        if isinstance(job_ad, dict):
            sections = job_ad.get("sections")
            if isinstance(sections, dict):
                for section in sections.values():
                    if isinstance(section, dict):
                        text = _plain_text(section.get("text"))
                        if text:
                            desc_parts.append(text)
        if not desc_parts:
            for meta_key in ("department", "experienceLevel", "typeOfEmployment", "function"):
                meta = item.get(meta_key)
                if isinstance(meta, dict) and meta.get("label"):
                    desc_parts.append(f"{meta_key}: {meta['label']}")
        description = " | ".join(desc_parts) if desc_parts else None
        date_posted = _parse_datetime(item.get("releasedDate"))
        company_obj = item.get("company")
        company = board.company or (
            str(company_obj.get("name") or "").strip()
            if isinstance(company_obj, dict)
            else ""
        )
        rows.append(
            {
                "job_url": url,
                "title": title,
                "company": company,
                "canonical_company": _resolve_canonical_company(company, board, aliases),
                "description": description,
                "location": location or None,
                "site": "smartrecruiters",
                "date_posted": date_posted,
                "is_remote": is_remote,
            }
        )
    return rows


def normalize_board_payload(
    payload: Any,
    board: CompanyBoard,
    *,
    aliases: Mapping[str, str] | None = None,
) -> list[dict[str, Any]]:
    if board.provider == "greenhouse":
        return normalize_greenhouse_payload(payload, board, aliases=aliases)
    if board.provider == "ashby":
        return normalize_ashby_payload(payload, board, aliases=aliases)
    if board.provider == "lever":
        return normalize_lever_payload(payload, board, aliases=aliases)
    if board.provider == "smartrecruiters":
        return normalize_smartrecruiters_payload(payload, board, aliases=aliases)
    raise ValueError(f"Unsupported ATS provider: {board.provider!r}")


async def _fetch_single_board(
    client: httpx.AsyncClient,
    board: CompanyBoard,
    *,
    per_board_timeout: float,
    aliases: Mapping[str, str] | None = None,
) -> tuple[list[dict[str, Any]], BoardReport]:
    started = perf_counter()
    url = board_api_url(board)
    try:
        if board.provider == "smartrecruiters":
            rows: list[dict[str, Any]] = []
            for page_idx in range(SMARTRECRUITERS_MAX_PAGES):
                response = await asyncio.wait_for(
                    client.get(
                        url,
                        params={
                            "limit": SMARTRECRUITERS_PAGE_LIMIT,
                            "offset": page_idx * SMARTRECRUITERS_PAGE_LIMIT,
                        },
                    ),
                    timeout=per_board_timeout,
                )
                response.raise_for_status()
                payload = response.json()
                page_rows = normalize_smartrecruiters_payload(
                    payload, board, aliases=aliases
                )
                rows.extend(page_rows)
                total_found = (
                    int(payload.get("totalFound", 0))
                    if isinstance(payload, dict)
                    else 0
                )
                if (
                    len(page_rows) < SMARTRECRUITERS_PAGE_LIMIT
                    or len(rows) >= total_found
                ):
                    break
        else:
            response = await asyncio.wait_for(
                client.get(url),
                timeout=per_board_timeout,
            )
            response.raise_for_status()
            payload = response.json()
            rows = normalize_board_payload(payload, board, aliases=aliases)

        status = "success" if rows else "empty"
        error: str | None = None
    except TimeoutError:
        rows = []
        status = "error"
        error = f"ATS board {board.provider}/{board.slug} exceeded {per_board_timeout:.1f}s timeout"
        logger.warning("%s", error)
    except httpx.HTTPStatusError as exc:
        rows = []
        status = "error"
        error = f"HTTP {exc.response.status_code} for {board.provider}/{board.slug}"
        logger.warning("ATS board fetch failed: %s", error)
    except Exception as exc:
        rows = []
        status = "error"
        error = f"{type(exc).__name__}: {exc}"[:500]
        logger.warning(
            "ATS board fetch error for %s/%s: %s", board.provider, board.slug, error
        )

    return rows, BoardReport(
        source=board.cache_source,
        query=board.slug,
        location=board.region,
        status=status,
        jobs_found=len(rows),
        duration_ms=round((perf_counter() - started) * 1000),
        error_summary=error,
        job_urls=tuple(row["job_url"] for row in rows),
    )


def ats_cache_key(board: CompanyBoard) -> tuple[str, str, str]:
    return (
        board.cache_source.strip().casefold()[:100],
        " ".join(board.slug.split()).casefold()[:500],
        " ".join(board.region.split()).casefold()[:255],
    )


async def fetch_ats_direct_jobs(
    *,
    boards: Sequence[CompanyBoard] | None = None,
    providers: Sequence[str] | None = None,
    max_boards: int | None = None,
    max_priority: int | None = None,
    skip_keys: set[tuple[str, str, str]] | None = None,
    concurrency: int = DEFAULT_ATS_CONCURRENCY,
    low_memory: bool | None = None,
    per_board_timeout: float = DEFAULT_PER_BOARD_TIMEOUT_SECONDS,
    overall_timeout: float | None = DEFAULT_INTERACTIVE_ATS_TIMEOUT_SECONDS,
    aliases: Mapping[str, str] | None = None,
    client: httpx.AsyncClient | None = None,
) -> tuple[list[dict[str, Any]], list[BoardReport]]:
    selected_boards = (
        list(boards)
        if boards is not None
        else load_company_boards(
            providers=providers,
            max_boards=max_boards,
            max_priority=max_priority,
        )
    )
    skipped = skip_keys or set()
    to_fetch = [board for board in selected_boards if ats_cache_key(board) not in skipped]
    if not to_fetch:
        return [], []

    if low_memory is None:
        try:
            from api.config import settings

            effective_low_memory = settings.is_low_memory_mode()
        except Exception:
            effective_low_memory = False
    else:
        effective_low_memory = bool(low_memory)

    effective_concurrency = (
        min(max(1, concurrency), LOW_MEMORY_ATS_CONCURRENCY)
        if effective_low_memory
        else max(1, concurrency)
    )
    semaphore = asyncio.Semaphore(effective_concurrency)
    rows: list[dict[str, Any]] = []
    reports: list[BoardReport] = []

    async def _run_board(
        http_client: httpx.AsyncClient, board: CompanyBoard
    ) -> tuple[CompanyBoard, list[dict[str, Any]], BoardReport]:
        async with semaphore:
            board_rows, report = await _fetch_single_board(
                http_client,
                board,
                per_board_timeout=per_board_timeout,
                aliases=aliases,
            )
            return board, board_rows, report

    async def _execute_with_client(http_client: httpx.AsyncClient) -> None:
        tasks = [
            asyncio.create_task(_run_board(http_client, board))
            for board in to_fetch
        ]
        task_to_board = {task: board for task, board in zip(tasks, to_fetch)}
        done, pending = await asyncio.wait(
            tasks,
            timeout=overall_timeout if overall_timeout and overall_timeout > 0 else None,
        )
        for task in done:
            try:
                _, board_rows, report = task.result()
                rows.extend(board_rows)
                reports.append(report)
            except Exception as exc:
                board = task_to_board[task]
                reports.append(
                    BoardReport(
                        source=board.cache_source,
                        query=board.slug,
                        location=board.region,
                        status="error",
                        jobs_found=0,
                        duration_ms=0,
                        error_summary=f"{type(exc).__name__}: {exc}"[:500],
                    )
                )
        for task in pending:
            task.cancel()
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)
            for task in pending:
                board = task_to_board[task]
                reports.append(
                    BoardReport(
                        source=board.cache_source,
                        query=board.slug,
                        location=board.region,
                        status="error",
                        jobs_found=0,
                        duration_ms=round((overall_timeout or 0.0) * 1000),
                        error_summary=(
                            f"ATS batch exceeded overall timeout ({overall_timeout:.1f}s)"
                            if overall_timeout
                            else "ATS batch cancelled"
                        ),
                    )
                )

    if client is not None:
        await _execute_with_client(client)
    else:
        headers = {
            "User-Agent": "SignalRank-CatalogSync/1.0 (+https://signalrank.app)",
            "Accept": "application/json",
        }
        async with httpx.AsyncClient(
            timeout=per_board_timeout,
            follow_redirects=True,
            headers=headers,
        ) as owned_client:
            await _execute_with_client(owned_client)

    return rows, reports
