from datetime import UTC, datetime, timedelta

import httpx
import pytest
from api.database import Base
from api.models import JobRaw, SourceQueryCache
from batch import catalog_sync, ingest
from batch.sources.amazon_jobs import (
    AMAZON_CACHE_SOURCE,
    fetch_amazon_jobs,
    normalize_amazon_payload,
)
from batch.sources.ats_direct import (
    ATS_CACHE_TTL_SECONDS,
    ATS_NEGATIVE_CACHE_TTL_SECONDS,
    ATS_PROVIDERS,
    CompanyBoard,
    fetch_ats_direct_jobs,
    load_company_boards,
    normalize_ashby_payload,
    normalize_greenhouse_payload,
    normalize_lever_payload,
    normalize_smartrecruiters_payload,
    reset_board_registry_cache,
)
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine


def test_company_boards_registry_loads_and_validates():
    reset_board_registry_cache()
    boards = load_company_boards()
    assert len(boards) >= 100
    providers_present = {board.provider for board in boards}
    assert providers_present == set(ATS_PROVIDERS)

    # Every (provider, slug) pair is unique and priority-ordered
    keys = [(b.provider, b.slug.casefold()) for b in boards]
    assert len(keys) == len(set(keys))
    priorities = [b.priority for b in boards]
    assert priorities == sorted(priorities)

    # Key global & India product companies + all 15 newly verified slugs are present
    names = {b.company for b in boards}
    for expected in (
        "Stripe",
        "Databricks",
        "Cloudflare",
        "Anthropic",
        "OpenAI",
        "Razorpay",
        "Groww",
        "CRED",
        "Palantir",
        "Freshworks",
        "Datadog",
        "Samsara",
        "Zoox",
        "Reddit",
        "Lyft",
        "Instacart",
        "Mercor",
        "Gusto",
        "Dropbox",
        "Chime",
        "Benchling",
        "Duolingo",
        "Vanta",
        "Twitch",
        "Squarespace",
    ):
        assert expected in names

    # All 11 dead 404 slugs from Experiment A have been pruned
    slug_pairs = set(keys)
    for dead_pair in (
        ("ashby", "lindy"),
        ("greenhouse", "hightouch"),
        ("greenhouse", "confluent"),
        ("greenhouse", "parloa"),
        ("greenhouse", "retool"),
        ("greenhouse", "wayve"),
        ("greenhouse", "getyourguide"),
        ("greenhouse", "doordash"),
        ("greenhouse", "blackforestlabs"),
        ("lever", "clarity-ai"),
        ("lever", "plaid"),
    ):
        assert dead_pair not in slug_pairs


def test_greenhouse_prefers_curated_board_company_over_api_drift():
    rubrik_board = CompanyBoard("Rubrik", "rubrik", "greenhouse", "rubrik")
    rows = normalize_greenhouse_payload(
        {
            "jobs": [
                {
                    "absolute_url": "https://boards.greenhouse.io/rubrik/jobs/9001",
                    "title": "Staff Distributed Systems Engineer",
                    "company_name": "Rubrik Job Board",
                    "location": {"name": "Bengaluru, India"},
                    "content": "<p>Build zero-trust data security systems.</p>",
                    "first_published": "2026-11-25T09:00:00Z",
                }
            ]
        },
        rubrik_board,
    )
    assert len(rows) == 1
    assert rows[0]["company"] == "Rubrik"
    assert rows[0]["canonical_company"] == "rubrik"


def test_parse_greenhouse_ashby_lever_smartrecruiters_fixtures():
    aliases = {"google india": "google", "stripe": "stripe"}

    gh_board = CompanyBoard("Stripe", "stripe", "greenhouse", "stripe")
    gh_rows = normalize_greenhouse_payload(
        {
            "jobs": [
                {
                    "absolute_url": "https://boards.greenhouse.io/stripe/jobs/123?utm_source=test&gh_jid=123",
                    "title": "Senior Staff Engineer",
                    "location": {"name": "Remote - US"},
                    "content": "<p>Build <strong>payments</strong> infrastructure.</p>",
                    "first_published": "2026-11-01T10:00:00Z",
                }
            ]
        },
        gh_board,
        aliases=aliases,
    )
    assert len(gh_rows) == 1
    assert gh_rows[0]["site"] == "greenhouse"
    assert gh_rows[0]["job_url"] == "https://boards.greenhouse.io/stripe/jobs/123?gh_jid=123"
    assert gh_rows[0]["company"] == "Stripe"
    assert gh_rows[0]["canonical_company"] == "stripe"
    assert gh_rows[0]["description"] == "Build payments infrastructure."
    assert gh_rows[0]["is_remote"] is True
    assert gh_rows[0]["date_posted"] == datetime(2026, 11, 1, 10, 0, tzinfo=UTC)

    ashby_board = CompanyBoard("Linear", "linear", "ashby", "linear")
    ashby_rows = normalize_ashby_payload(
        {
            "jobs": [
                {
                    "jobUrl": "https://jobs.ashbyhq.com/linear/abc-1?ref=board",
                    "title": "Product Designer",
                    "location": "San Francisco",
                    "secondaryLocations": [{"location": "London"}],
                    "isRemote": True,
                    "descriptionPlain": "Design fast issue tracking workflows.",
                    "publishedAt": "2026-11-10T08:30:00Z",
                },
                {
                    "jobUrl": "https://jobs.ashbyhq.com/linear/unlisted",
                    "title": "Hidden Role",
                    "isListed": False,
                },
            ]
        },
        ashby_board,
        aliases=aliases,
    )
    assert len(ashby_rows) == 1
    assert ashby_rows[0]["site"] == "ashby"
    assert ashby_rows[0]["job_url"] == "https://jobs.ashbyhq.com/linear/abc-1"
    assert ashby_rows[0]["location"] == "San Francisco; London (Remote)"
    assert ashby_rows[0]["is_remote"] is True
    assert ashby_rows[0]["canonical_company"] == "linear"

    lever_board = CompanyBoard("CRED", "cred", "lever", "cred", region="india")
    lever_rows = normalize_lever_payload(
        [
            {
                "hostedUrl": "https://jobs.lever.co/cred/job-99?utm_medium=social",
                "text": "Corporate Legal Counsel",
                "categories": {"location": "Bengaluru, India"},
                "workplaceType": "hybrid",
                "descriptionPlain": "Lead fintech regulatory counsel.",
                "lists": [
                    {"text": "Requirements", "content": "<li>5+ years corporate law</li>"}
                ],
                "createdAt": 1762000000000,
            }
        ],
        lever_board,
        aliases=aliases,
    )
    assert len(lever_rows) == 1
    assert lever_rows[0]["site"] == "lever"
    assert lever_rows[0]["job_url"] == "https://jobs.lever.co/cred/job-99"
    assert lever_rows[0]["is_remote"] is False
    assert "Requirements" in (lever_rows[0]["description"] or "")
    assert lever_rows[0]["date_posted"] is not None
    assert lever_rows[0]["date_posted"].tzinfo == UTC

    sr_board = CompanyBoard(
        "Freshworks", "freshworks", "smartrecruiters", "Freshworks", region="india"
    )
    sr_rows = normalize_smartrecruiters_payload(
        {
            "totalFound": 1,
            "content": [
                {
                    "id": "744000001",
                    "name": "Enterprise Account Executive",
                    "location": {
                        "city": "Chennai",
                        "region": "Tamil Nadu",
                        "country": "India",
                        "remote": False,
                    },
                    "releasedDate": "2026-10-15T12:00:00Z",
                    "department": {"label": "Sales"},
                    "experienceLevel": {"label": "Mid-Senior level"},
                }
            ],
        },
        sr_board,
        aliases=aliases,
    )
    assert len(sr_rows) == 1
    assert sr_rows[0]["site"] == "smartrecruiters"
    assert (
        sr_rows[0]["job_url"]
        == "https://jobs.smartrecruiters.com/Freshworks/744000001"
    )
    assert sr_rows[0]["location"] == "Chennai, Tamil Nadu, India"
    assert "Sales" in (sr_rows[0]["description"] or "")
    assert sr_rows[0]["canonical_company"] == "freshworks"


@pytest.mark.asyncio
async def test_ats_ingestion_is_role_agnostic_and_handles_partial_failures():
    boards = [
        CompanyBoard("Stripe", "stripe", "greenhouse", "stripe"),
        CompanyBoard("BrokenCo", "brokenco", "greenhouse", "broken-404"),
        CompanyBoard("SlowCo", "slowco", "ashby", "slow-board"),
        CompanyBoard("CRED", "cred", "lever", "cred", region="india"),
    ]

    async def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if "broken-404" in url:
            return httpx.Response(404, json={"error": "not found"})
        if "slow-board" in url:
            raise httpx.ReadTimeout("timed out")
        if "greenhouse.io/v1/boards/stripe" in url:
            return httpx.Response(
                200,
                json={
                    "jobs": [
                        {
                            "absolute_url": "https://boards.greenhouse.io/stripe/jobs/1",
                            "title": "Enterprise Account Executive",
                            "location": {"name": "New York"},
                            "content": "Close enterprise SaaS deals.",
                        },
                        {
                            "absolute_url": "https://boards.greenhouse.io/stripe/jobs/2",
                            "title": "Clinical Operations Nurse",
                            "location": {"name": "Remote"},
                            "content": "Coordinate employee health operations.",
                        },
                    ]
                },
            )
        if "lever.co/v0/postings/cred" in url:
            return httpx.Response(
                200,
                json=[
                    {
                        "hostedUrl": "https://jobs.lever.co/cred/3",
                        "text": "Brand Designer",
                        "categories": {"location": "Bengaluru"},
                        "descriptionPlain": "Own brand identity systems.",
                    }
                ],
            )
        return httpx.Response(500)

    transport = httpx.MockTransport(handler)
    async with httpx.AsyncClient(transport=transport) as client:
        rows, reports = await fetch_ats_direct_jobs(
            boards=boards,
            concurrency=4,
            per_board_timeout=5.0,
            overall_timeout=15.0,
            client=client,
        )

    titles = {row["title"] for row in rows}
    # Non-engineering roles are preserved alongside all other active postings
    assert titles == {
        "Enterprise Account Executive",
        "Clinical Operations Nurse",
        "Brand Designer",
    }
    by_slug = {report.query: report for report in reports}
    assert by_slug["stripe"].status == "success"
    assert by_slug["stripe"].jobs_found == 2
    assert by_slug["cred"].status == "success"
    assert by_slug["cred"].jobs_found == 1
    assert by_slug["broken-404"].status == "error"
    assert "404" in (by_slug["broken-404"].error_summary or "")
    assert by_slug["slow-board"].status == "error"


@pytest.mark.asyncio
async def test_ats_source_query_cache_six_hour_ttl(monkeypatch):
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    factory = async_sessionmaker(engine, expire_on_commit=False)

    test_boards = [
        CompanyBoard("Stripe", "stripe", "greenhouse", "stripe"),
        CompanyBoard("Linear", "linear", "ashby", "linear"),
    ]
    ats_calls = 0

    async def fake_ats_sources(*, boards=None, skip_keys=None, **kwargs):
        nonlocal ats_calls
        ats_calls += 1
        skipped = skip_keys or set()
        rows = []
        reports = []
        for board in boards or []:
            key = (
                board.cache_source.casefold(),
                board.slug.casefold(),
                board.region.casefold(),
            )
            if key in skipped:
                continue
            url = f"https://example.com/{board.provider}/{board.slug}/1"
            rows.append(
                {
                    "job_url": url,
                    "title": f"Role at {board.company}",
                    "company": board.company,
                    "canonical_company": board.canonical_name,
                    "description": "Build great products.",
                    "location": "Remote",
                    "site": board.provider,
                    "date_posted": datetime.now(UTC) - timedelta(days=45),
                }
            )
            reports.append(
                ingest.SourceReport(
                    source=board.cache_source,
                    query=board.slug,
                    location=board.region,
                    status="success",
                    jobs_found=1,
                    duration_ms=10,
                    job_urls=(url,),
                )
            )
        return rows, reports

    async def fake_free_sources(queries, **kwargs):
        return [], [
            ingest.SourceReport(
                source="remotive",
                query=None,
                location="Remote",
                status="empty",
                jobs_found=0,
                duration_ms=1,
            )
        ]

    def fake_jobspy(plan, **kwargs):
        return [], []

    monkeypatch.setattr(ingest, "load_company_boards", lambda **kw: list(test_boards))
    monkeypatch.setattr(ingest, "_fetch_ats_sources", fake_ats_sources)
    monkeypatch.setattr(ingest, "_fetch_free_sources", fake_free_sources)
    monkeypatch.setattr(ingest, "scrape_jobspy_jobs", fake_jobspy)

    async with factory() as db:
        first = await ingest.refresh_job_catalog(
            db,
            roles=[],
            include_ats=True,
            ats_cache_ttl_seconds=ATS_CACHE_TTL_SECONDS,
        )
        assert first.jobs_persisted == 2
        assert first.net_new_jobs == 2
        assert first.all_cached is False
        assert ats_calls == 1

        # Verify SourceQueryCache recorded ats:* entries
        cache_rows = (
            await db.execute(
                select(SourceQueryCache).where(
                    SourceQueryCache.source.in_(("ats:greenhouse", "ats:ashby"))
                )
            )
        ).scalars().all()
        assert len(cache_rows) == 2

        # Second call within 6-hour TTL skips all ATS HTTP calls
        second = await ingest.refresh_job_catalog(
            db,
            roles=[],
            include_ats=True,
            ats_cache_ttl_seconds=ATS_CACHE_TTL_SECONDS,
        )
        assert second.all_cached is True
        assert ats_calls == 1
        ats_cached = [
            r for r in second.reports if r.source.startswith("ats:")
        ]
        assert len(ats_cached) == 2
        assert all(r.status == "cached" for r in ats_cached)

        # force_refresh=True bypasses the 6-hour cache
        third = await ingest.refresh_job_catalog(
            db,
            roles=[],
            include_ats=True,
            force_refresh=True,
        )
        assert third.all_cached is False
        assert ats_calls == 2

    await engine.dispose()


@pytest.mark.asyncio
async def test_free_sources_preserve_older_postings_and_canonical_company_upsert(
    monkeypatch,
):
    now = datetime.now(UTC)
    old_job = {
        "job_url": "https://example.com/old-posting",
        "title": "Principal Product Manager",
        "company": "Google India Pvt. Ltd.",
        "description": "Own global product roadmap.",
        "location": "Bengaluru, India",
        "site": "remotive",
        "date_posted": now - timedelta(days=45),
    }

    async def fake_fetch_api(client, source, url, params, query, normalizer):
        return [old_job], ingest.SourceReport(
            source=source,
            query=query,
            location="Remote",
            status="success",
            jobs_found=1,
            duration_ms=2,
            job_urls=(old_job["job_url"],),
        )

    monkeypatch.setattr(ingest, "_fetch_api", fake_fetch_api)

    rows, _ = await ingest._fetch_free_sources(["product manager"], hours_old=72)
    assert any(r["job_url"] == "https://example.com/old-posting" for r in rows)

    # Verify _prepare_db_row computes canonical_company using aliases
    prepared = ingest._prepare_db_row(
        old_job,
        aliases={"google india": "google"},
        include_canonical_company=True,
    )
    assert prepared["canonical_company"] == "google"

    # Verify persist_jobs writes cleanly to SQLite (including canonical_company when present)
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    factory = async_sessionmaker(engine, expire_on_commit=False)

    async with factory() as db:
        result = await ingest.persist_jobs(
            db,
            [old_job],
            aliases={"google india": "google"},
        )
        assert result.jobs_persisted == 1
        assert result.net_new_jobs == 1
        saved = (
            await db.execute(
                select(JobRaw).where(JobRaw.job_url == old_job["job_url"])
            )
        ).scalar_one()
        assert saved.title == "Principal Product Manager"
        if hasattr(saved, "canonical_company"):
            assert saved.canonical_company == "google"

    await engine.dispose()


def test_expanded_scan_budgets_and_query_plan():
    hours, results, timeout = ingest.resolve_scan_budget(deep_search=False)
    assert hours == ingest.DEFAULT_SCAN_HOURS_OLD == 72
    assert results == ingest.DEFAULT_RESULTS_WANTED == 150
    assert timeout == ingest.JOBSPY_REFRESH_TIMEOUT_SECONDS == 90.0

    deep_hours, deep_results, deep_timeout = ingest.resolve_scan_budget(
        deep_search=True
    )
    assert deep_hours == ingest.DEEP_SEARCH_HOURS_OLD == 360
    assert deep_results == ingest.DEEP_SEARCH_RESULTS_WANTED == 300
    assert deep_timeout == ingest.DEEP_SEARCH_REFRESH_TIMEOUT_SECONDS == 180.0

    roles = [
        "Senior Product Manager",
        "Staff Backend Engineer",
        "Lead Data Scientist",
        "Principal ML Engineer",
        "Staff Platform Engineer",
    ]
    plan = ingest.build_query_plan(roles, locations=["Bengaluru", "Remote"])
    assert len(plan) == ingest.DEFAULT_MAX_QUERIES == 8

    deep_plan = ingest.build_query_plan(
        roles,
        locations=["Bengaluru", "Remote"],
        max_queries=ingest.DEEP_SEARCH_MAX_QUERIES,
    )
    assert len(deep_plan) == ingest.DEEP_SEARCH_MAX_QUERIES == 10


@pytest.mark.asyncio
async def test_catalog_sync_on_demand_sqlite(monkeypatch):
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    factory = async_sessionmaker(engine, expire_on_commit=False)

    boards = [CompanyBoard("Stripe", "stripe", "greenhouse", "stripe")]
    monkeypatch.setattr(catalog_sync, "load_company_boards", lambda **kw: list(boards))

    async def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "jobs": [
                    {
                        "absolute_url": "https://boards.greenhouse.io/stripe/jobs/777",
                        "title": "Operations Analyst",
                        "location": {"name": "Dublin, Ireland"},
                        "content": "<p>Support global risk operations.</p>",
                        "first_published": "2026-11-20T00:00:00Z",
                    }
                ]
            },
        )

    transport = httpx.MockTransport(handler)
    async with httpx.AsyncClient(transport=transport) as client:
        async with factory() as db:
            first = await catalog_sync.sync_catalog(
                db,
                providers=["greenhouse"],
                client=client,
            )
            assert first.jobs_persisted == 1
            assert first.net_new_jobs == 1
            assert first.all_cached is False

            count = (
                await db.execute(select(func.count()).select_from(JobRaw))
            ).scalar()
            assert count == 1

            second = await catalog_sync.sync_catalog(
                db,
                providers=["greenhouse"],
                client=client,
            )
            assert second.all_cached is True

    await engine.dispose()


@pytest.mark.asyncio
async def test_ats_negative_cache_skips_404_boards_for_two_hours(monkeypatch):
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    factory = async_sessionmaker(engine, expire_on_commit=False)

    boards = [
        CompanyBoard("Stripe", "stripe", "greenhouse", "stripe"),
        CompanyBoard("DeadCo", "deadco", "greenhouse", "dead-404"),
    ]
    monkeypatch.setattr(catalog_sync, "load_company_boards", lambda **kw: list(boards))

    http_hits: list[str] = []

    async def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        http_hits.append(url)
        if "dead-404" in url:
            return httpx.Response(404, json={"error": "not found"})
        return httpx.Response(
            200,
            json={
                "jobs": [
                    {
                        "absolute_url": "https://boards.greenhouse.io/stripe/jobs/501",
                        "title": "Backend Engineer",
                        "location": {"name": "Remote"},
                        "content": "<p>Build payment APIs.</p>",
                    }
                ]
            },
        )

    transport = httpx.MockTransport(handler)
    async with httpx.AsyncClient(transport=transport) as client:
        async with factory() as db:
            # Cold sync: hits both stripe (200) and dead-404 (404)
            first = await catalog_sync.sync_catalog(
                db, providers=["greenhouse"], client=client
            )
            assert first.jobs_persisted == 1
            assert first.all_cached is False
            assert len(http_hits) == 2

            # Verify negative cache row persisted for dead-404
            dead_cache = (
                await db.execute(
                    select(SourceQueryCache).where(
                        SourceQueryCache.source == "ats:greenhouse",
                        SourceQueryCache.query_norm == "dead-404",
                    )
                )
            ).scalar_one()
            assert dead_cache.status == "error"
            assert dead_cache.jobs_found == 0

            # Warm repeat within 2h skips BOTH healthy and 404 boards (0 HTTP calls)
            second = await catalog_sync.sync_catalog(
                db, providers=["greenhouse"], client=client
            )
            assert second.all_cached is True
            assert len(http_hits) == 2

            # After 2h negative TTL expires, ONLY dead-404 is re-probed; stripe stays cached (6h TTL)
            dead_cache.last_fetched_at = datetime.now(UTC) - timedelta(
                seconds=ATS_NEGATIVE_CACHE_TTL_SECONDS + 300
            )
            await db.commit()

            third = await catalog_sync.sync_catalog(
                db, providers=["greenhouse"], client=client
            )
            assert third.all_cached is False
            assert len(http_hits) == 3
            assert "dead-404" in http_hits[-1]

    await engine.dispose()


@pytest.mark.asyncio
async def test_amazon_jobs_connector_offline_pagination_and_caching():
    page_calls: list[int] = []

    async def handler(request: httpx.Request) -> httpx.Response:
        offset = int(request.url.params.get("offset", "0"))
        page_calls.append(offset)
        if offset == 0:
            return httpx.Response(
                200,
                json={
                    "hits": 3,
                    "jobs": [
                        {
                            "title": "Senior Distributed Systems Engineer",
                            "job_path": "/en/jobs/280001/senior-distributed-systems-engineer?utm_source=test",
                            "normalized_location": "Bengaluru, KA, IND",
                            "description": "<p>Build AWS storage services.</p>",
                            "basic_qualifications": "5+ years distributed systems.",
                            "preferred_qualifications": "Rust or Go.",
                            "posted_date": "November 15, 2026",
                        },
                        {
                            "title": "Supply Chain Program Manager",
                            "job_path": "/en/jobs/280002/supply-chain-program-manager",
                            "location": "Virtual, US",
                            "location_type": "VIRTUAL",
                            "description_short": "Lead fulfillment network planning.",
                            "posted_date": "2026-11-20T00:00:00Z",
                        },
                    ],
                },
            )
        if offset == 2:
            return httpx.Response(
                200,
                json={
                    "hits": 3,
                    "jobs": [
                        {
                            "title": "Corporate Counsel",
                            "job_path": "/en/jobs/280003/corporate-counsel",
                            "city": "Seattle",
                            "state": "WA",
                            "country_code": "USA",
                            "description": "Advise global retail teams.",
                            "posted_date": "Nov 22, 2026",
                        }
                    ],
                },
            )
        return httpx.Response(503)

    # Pure normalizer check
    sample = normalize_amazon_payload(
        {
            "jobs": [
                {
                    "title": "Product Manager",
                    "job_path": "/en/jobs/1/pm?ref=xyz",
                    "normalized_location": "Hyderabad, India",
                    "description": "<p>Own Alexa features.</p>",
                    "posted_date": "November 15, 2026",
                }
            ]
        }
    )
    assert len(sample) == 1
    assert sample[0]["site"] == "amazon"
    assert sample[0]["company"] == "Amazon"
    assert sample[0]["canonical_company"] == "amazon"
    assert sample[0]["job_url"] == "https://www.amazon.jobs/en/jobs/1/pm"
    assert sample[0]["date_posted"] == datetime(2026, 11, 15, 0, 0, tzinfo=UTC)

    # Paginated fetch + role-agnostic preservation
    transport = httpx.MockTransport(handler)
    async with httpx.AsyncClient(transport=transport) as client:
        rows, report = await fetch_amazon_jobs(
            max_jobs=10,
            page_size=2,
            per_page_timeout=5.0,
            overall_timeout=15.0,
            client=client,
        )
        assert report.source == AMAZON_CACHE_SOURCE
        assert report.status == "success"
        assert len(rows) == 3
        assert page_calls == [0, 2]
        assert {r["title"] for r in rows} == {
            "Senior Distributed Systems Engineer",
            "Supply Chain Program Manager",
            "Corporate Counsel",
        }
        remote_row = next(r for r in rows if r["title"] == "Supply Chain Program Manager")
        assert remote_row["is_remote"] is True
        assert "Basic Qualifications:" in (rows[0]["description"] or "")

        # End-to-end catalog_sync with provider="amazon" + 6h cache hit
        engine = create_async_engine("sqlite+aiosqlite:///:memory:")
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        factory = async_sessionmaker(engine, expire_on_commit=False)

        page_calls.clear()
        async with factory() as db:
            first = await catalog_sync.sync_catalog(
                db,
                providers=["amazon"],
                amazon_max_jobs=2,
                client=client,
            )
            assert first.jobs_persisted == 2
            assert first.all_cached is False
            assert len(page_calls) == 1

            second = await catalog_sync.sync_catalog(
                db,
                providers=["amazon"],
                amazon_max_jobs=2,
                client=client,
            )
            assert second.all_cached is True
            assert len(page_calls) == 1

        await engine.dispose()
