"""Role-agnostic Amazon Jobs (amazon.jobs) read-only public JSON connector."""

from __future__ import annotations

import asyncio
import html
import logging
import re
from collections.abc import Mapping
from datetime import UTC, datetime
from time import perf_counter
from typing import Any
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

import httpx
from batch.sources.ats_direct import BoardReport
from llm.company_reputation import canonicalize_company_name

logger = logging.getLogger(__name__)

AMAZON_SEARCH_URL = "https://www.amazon.jobs/en/search.json"
AMAZON_BASE_URL = "https://www.amazon.jobs"
AMAZON_CACHE_SOURCE = "ats:amazon"
AMAZON_CACHE_QUERY = "amazon"
AMAZON_CACHE_LOCATION = "global"
AMAZON_PAGE_SIZE = 100
DEFAULT_AMAZON_INTERACTIVE_MAX_JOBS = 300
DEFAULT_AMAZON_SYNC_MAX_JOBS = 500
DEFAULT_AMAZON_PER_PAGE_TIMEOUT_SECONDS = 12.0
DEFAULT_AMAZON_OVERALL_TIMEOUT_SECONDS = 30.0

_HTML_TAG_RE = re.compile(r"<[^>]+>")
_TRACKING_QUERY_KEYS = frozenset(
    {"fbclid", "gclid", "ref", "referrer", "source", "trk"}
)
_HUMAN_DATE_FORMATS = ("%B %d, %Y", "%b %d, %Y", "%Y-%m-%d")


def amazon_cache_key() -> tuple[str, str, str]:
    return (AMAZON_CACHE_SOURCE, AMAZON_CACHE_QUERY, AMAZON_CACHE_LOCATION)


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


def _parse_amazon_date(value: Any) -> datetime | None:
    if value is None or value == "":
        return None
    if isinstance(value, datetime):
        return value.astimezone(UTC) if value.tzinfo else value.replace(tzinfo=UTC)
    if isinstance(value, (int, float)) or str(value).strip().isdigit():
        try:
            ts = float(value)
            if ts > 1_000_000_000_000:
                ts /= 1000.0
            return datetime.fromtimestamp(ts, tz=UTC)
        except (OverflowError, TypeError, ValueError):
            return None
    raw = str(value).strip()
    try:
        parsed = datetime.fromisoformat(raw.replace("Z", "+00:00"))
        return parsed.astimezone(UTC) if parsed.tzinfo else parsed.replace(tzinfo=UTC)
    except ValueError:
        pass
    for fmt in _HUMAN_DATE_FORMATS:
        try:
            return datetime.strptime(raw, fmt).replace(tzinfo=UTC)
        except ValueError:
            continue
    return None


def _build_location(item: Mapping[str, Any]) -> tuple[str | None, bool]:
    primary = str(
        item.get("normalized_location") or item.get("location") or ""
    ).strip()
    if not primary:
        parts = [
            str(item.get(field) or "").strip()
            for field in ("city", "state", "country_code")
            if item.get(field)
        ]
        primary = ", ".join(parts)
    loc_type = str(item.get("location_type") or "").strip().casefold()
    lowered = primary.casefold()
    is_remote = (
        "remote" in lowered
        or "virtual" in lowered
        or "remote" in loc_type
        or "virtual" in loc_type
    )
    if is_remote and "remote" not in lowered:
        primary = f"{primary} (Remote)" if primary else "Remote"
    return primary or None, is_remote


def _build_description(item: Mapping[str, Any]) -> str | None:
    sections: list[str] = []
    main_desc = _plain_text(item.get("description") or item.get("description_short"))
    if main_desc:
        sections.append(main_desc)
    basic = _plain_text(item.get("basic_qualifications"))
    if basic:
        sections.append(f"Basic Qualifications: {basic}")
    preferred = _plain_text(item.get("preferred_qualifications"))
    if preferred:
        sections.append(f"Preferred Qualifications: {preferred}")
    return "\n\n".join(sections).strip() or None


def normalize_amazon_payload(
    payload: Any,
    *,
    aliases: Mapping[str, str] | None = None,
) -> list[dict[str, Any]]:
    raw_jobs = payload.get("jobs", []) if isinstance(payload, dict) else []
    canonical = canonicalize_company_name("Amazon", aliases) or "amazon"
    rows: list[dict[str, Any]] = []
    for item in raw_jobs:
        if not isinstance(item, dict):
            continue
        title = str(item.get("title") or "").strip()
        job_path = str(item.get("job_path") or "").strip()
        if job_path:
            raw_url = (
                job_path
                if job_path.startswith(("http://", "https://"))
                else f"{AMAZON_BASE_URL}/{job_path.lstrip('/')}"
            )
        else:
            raw_url = str(item.get("url_next_step") or "").strip()
        url = _canonicalize_url(raw_url)
        if not url or not title:
            continue
        location, is_remote = _build_location(item)
        date_posted = _parse_amazon_date(
            item.get("posted_date") or item.get("updated_time")
        )
        rows.append(
            {
                "job_url": url,
                "title": title,
                "company": "Amazon",
                "canonical_company": canonical,
                "description": _build_description(item),
                "location": location,
                "site": "amazon",
                "date_posted": date_posted,
                "is_remote": is_remote,
            }
        )
    return rows


async def fetch_amazon_jobs(
    *,
    max_jobs: int = DEFAULT_AMAZON_SYNC_MAX_JOBS,
    page_size: int = AMAZON_PAGE_SIZE,
    per_page_timeout: float = DEFAULT_AMAZON_PER_PAGE_TIMEOUT_SECONDS,
    overall_timeout: float = DEFAULT_AMAZON_OVERALL_TIMEOUT_SECONDS,
    aliases: Mapping[str, str] | None = None,
    client: httpx.AsyncClient | None = None,
) -> tuple[list[dict[str, Any]], BoardReport]:
    """Fetch active roles from amazon.jobs public search JSON with bounded pagination."""
    started = perf_counter()
    deadline = started + max(0.0, overall_timeout) if overall_timeout > 0 else None
    effective_page_size = max(1, min(page_size, AMAZON_PAGE_SIZE))
    target_jobs = max(0, max_jobs)

    rows: list[dict[str, Any]] = []
    seen_urls: set[str] = set()
    error: str | None = None

    async def _fetch_pages(http_client: httpx.AsyncClient) -> None:
        nonlocal error
        offset = 0
        while len(rows) < target_jobs:
            remaining = (
                deadline - perf_counter() if deadline is not None else per_page_timeout
            )
            if remaining <= 0:
                if not rows:
                    error = f"Amazon jobs fetch exceeded overall timeout ({overall_timeout:.1f}s)"
                break
            req_limit = min(effective_page_size, target_jobs - len(rows))
            try:
                response = await asyncio.wait_for(
                    http_client.get(
                        AMAZON_SEARCH_URL,
                        params={
                            "result_limit": req_limit,
                            "offset": offset,
                            "sort": "recent",
                        },
                    ),
                    timeout=min(per_page_timeout, remaining),
                )
                response.raise_for_status()
                payload = response.json()
            except TimeoutError:
                error = f"Amazon jobs page offset={offset} exceeded {per_page_timeout:.1f}s timeout"
                logger.warning("%s", error)
                break
            except httpx.HTTPStatusError as exc:
                error = f"HTTP {exc.response.status_code} for amazon.jobs (offset={offset})"
                logger.warning("Amazon jobs fetch failed: %s", error)
                break
            except Exception as exc:
                error = f"{type(exc).__name__}: {exc}"[:500]
                logger.warning("Amazon jobs fetch error: %s", error)
                break

            page_rows = normalize_amazon_payload(payload, aliases=aliases)
            if not page_rows:
                break
            added = 0
            for row in page_rows:
                url = row["job_url"]
                if url not in seen_urls:
                    seen_urls.add(url)
                    rows.append(row)
                    added += 1
                    if len(rows) >= target_jobs:
                        break
            raw_count = len(payload.get("jobs", [])) if isinstance(payload, dict) else 0
            total_hits = int(payload.get("hits", 0) or 0) if isinstance(payload, dict) else 0
            offset += raw_count
            if raw_count < req_limit or added == 0 or (total_hits and offset >= total_hits):
                break

    if target_jobs > 0:
        if client is not None:
            await _fetch_pages(client)
        else:
            headers = {
                "User-Agent": "SignalRank-CatalogSync/1.0 (+https://signalrank.app)",
                "Accept": "application/json",
            }
            async with httpx.AsyncClient(
                timeout=per_page_timeout,
                follow_redirects=True,
                headers=headers,
            ) as owned_client:
                await _fetch_pages(owned_client)

    status = "success" if rows else ("error" if error else "empty")
    report = BoardReport(
        source=AMAZON_CACHE_SOURCE,
        query=AMAZON_CACHE_QUERY,
        location=AMAZON_CACHE_LOCATION,
        status=status,
        jobs_found=len(rows),
        duration_ms=round((perf_counter() - started) * 1000),
        error_summary=None if rows else error,
        job_urls=tuple(row["job_url"] for row in rows),
    )
    return rows, report
