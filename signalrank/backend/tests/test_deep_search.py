from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock, MagicMock

import pytest

from api.routes.profile import (
    DEEP_SEARCH_HOURS_OLD as PROFILE_DEEP_SEARCH_HOURS_OLD,
    DEFAULT_SCAN_HOURS_OLD as PROFILE_DEFAULT_HOURS_OLD,
    apply_deep_search_to_overrides,
    extract_deep_search,
)
from batch.ingest import (
    DEEP_SEARCH_HOURS_OLD,
    DEEP_SEARCH_REFRESH_TIMEOUT_SECONDS,
    DEEP_SEARCH_RESULTS_WANTED,
    DEFAULT_RESULTS_WANTED,
    DEFAULT_SCAN_HOURS_OLD,
    JOBSPY_REFRESH_TIMEOUT_SECONDS,
    SearchRequest,
    _fetch_free_sources,
    refresh_job_catalog,
    resolve_scan_budget,
)


def test_resolve_scan_budget_default_vs_deep_search():
    hours, results_wanted, timeout = resolve_scan_budget(deep_search=False)
    assert hours == DEFAULT_SCAN_HOURS_OLD == 72
    assert results_wanted == DEFAULT_RESULTS_WANTED == 150
    assert timeout == JOBSPY_REFRESH_TIMEOUT_SECONDS == 90.0

    deep_hours, deep_results, deep_timeout = resolve_scan_budget(deep_search=True)
    assert deep_hours == DEEP_SEARCH_HOURS_OLD == 360
    assert deep_results == DEEP_SEARCH_RESULTS_WANTED == 300
    assert deep_timeout == DEEP_SEARCH_REFRESH_TIMEOUT_SECONDS == 180.0

    # Explicit hours_old >= 360 also activates deep search budget
    h2, r2, t2 = resolve_scan_budget(deep_search=False, hours_old=360)
    assert (h2, r2, t2) == (360, DEEP_SEARCH_RESULTS_WANTED, DEEP_SEARCH_REFRESH_TIMEOUT_SECONDS)


def test_profile_deep_search_helpers_preserve_existing_overrides():
    existing = {
        "company_preferences": {"tiers": ["tier_s"], "filter_mode": "selected_tiers"},
        "scraping": {"locations": ["Bengaluru", "Remote"]},
        "title_blocklist": ["QA"],
    }

    assert extract_deep_search(existing) is False

    enabled = apply_deep_search_to_overrides(existing, True)
    assert enabled["deep_search"] is True
    assert enabled["scraping"]["hours_old"] == PROFILE_DEEP_SEARCH_HOURS_OLD == 360
    assert enabled["scraping"]["locations"] == ["Bengaluru", "Remote"]
    assert enabled["company_preferences"] == {"tiers": ["tier_s"], "filter_mode": "selected_tiers"}
    assert enabled["title_blocklist"] == ["QA"]
    assert extract_deep_search(enabled) is True

    disabled = apply_deep_search_to_overrides(enabled, False)
    assert disabled["deep_search"] is False
    assert disabled["scraping"]["hours_old"] == PROFILE_DEFAULT_HOURS_OLD == 72
    assert disabled["scraping"]["locations"] == ["Bengaluru", "Remote"]
    assert disabled["company_preferences"] == {"tiers": ["tier_s"], "filter_mode": "selected_tiers"}
    assert disabled["title_blocklist"] == ["QA"]
    assert extract_deep_search(disabled) is False


@pytest.mark.asyncio
async def test_fetch_free_sources_preserves_postings_with_faithful_dates(monkeypatch):
    now = datetime.now(UTC)
    recent_job = {
        "job_url": "https://example.com/recent",
        "title": "Backend Engineer",
        "company": "Acme",
        "description": "Python",
        "location": "Remote",
        "site": "remotive",
        "date_posted": now - timedelta(days=2),
    }
    ten_day_old_job = {
        "job_url": "https://example.com/10d",
        "title": "Staff Engineer",
        "company": "Beta",
        "description": "Go",
        "location": "Remote",
        "site": "remotive",
        "date_posted": now - timedelta(days=10),
    }
    twenty_day_old_job = {
        "job_url": "https://example.com/20d",
        "title": "Old Engineer",
        "company": "Gamma",
        "description": "Java",
        "location": "Remote",
        "site": "remotive",
        "date_posted": now - timedelta(days=20),
    }
    undated_job = {
        "job_url": "https://example.com/undated",
        "title": "Undated Engineer",
        "company": "Delta",
        "description": "Rust",
        "location": "Remote",
        "site": "remotive",
        "date_posted": None,
    }

    async def fake_fetch_api(client, source, url, params, query, normalizer):
        return [recent_job, ten_day_old_job, twenty_day_old_job, undated_job], MagicMock(
            source=source, query=query, location="Remote", status="ok", jobs_found=4, duration_ms=1
        )

    monkeypatch.setattr("batch.ingest._fetch_api", fake_fetch_api)

    # Free APIs retain all active postings with faithful date_posted regardless of hours_old;
    # recency filtering happens at query/ranking time instead of dropping catalog jobs at ingest.
    rows_3d, _ = await _fetch_free_sources(["python"], hours_old=72, deep_search=False)
    by_url_3d = {r["job_url"]: r for r in rows_3d}
    assert set(by_url_3d) == {
        "https://example.com/recent",
        "https://example.com/10d",
        "https://example.com/20d",
        "https://example.com/undated",
    }
    assert by_url_3d["https://example.com/10d"]["date_posted"] == ten_day_old_job["date_posted"]
    assert by_url_3d["https://example.com/undated"]["date_posted"] is None

    rows_15d, _ = await _fetch_free_sources(["python"], hours_old=360, deep_search=True)
    assert {r["job_url"] for r in rows_15d} == set(by_url_3d)


@pytest.mark.asyncio
async def test_refresh_job_catalog_passes_deep_search_budget_to_jobspy(monkeypatch):
    captured: dict = {}

    def fake_scrape_jobspy(
        plan,
        *,
        results_wanted=50,
        hours_old=72,
        refresh_timeout_seconds=90.0,
        **kwargs,
    ):
        captured["results_wanted"] = results_wanted
        captured["hours_old"] = hours_old
        captured["refresh_timeout_seconds"] = refresh_timeout_seconds
        return [], []

    monkeypatch.setattr("batch.ingest.scrape_jobspy_jobs", fake_scrape_jobspy)
    monkeypatch.setattr(
        "batch.ingest._fetch_free_sources",
        AsyncMock(return_value=([], [])),
    )
    monkeypatch.setattr(
        "batch.ingest._update_query_cache",
        AsyncMock(return_value=None),
    )

    db = MagicMock()
    db.commit = AsyncMock()

    await refresh_job_catalog(
        db,
        query_plan=[SearchRequest(query="python", location="Remote")],
        force_refresh=True,
        deep_search=True,
    )

    assert captured == {
        "results_wanted": DEEP_SEARCH_RESULTS_WANTED,
        "hours_old": DEEP_SEARCH_HOURS_OLD,
        "refresh_timeout_seconds": DEEP_SEARCH_REFRESH_TIMEOUT_SECONDS,
    }
