from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy import text
from sqlalchemy.dialects import postgresql
from sqlalchemy.ext.asyncio import async_sessionmaker

from api.database import DESKTOP_SCHEMA_VERSION, _build_engine, get_db, initialize_database
from api.main import app
from api.models import CompanyReputation, Embedding, JobFeedback, JobRaw, JobResult, Run
from api.routes.jobs import (
    _build_fts5_query,
    _build_pg_weighted_fts_exprs,
    _build_text_filters,
)
from batch import context as batch_context
from domain.embeddings import (
    build_job_embedding_text,
    embedding_model_cache_key,
    fingerprint_text,
)


@pytest.fixture
async def catalog_runtime(tmp_path):
    db_path = tmp_path / "catalog_test.db"
    engine = _build_engine(f"sqlite+aiosqlite:///{db_path}")
    await initialize_database(engine)
    session_factory = async_sessionmaker(engine, expire_on_commit=False)

    async def override_get_db():
        async with session_factory() as session:
            yield session

    app.dependency_overrides[get_db] = override_get_db
    try:
        async with session_factory() as session:
            async with AsyncClient(
                transport=ASGITransport(app=app), base_url="http://test"
            ) as async_client:
                yield async_client, session
    finally:
        app.dependency_overrides.pop(get_db, None)
        await engine.dispose()


@pytest.fixture
async def client(catalog_runtime):
    async_client, _ = catalog_runtime
    return async_client


@pytest.fixture
async def db(catalog_runtime):
    _, session = catalog_runtime
    return session


@pytest.fixture
async def auth_token(client):
    await client.post(
        "/api/auth/register",
        json={"email": "cataloguser@test.com", "password": "pass"},
    )
    r = await client.post(
        "/api/auth/login",
        json={"email": "cataloguser@test.com", "password": "pass"},
    )
    return r.json()["access_token"]


@pytest.fixture
def patched_company_tiers(monkeypatch):
    """Provide deterministic curated company tiers independent of base.yaml edits."""
    base_cfg = {
        "company_scoring": {
            "aliases": {
                "google india": "google",
                "stripe inc": "stripe",
            },
            "tier_s": ["Stripe", "Google", "Anthropic"],
            "tier_a": ["Databricks", "Cloudflare"],
            "tier_b": ["Atlassian"],
            "tier_c": ["Regional Bank"],
            "tier_d": ["BodyShop Staffing"],
        }
    }
    monkeypatch.setattr("api.routes.jobs.load_base_config", lambda: base_cfg)
    yield base_cfg
    batch_context.reset_base_config()


async def _get_user_id(client, token: str) -> str:
    res = await client.get("/api/profile", headers={"Authorization": f"Bearer {token}"})
    assert res.status_code == 200
    return res.json()["user_id"]


async def _seed_large_catalog(db, user_id: str, total_active: int = 520):
    now = datetime.now(UTC)
    run = Run(
        user_id=user_id,
        status="success",
        finished_at=now,
        job_count=11,
    )
    db.add(run)

    # CompanyReputation rows:
    # - AI assessed Tier S for "Linear"
    # - Failed invalid_response for "Stripe" (should fall back to curated Tier S)
    # - Manual override Tier A for "Figma"
    db.add_all(
        [
            CompanyReputation(
                canonical_name="linear",
                display_name="Linear",
                reputation_score=96.0,
                reputation_tier="S",
                confidence=0.92,
                rationale="Top product engineering team",
                assessment_status="assessed",
            ),
            CompanyReputation(
                canonical_name="stripe",
                display_name="Stripe",
                reputation_score=None,
                reputation_tier="unknown",
                confidence=0.0,
                rationale="invalid_response",
                assessment_status="invalid_response",
            ),
            CompanyReputation(
                canonical_name="figma",
                display_name="Figma",
                reputation_score=88.0,
                reputation_tier="A",
                confidence=0.5,
                rationale="Manual override",
                assessment_status="unknown",
                manual_override=True,
            ),
        ]
    )

    special_specs = [
        # (company, canonical, title, location, site, days_ago, description, score_if_ranked)
        (
            "Linear",
            "linear",
            "Staff Distributed Systems Engineer",
            "San Francisco, CA",
            "ashby",
            0.5,
            "Build ultra-fast sync engine using Rust and WebAssembly.",
            82.0,
        ),
        (
            "Stripe, Inc.",
            None,  # Intentionally NULL canonical_company to test fallback canonicalization
            "Senior Payments Platform Engineer",
            "Remote - US",
            "greenhouse",
            2,
            "Design resilient payment ledgers with Kubernetes and Kafka.",
            91.0,
        ),
        (
            "Google India",
            "google",
            "Machine Learning Infrastructure Engineer",
            "Bengaluru, India",
            "greenhouse",
            5,
            "Scale TPU inference clusters and distributed training pipelines.",
            None,  # Unranked in user's run!
        ),
        (
            "Databricks",
            "databricks",
            "Data Platform Architect",
            "Remote",
            "greenhouse",
            10,
            "Work on Spark internals and delta lakehouse storage engine.",
            82.0,
        ),
        (
            "Figma",
            "figma",
            "Frontend Graphics Engineer",
            "New York, NY",
            "lever",
            12,
            "WebGL canvas rendering with TypeScript and C++.",
            None,
        ),
        (
            "Atlassian",
            "atlassian",
            "Backend Reliability Engineer",
            "Sydney, Australia",
            "lever",
            20,
            "Operate Jira cloud microservices at scale.",
            74.0,
        ),
        (
            "BodyShop Staffing",
            "bodyshop staffing",
            "Java Consultant",
            "Austin, TX",
            "indeed",
            1,
            "Client-site consulting engagement with legacy enterprise stack.",
            82.0,
        ),
    ]

    jobs: list[JobRaw] = []
    ranked_specs: list[tuple[JobRaw, float]] = []

    for idx, (comp, canon, title, loc, site, days_ago, desc, score) in enumerate(
        special_specs
    ):
        job = JobRaw(
            job_url=f"https://example.com/special/{idx}",
            title=title,
            company=comp,
            canonical_company=canon,
            location=loc,
            site=site,
            date_posted=now - timedelta(days=days_ago),
            description=desc,
            active=True,
        )
        jobs.append(job)
        if score is not None:
            ranked_specs.append((job, score))

    # Add remaining synthetic active jobs so total_active >= 520
    sites = ("indeed", "remotive", "himalayas", "jobicy", "greenhouse")
    remaining = total_active - len(special_specs)
    for i in range(remaining):
        site = sites[i % len(sites)]
        days_ago = 40 if i >= 50 else (i % 25) + 1
        desc = (
            "Unique quantum-telemetry observability platform built in Go."
            if i == 17
            else f"Standard software engineering role number {i} building web services."
        )
        job = JobRaw(
            job_url=f"https://example.com/bulk/{i}",
            title=f"Software Engineer {i}",
            company=f"StartupCo {i % 40}",
            canonical_company=f"startupco {i % 40}",
            location="Remote" if i % 2 == 0 else "London, UK",
            site=site,
            date_posted=now - timedelta(days=days_ago),
            description=desc,
            active=True,
        )
        jobs.append(job)
        if i < 6:
            ranked_specs.append((job, 60.0 + i))

    # Add an inactive job that must NOT appear in catalog or catalog_total
    inactive_job = JobRaw(
        job_url="https://example.com/inactive/1",
        title="Archived Role",
        company="Google",
        canonical_company="google",
        location="Remote",
        site="greenhouse",
        date_posted=now,
        description="Should not appear in catalog.",
        active=False,
    )
    db.add_all(jobs + [inactive_job])
    await db.flush()

    for job, score in ranked_specs:
        db.add(
            JobResult(
                run_id=run.id,
                user_id=user_id,
                job_id=job.id,
                final_score=score,
                semantic_score=score,
                skills_score=score,
                company_score=40.0,
                company_tier="default",
            )
        )
    await db.commit()
    return run, jobs, inactive_job


async def test_catalog_scope_across_520_jobs_facets_and_pagination(
    client, auth_token, db, patched_company_tiers
):
    user_id = await _get_user_id(client, auth_token)
    run, _, _ = await _seed_large_catalog(db, user_id, total_active=520)
    headers = {"Authorization": f"Bearer {auth_token}"}

    # Default scope="matches" returns only the 11 ranked jobs, but includes catalog_total=520
    matches_res = await client.get("/api/jobs", headers=headers)
    assert matches_res.status_code == 200
    matches_data = matches_res.json()
    assert matches_data["scope"] == "matches"
    assert matches_data["total"] == 11
    assert matches_data["matches_total"] == 11
    assert matches_data["catalog_total"] == 520
    assert matches_data["run_id"] == str(run.id)
    assert set(matches_data["tier_counts"].keys()) == {
        "tier_s",
        "tier_a",
        "tier_b",
        "tier_c",
        "tier_d",
        "default",
    }
    assert sum(matches_data["tier_counts"].values()) == 11

    # scope="catalog" returns all 520 active jobs paginated
    cat_p1 = await client.get(
        "/api/jobs",
        params={"scope": "catalog", "page": 1, "limit": 50},
        headers=headers,
    )
    assert cat_p1.status_code == 200
    p1_data = cat_p1.json()
    assert p1_data["scope"] == "catalog"
    assert p1_data["total"] == 520
    assert p1_data["catalog_total"] == 520
    assert p1_data["matches_total"] == 11
    assert len(p1_data["jobs"]) == 50
    assert sum(p1_data["tier_counts"].values()) == 520
    assert p1_data["tier_counts"]["tier_s"] == 3  # Linear (AI), Stripe (curated), Google India (curated)
    assert p1_data["tier_counts"]["tier_a"] == 2  # Databricks (curated), Figma (manual override)
    assert p1_data["tier_counts"]["tier_b"] == 1  # Atlassian
    assert p1_data["tier_counts"]["tier_d"] == 1  # BodyShop Staffing
    assert sum(p1_data["source_counts"].values()) == 520
    assert p1_data["source_counts"]["ashby"] == 1
    assert p1_data["source_counts"]["lever"] == 2

    # Ranked jobs appear first in default sort="match", followed by unranked jobs with final_score=None
    assert p1_data["jobs"][0]["company"] == "Stripe, Inc."
    assert p1_data["jobs"][0]["final_score"] == 91.0
    assert p1_data["jobs"][0]["company_tier"] == "tier_s"
    assert p1_data["jobs"][0]["company_reputation_source"] == "curated_baseline"

    # Tie on final_score=82.0 broken by company_score DESC: Linear (96) > Databricks (85) > BodyShop Staffing (15)
    tied_82 = [j["company"] for j in p1_data["jobs"] if j["final_score"] == 82.0]
    assert tied_82 == ["Linear", "Databricks", "BodyShop Staffing"]

    # Unranked top companies (Google India Tier S, Figma Tier A) appear right after ranked jobs
    unranked = [j for j in p1_data["jobs"] if j["final_score"] is None]
    assert unranked[0]["company"] == "Google India"
    assert unranked[0]["company_tier"] == "tier_s"
    assert unranked[1]["company"] == "Figma"
    assert unranked[1]["company_tier"] == "tier_a"
    assert unranked[1]["company_reputation_source"] == "manual_override"

    # Verify deep page pagination beyond 200 rows works cleanly
    cat_p11 = await client.get(
        "/api/jobs",
        params={"scope": "catalog", "page": 11, "limit": 50},
        headers=headers,
    )
    assert cat_p11.status_code == 200
    assert cat_p11.json()["total"] == 520
    assert len(cat_p11.json()["jobs"]) == 20


async def test_catalog_top_companies_sort_and_tier_filters(
    client, auth_token, db, patched_company_tiers
):
    user_id = await _get_user_id(client, auth_token)
    await _seed_large_catalog(db, user_id, total_active=520)
    headers = {"Authorization": f"Bearer {auth_token}"}

    # sort="top_companies" orders by company_score DESC, then final_score DESC
    top_sort = await client.get(
        "/api/jobs",
        params={"scope": "catalog", "sort": "top_companies", "limit": 10},
        headers=headers,
    )
    assert top_sort.status_code == 200
    top_companies = [j["company"] for j in top_sort.json()["jobs"][:6]]
    # Stripe (curated 100, ranked 91), Google India (curated 100, unranked),
    # Linear (uncovered AI 96), Figma (manual 88), Databricks (curated 80), Atlassian (curated 58)
    assert top_companies == [
        "Stripe, Inc.",
        "Google India",
        "Linear",
        "Figma",
        "Databricks",
        "Atlassian",
    ]

    # tiers="top" -> tier_s + tier_a
    tiers_top = await client.get(
        "/api/jobs",
        params={"scope": "catalog", "tiers": "top", "sort": "top_companies"},
        headers=headers,
    )
    assert tiers_top.status_code == 200
    assert tiers_top.json()["total"] == 5
    assert {j["company_tier"] for j in tiers_top.json()["jobs"]} == {"tier_s", "tier_a"}

    # tiers="tier_s,tier_a" and tiers="S,A" produce identical results
    tiers_explicit = await client.get(
        "/api/jobs",
        params={"scope": "catalog", "tiers": "tier_s,tier_a", "sort": "top_companies"},
        headers=headers,
    )
    tiers_short = await client.get(
        "/api/jobs",
        params={"scope": "catalog", "tiers": "S,A", "sort": "top_companies"},
        headers=headers,
    )
    assert [j["id"] for j in tiers_explicit.json()["jobs"]] == [
        j["id"] for j in tiers_top.json()["jobs"]
    ]
    assert [j["id"] for j in tiers_short.json()["jobs"]] == [
        j["id"] for j in tiers_top.json()["jobs"]
    ]

    # tiers filter also works in scope="matches"
    matches_top = await client.get(
        "/api/jobs",
        params={"scope": "matches", "tiers": "top"},
        headers=headers,
    )
    assert matches_top.status_code == 200
    assert {j["company"] for j in matches_top.json()["jobs"]} == {
        "Linear",
        "Stripe, Inc.",
        "Databricks",
    }


async def test_catalog_search_description_date_range_location_and_source(
    client, auth_token, db, patched_company_tiers
):
    user_id = await _get_user_id(client, auth_token)
    await _seed_large_catalog(db, user_id, total_active=520)
    headers = {"Authorization": f"Bearer {auth_token}"}

    # q matching ONLY description text (not in title/company/location)
    desc_fts = await client.get(
        "/api/jobs",
        params={"scope": "catalog", "q": "WebAssembly"},
        headers=headers,
    )
    assert desc_fts.status_code == 200
    assert desc_fts.json()["total"] == 1
    assert desc_fts.json()["jobs"][0]["company"] == "Linear"

    # q matching another unranked job's description text
    desc_bulk = await client.get(
        "/api/jobs",
        params={"scope": "catalog", "q": "quantum-telemetry"},
        headers=headers,
    )
    assert desc_bulk.status_code == 200
    assert desc_bulk.json()["total"] == 1
    assert desc_bulk.json()["jobs"][0]["title"] == "Software Engineer 17"

    # date_range="24h"
    recent_24h = await client.get(
        "/api/jobs",
        params={"scope": "catalog", "date_range": "24h"},
        headers=headers,
    )
    assert recent_24h.status_code == 200
    assert recent_24h.json()["total"] == 1
    assert recent_24h.json()["jobs"][0]["company"] == "Linear"

    # date_range="7d" includes Linear (0.5d), BodyShop (1d), Stripe (2d), Google India (5d) + bulk <= 7d
    recent_7d = await client.get(
        "/api/jobs",
        params={"scope": "catalog", "date_range": "7d", "tiers": "top"},
        headers=headers,
    )
    assert recent_7d.status_code == 200
    assert {j["company"] for j in recent_7d.json()["jobs"]} == {
        "Linear",
        "Stripe, Inc.",
        "Google India",
    }

    # location + source filters
    loc_res = await client.get(
        "/api/jobs",
        params={"scope": "catalog", "location": "Bengaluru", "source": "greenhouse"},
        headers=headers,
    )
    assert loc_res.status_code == 200
    assert loc_res.json()["total"] == 1
    assert loc_res.json()["jobs"][0]["company"] == "Google India"

    # min_score in catalog scope excludes unranked jobs
    min_score_res = await client.get(
        "/api/jobs",
        params={"scope": "catalog", "min_score": 85},
        headers=headers,
    )
    assert min_score_res.status_code == 200
    assert min_score_res.json()["total"] == 1
    assert min_score_res.json()["jobs"][0]["company"] == "Stripe, Inc."


async def test_catalog_works_before_any_user_scan_and_job_detail_fallback(
    client, auth_token, db, patched_company_tiers
):
    user_id = await _get_user_id(client, auth_token)
    _, jobs, inactive_job = await _seed_large_catalog(db, user_id, total_active=50)

    # Register a brand-new second user with ZERO runs
    await client.post(
        "/api/auth/register",
        json={"email": "freshuser@test.com", "password": "pass"},
    )
    login = await client.post(
        "/api/auth/login",
        json={"email": "freshuser@test.com", "password": "pass"},
    )
    fresh_headers = {"Authorization": f"Bearer {login.json()['access_token']}"}

    # Default matches scope reports matches_total=0 but catalog_total=50
    matches_empty = await client.get("/api/jobs", headers=fresh_headers)
    assert matches_empty.status_code == 200
    assert matches_empty.json()["total"] == 0
    assert matches_empty.json()["matches_total"] == 0
    assert matches_empty.json()["catalog_total"] == 50

    # Catalog scope works immediately with Top Companies sorted to the top
    cat_fresh = await client.get(
        "/api/jobs",
        params={"scope": "catalog", "sort": "top_companies", "limit": 5},
        headers=fresh_headers,
    )
    assert cat_fresh.status_code == 200
    data = cat_fresh.json()
    assert data["total"] == 50
    assert data["jobs"][0]["company"] == "Stripe, Inc."
    assert data["jobs"][0]["final_score"] is None
    assert data["jobs"][0]["company_tier"] == "tier_s"

    # Add private feedback for user 1 on Stripe job to ensure no cross-user leakage
    stripe_job = next(j for j in jobs if j.company == "Stripe, Inc.")
    db.add(
        JobFeedback(
            user_id=user_id,
            job_id=stripe_job.id,
            value="relevant",
            reason="great_fit",
        )
    )
    await db.commit()

    # GET /api/jobs/{job_id} catalog fallback for unranked user returns 200 with final_score=None & no leakage
    detail_res = await client.get(f"/api/jobs/{stripe_job.id}", headers=fresh_headers)
    assert detail_res.status_code == 200
    detail = detail_res.json()
    assert detail["id"] == str(stripe_job.id)
    assert detail["final_score"] is None
    assert detail["run_id"] is None
    assert detail["feedback"] is None
    assert detail["company_tier"] == "tier_s"
    assert detail["company_reputation_source"] == "curated_baseline"
    assert "Kubernetes" in detail["description"]

    # Inactive job still returns 404 on fallback
    inactive_res = await client.get(
        f"/api/jobs/{inactive_job.id}", headers=fresh_headers
    )
    assert inactive_res.status_code == 404


async def test_sqlite_legacy_desktop_db_startup_migration_and_catalog_search(
    tmp_path, patched_company_tiers
):
    """Existing SQLite desktop DBs missing jobs_raw.canonical_company migrate safely on startup."""
    db_path = tmp_path / "legacy_desktop.db"
    engine = _build_engine(f"sqlite+aiosqlite:///{db_path}")

    # Simulate pre-migration desktop SQLite schema WITHOUT jobs_raw.canonical_company
    async with engine.begin() as conn:
        await conn.execute(
            text(
                "CREATE TABLE jobs_raw ("
                "id CHAR(36) PRIMARY KEY, "
                "job_url TEXT UNIQUE NOT NULL, "
                "title VARCHAR(500), "
                "company VARCHAR(255), "
                "description TEXT, "
                "location VARCHAR(255), "
                "site VARCHAR(100), "
                "date_posted DATETIME, "
                "embedding BLOB, "
                "ingested_at DATETIME DEFAULT CURRENT_TIMESTAMP, "
                "first_seen DATETIME DEFAULT CURRENT_TIMESTAMP, "
                "last_seen DATETIME DEFAULT CURRENT_TIMESTAMP, "
                "last_verified DATETIME DEFAULT CURRENT_TIMESTAMP, "
                "active BOOLEAN DEFAULT 1)"
            )
        )
        await conn.execute(
            text(
                "INSERT INTO jobs_raw (id, job_url, title, company, description, location, site, date_posted, active) "
                "VALUES ('11111111-1111-1111-1111-111111111111', 'https://example.com/sqlite-1', "
                "'Staff Systems Engineer', 'Stripe', 'Distributed Rust consensus systems', "
                "'Remote', 'greenhouse', :now, 1)"
            ),
            {"now": datetime.now(UTC)},
        )

    # Startup initialization must add canonical_company, backfill it, and create indexes
    await initialize_database(engine)

    async with engine.connect() as conn:
        cols = {
            row[1]
            for row in (await conn.execute(text("PRAGMA table_info(jobs_raw)"))).all()
        }
        assert "canonical_company" in cols
        backfilled = (
            await conn.execute(
                text(
                    "SELECT canonical_company FROM jobs_raw "
                    "WHERE id='11111111-1111-1111-1111-111111111111'"
                )
            )
        ).scalar_one()
        assert backfilled == "stripe"

    # Exercise full-catalog API against SQLite engine (including description LIKE search + date_range)
    session_factory = async_sessionmaker(engine, expire_on_commit=False)

    async def override_get_db():
        async with session_factory() as session:
            yield session

    app.dependency_overrides[get_db] = override_get_db
    try:
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://test"
        ) as sqlite_client:
            await sqlite_client.post(
                "/api/auth/register",
                json={"email": "sqlite@test.com", "password": "pass"},
            )
            login = await sqlite_client.post(
                "/api/auth/login",
                json={"email": "sqlite@test.com", "password": "pass"},
            )
            headers = {"Authorization": f"Bearer {login.json()['access_token']}"}

            res = await sqlite_client.get(
                "/api/jobs",
                params={
                    "scope": "catalog",
                    "q": "consensus",
                    "tiers": "top",
                    "date_range": "24h",
                    "sort": "top_companies",
                },
                headers=headers,
            )
            assert res.status_code == 200
            payload = res.json()
            assert payload["total"] == 1
            assert payload["catalog_total"] == 1
            assert payload["jobs"][0]["company"] == "Stripe"
            assert payload["jobs"][0]["company_tier"] == "tier_s"
    finally:
        app.dependency_overrides.pop(get_db, None)
        await engine.dispose()


def test_postgresql_text_filter_uses_tsvector_plainto_tsquery_and_ilike_fallback():
    fake_pg_db = SimpleNamespace(
        get_bind=lambda: SimpleNamespace(dialect=SimpleNamespace(name="postgresql"))
    )
    pg_fts_filter, ilike_filter = _build_text_filters(fake_pg_db, "distributed rust")
    assert pg_fts_filter is not None
    assert ilike_filter is not None

    pg_sql = str(
        pg_fts_filter.compile(
            dialect=postgresql.dialect(), compile_kwargs={"literal_binds": True}
        )
    )
    assert "setweight(to_tsvector('english', coalesce(jobs_raw.title, '')), 'A')" in pg_sql
    assert "setweight(to_tsvector('english', coalesce(jobs_raw.company, '')), 'B')" in pg_sql
    assert "plainto_tsquery('english'" in pg_sql
    assert "left(coalesce(jobs_raw.description, ''), 4000)" in pg_sql

    _, pg_rank = _build_pg_weighted_fts_exprs("distributed rust")
    rank_sql = str(
        pg_rank.compile(
            dialect=postgresql.dialect(), compile_kwargs={"literal_binds": True}
        )
    )
    assert "ts_rank_cd(" in rank_sql
    assert "plainto_tsquery('english'" in rank_sql

    fallback_sql = str(
        ilike_filter.compile(
            dialect=postgresql.dialect(), compile_kwargs={"literal_binds": True}
        )
    )
    assert "jobs_raw.description ILIKE" in fallback_sql


async def test_fts5_multiword_special_chars_exact_stem_and_catalog_filtered_total(
    client, auth_token, db, patched_company_tiers
):
    user_id = await _get_user_id(client, auth_token)
    await _seed_large_catalog(db, user_id, total_active=60)
    # Add a job with C++ / Node.js in description and non-adjacent multi-word tokens
    now = datetime.now(UTC)
    db.add(
        JobRaw(
            job_url="https://example.com/special/cpp-node",
            title="Staff Backend Platform Architect",
            company="Anthropic",
            canonical_company="anthropic",
            location="San Francisco, CA",
            site="greenhouse",
            date_posted=now - timedelta(days=1),
            description="Build distributed consensus engines in C++ / Node.js (senior) with high throughput.",
            active=True,
        )
    )
    await db.commit()
    headers = {"Authorization": f"Bearer {auth_token}"}

    # 1. Multi-word non-adjacent query matches via FTS5 (raw LIKE would return 0!)
    mw_res = await client.get(
        "/api/jobs",
        params={"scope": "catalog", "q": "staff backend distributed"},
        headers=headers,
    )
    assert mw_res.status_code == 200
    mw_data = mw_res.json()
    assert mw_data["search_mode"] == "fts5"
    assert mw_data["total"] == 1
    assert mw_data["catalog_filtered_total"] == 1
    assert mw_data["jobs"][0]["company"] == "Anthropic"

    # 2. FTS5 special-character & operator safety (never raises OperationalError)
    for tricky_q in (
        "C++ / Node.js (senior)",
        'foo"bar OR NOT NEAR:baz* -intern +lead',
        "+++///---",
    ):
        res = await client.get(
            "/api/jobs",
            params={"scope": "catalog", "q": tricky_q},
            headers=headers,
        )
        assert res.status_code == 200
    cpp_res = await client.get(
        "/api/jobs",
        params={"scope": "catalog", "q": "C++ / Node.js (senior)"},
        headers=headers,
    )
    assert cpp_res.json()["total"] == 1
    assert cpp_res.json()["jobs"][0]["company"] == "Anthropic"

    # Verify sanitizer unit helper directly
    assert _build_fts5_query("C++ / Node.js (senior)", prefix=True) == '"c" "node"* "js" "senior"*'
    assert _build_fts5_query("engineer", prefix=False) == '"engineer"'
    assert _build_fts5_query("+++///", prefix=True) is None

    # 3. sort="top_companies" + date_range="7d" exact-stem FTS5 path (Porter-stemmed)
    exact_stem_res = await client.get(
        "/api/jobs",
        params={
            "scope": "catalog",
            "q": "engineer",
            "sort": "top_companies",
            "date_range": "7d",
            "tiers": "top",
        },
        headers=headers,
    )
    assert exact_stem_res.status_code == 200
    es_data = exact_stem_res.json()
    assert es_data["search_mode"] == "fts5"
    assert es_data["total"] >= 3  # Stripe, Google India, Linear (all within 7d & Tier S)
    assert es_data["jobs"][0]["company"] == "Stripe, Inc."

    # 4. UX2 catalog_filtered_total in scope="matches"
    # "Google India" and "Anthropic" are NOT in user's ranked matches, only in catalog!
    matches_q = await client.get(
        "/api/jobs",
        params={"scope": "matches", "q": "distributed"},
        headers=headers,
    )
    assert matches_q.status_code == 200
    mq_data = matches_q.json()
    assert mq_data["scope"] == "matches"
    assert mq_data["total"] == 1  # Only Linear is in matches
    assert mq_data["catalog_filtered_total"] == 3  # Linear + Google India + Anthropic in catalog!

    # Matches with tiers="top" also computes full catalog_filtered_total across all active jobs_raw
    matches_tiers = await client.get(
        "/api/jobs",
        params={"scope": "matches", "tiers": "top"},
        headers=headers,
    )
    assert matches_tiers.status_code == 200
    mt_data = matches_tiers.json()
    assert mt_data["total"] == 3  # Linear, Stripe, Databricks in matches
    assert mt_data["catalog_filtered_total"] == 6  # + Google India, Figma, Anthropic in catalog!

    # Matches with no filters sets catalog_filtered_total == catalog_total
    matches_plain = await client.get("/api/jobs", headers=headers)
    assert matches_plain.status_code == 200
    assert matches_plain.json()["catalog_filtered_total"] == matches_plain.json()["catalog_total"]
    assert matches_plain.json()["search_mode"] is None


async def test_opportunistic_s4_hybrid_rrf_semantic_recall_and_uncapped_total(
    client, auth_token, db, patched_company_tiers, monkeypatch
):
    import numpy as np

    user_id = await _get_user_id(client, auth_token)
    now = datetime.now(UTC)

    # Create 225 jobs matching "python" lexically (to prove total is NEVER capped at 200!)
    # plus 1 semantic-only conceptual job with ZERO lexical overlap ("ML Serving Specialist")
    cfg = batch_context.load_base_config()
    cfg_fp = embedding_model_cache_key(cfg)

    jobs: list[JobRaw] = []
    for i in range(225):
        jobs.append(
            JobRaw(
                job_url=f"https://example.com/rrf/py-{i}",
                title=f"Python Backend Engineer {i}",
                company="Databricks" if i < 5 else f"BulkCo {i % 10}",
                canonical_company="databricks" if i < 5 else f"bulkco {i % 10}",
                location="Remote",
                site="greenhouse",
                date_posted=now - timedelta(days=i % 5),
                description="Build scalable Python APIs and backend services.",
                active=True,
            )
        )

    conceptual_job = JobRaw(
        job_url="https://example.com/rrf/semantic-only",
        title="GPU Kernel & Model Serving Specialist",
        company="Anthropic",
        canonical_company="anthropic",
        location="San Francisco, CA",
        site="ashby",
        date_posted=now - timedelta(days=1),
        description="Optimize transformer decoding throughput and KV-cache quantization.",
        active=True,
    )
    jobs.append(conceptual_job)
    db.add_all(jobs)
    await db.flush()

    # Deterministic 384-dim unit vectors:
    # - conceptual_job aligns closely with conceptual query [1, 0, 0, ...]
    # - bulk python jobs have orthogonal vector [0, 1, 0, ...]
    vec_conceptual = [1.0] + [0.0] * 383
    vec_bulk = [0.0, 1.0] + [0.0] * 382

    seen_fps: set[str] = set()
    emb_rows: list[Embedding] = []
    for job in jobs:
        fp = fingerprint_text(
            build_job_embedding_text(
                title=job.title or "", description=job.description or "", cfg=cfg
            )
        )
        if fp not in seen_fps:
            seen_fps.add(fp)
            emb_rows.append(
                Embedding(
                    text_fp=fp,
                    cfg_fp=cfg_fp,
                    vector=vec_conceptual if job is conceptual_job else vec_bulk,
                )
            )
    db.add_all(emb_rows)
    await db.commit()

    class FakeWarmEmbedder:
        _initialized = True

        def embed(self, texts):
            q = texts[0].lower()
            if "llm inference" in q:
                return np.asarray([vec_conceptual], dtype=np.float32)
            return np.asarray([vec_bulk], dtype=np.float32)

    monkeypatch.setattr("api.routes.jobs._get_warm_embedding_engine", lambda: FakeWarmEmbedder())
    headers = {"Authorization": f"Bearer {auth_token}"}

    # 1. Conceptual query finds Anthropic job purely via vector RRF despite 0 lexical overlap!
    sem_res = await client.get(
        "/api/jobs",
        params={"scope": "catalog", "q": "llm inference latency"},
        headers=headers,
    )
    assert sem_res.status_code == 200
    sem_data = sem_res.json()
    assert sem_data["search_mode"] == "hybrid_rrf"
    assert sem_data["total"] == 1
    assert sem_data["jobs"][0]["company"] == "Anthropic"

    # 2. Broad lexical query with 225 matches + date_range="7d":
    #    Audit #42 pitfall #1 fix: total MUST be 225 (never capped at 200!)
    #    Audit #42 pitfall #2 fix: date_range="7d" executes exact-stem path cleanly
    broad_res = await client.get(
        "/api/jobs",
        params={"scope": "catalog", "q": "python", "date_range": "7d", "limit": 20},
        headers=headers,
    )
    assert broad_res.status_code == 200
    broad_data = broad_res.json()
    assert broad_data["search_mode"] == "hybrid_rrf"
    assert broad_data["total"] == 225
    assert len(broad_data["jobs"]) == 20


async def test_sqlite_v6_trigram_fts_auto_rebuilds_to_v7_porter_unicode61(
    tmp_path, patched_company_tiers
):
    """Upgrading a v6 Desktop SQLite DB (trigram FTS without description) rebuilds FTS5 cleanly."""
    db_path = tmp_path / "v6_desktop.db"
    engine = _build_engine(f"sqlite+aiosqlite:///{db_path}")

    # Initialize fresh DB, then downgrade it to simulate a legacy v6 trigram FTS5 table
    await initialize_database(engine)
    async with engine.begin() as conn:
        for stmt in (
            "DROP TRIGGER IF EXISTS jobs_raw_fts_ai",
            "DROP TRIGGER IF EXISTS jobs_raw_fts_ad",
            "DROP TRIGGER IF EXISTS jobs_raw_fts_au",
            "DROP TABLE IF EXISTS jobs_raw_fts",
        ):
            await conn.execute(text(stmt))
        await conn.execute(
            text(
                "CREATE VIRTUAL TABLE jobs_raw_fts USING fts5("
                "title, company, location, content='jobs_raw', content_rowid='rowid', tokenize='trigram')"
            )
        )
        await conn.execute(
            text("UPDATE desktop_schema_version SET version=6 WHERE id=1")
        )
        await conn.execute(
            text(
                "INSERT INTO jobs_raw (id, job_url, title, company, canonical_company, description, location, site, active) "
                "VALUES ('22222222-2222-2222-2222-222222222222', 'https://example.com/v6-1', "
                "'Distributed Systems Engineer', 'Stripe', 'stripe', "
                "'Architecting low-latency consensus ledgers', 'Remote', 'greenhouse', 1)"
            )
        )
        # Also test NULL location & description rebuild safety
        await conn.execute(
            text(
                "INSERT INTO jobs_raw (id, job_url, title, company, canonical_company, description, location, site, active) "
                "VALUES ('33333333-3333-3333-3333-333333333333', 'https://example.com/v6-2', "
                "'Generalist Role', 'Acme', 'acme', NULL, NULL, 'indeed', 1)"
            )
        )

    # Re-run startup init -> must upgrade schema v6 -> v7 and rebuild porter unicode61 FTS5!
    await initialize_database(engine)

    async with engine.connect() as conn:
        version = (
            await conn.execute(text("SELECT version FROM desktop_schema_version WHERE id=1"))
        ).scalar_one()
        assert version == DESKTOP_SCHEMA_VERSION == 7

        fts_sql = (
            await conn.execute(
                text(
                    "SELECT sql FROM sqlite_master WHERE type='table' AND name='jobs_raw_fts'"
                )
            )
        ).scalar_one()
        assert "porter unicode61" in fts_sql.lower()
        assert "description" in fts_sql.lower()

        # Verify rebuilt FTS5 immediately matches stemmed multi-word description tokens!
        hits = (
            await conn.execute(
                text(
                    "SELECT j.id FROM jobs_raw j "
                    "WHERE j.rowid IN (SELECT rowid FROM jobs_raw_fts WHERE jobs_raw_fts MATCH '\"stripe\" \"ledger\"')"
                )
            )
        ).all()
        assert [str(r[0]) for r in hits] == ["22222222-2222-2222-2222-222222222222"]

    await engine.dispose()


async def test_authoritative_curated_reputation_supersedes_stale_job_results(
    client, auth_token, db
):
    """Live curated_baseline/manual_override supersedes stale pre-fix JobResult tiers & scores."""
    user_id = await _get_user_id(client, auth_token)
    now = datetime.now(UTC)

    run = Run(user_id=user_id, status="success", finished_at=now, job_count=5)
    db.add(run)

    # Poisoned non-manual AI row claiming Deloitte is Tier S (curated base.yaml says tier_d)
    db.add(
        CompanyReputation(
            canonical_name="deloitte",
            display_name="Deloitte",
            reputation_score=92.0,
            reputation_tier="S",
            confidence=0.95,
            rationale="Stale poisoned AI row",
            assessment_status="assessed",
            manual_override=False,
        )
    )

    specs = [
        # (company, canonical, stale_tier, stale_score, final_score)
        ("Deloitte", "deloitte", "tier_s", 88.0, 75.0),
        ("HCLTech", "hcltech", "tier_a", 74.0, 72.0),
        ("Palantir", "palantir", "tier_a", 80.0, 81.0),
        ("Dropbox", "dropbox", "tier_a", 70.13, 76.0),
        ("StartupAlpha", "startupalpha", "tier_a", 76.0, 70.0),
    ]
    jobs: dict[str, JobRaw] = {}
    for idx, (comp, canon, _, _, _) in enumerate(specs):
        job = JobRaw(
            job_url=f"https://example.com/stale/{idx}",
            title=f"Software Engineer {idx}",
            company=comp,
            canonical_company=canon,
            location="Remote",
            site="greenhouse",
            date_posted=now - timedelta(days=1),
            description=f"Role at {comp}.",
            active=True,
        )
        jobs[comp] = job
        db.add(job)
    await db.flush()

    for comp, _, stale_tier, stale_score, final_score in specs:
        db.add(
            JobResult(
                run_id=run.id,
                user_id=user_id,
                job_id=jobs[comp].id,
                final_score=final_score,
                company_tier=stale_tier,
                company_score=stale_score,
            )
        )
    await db.commit()

    headers = {"Authorization": f"Bearer {auth_token}"}

    # Verify BOTH scope="catalog" and scope="matches"
    for scope in ("catalog", "matches"):
        res = await client.get(
            "/api/jobs",
            params={"scope": scope, "sort": "top_companies", "limit": 20},
            headers=headers,
        )
        assert res.status_code == 200
        data = res.json()
        by_comp = {j["company"]: j for j in data["jobs"]}

        assert by_comp["Palantir"]["company_tier"] == "tier_s"
        assert by_comp["Palantir"]["company_score"] == 100.0
        assert by_comp["Palantir"]["company_reputation_source"] == "curated_baseline"

        assert by_comp["Dropbox"]["company_tier"] == "tier_b"
        assert by_comp["Dropbox"]["company_score"] == 58.0
        assert by_comp["Dropbox"]["company_reputation_source"] == "curated_baseline"

        assert by_comp["Deloitte"]["company_tier"] == "tier_d"
        assert by_comp["Deloitte"]["company_score"] == 10.0
        assert by_comp["Deloitte"]["company_reputation_source"] == "curated_baseline"

        assert by_comp["HCLTech"]["company_tier"] == "tier_d"
        assert by_comp["HCLTech"]["company_score"] == 10.0
        assert by_comp["HCLTech"]["company_reputation_source"] == "curated_baseline"

        # Palantir (100.0) sorts #1; Deloitte & HCLTech (10.0) sort at the very bottom!
        ordered_companies = [j["company"] for j in data["jobs"]]
        assert ordered_companies[0] == "Palantir"
        assert set(ordered_companies[-2:]) == {"Deloitte", "HCLTech"}

        # tier_counts reflects authoritative curated tiers (not stale tier_s/tier_a)
        assert data["tier_counts"]["tier_s"] == 1
        assert data["tier_counts"]["tier_b"] == 1
        assert data["tier_counts"]["tier_d"] == 2

        # tiers="top" MUST exclude stale Deloitte (tier_d), HCLTech (tier_d), Dropbox (tier_b)!
        top_res = await client.get(
            "/api/jobs",
            params={"scope": scope, "tiers": "top", "sort": "top_companies"},
            headers=headers,
        )
        assert top_res.status_code == 200
        top_comps = {j["company"] for j in top_res.json()["jobs"]}
        assert "Palantir" in top_comps
        assert "Deloitte" not in top_comps
        assert "HCLTech" not in top_comps
        assert "Dropbox" not in top_comps

        # tiers="tier_d" MUST include Deloitte & HCLTech!
        d_res = await client.get(
            "/api/jobs",
            params={"scope": scope, "tiers": "tier_d"},
            headers=headers,
        )
        assert d_res.status_code == 200
        assert {j["company"] for j in d_res.json()["jobs"]} == {"Deloitte", "HCLTech"}

    # GET /api/jobs/{job_id} ALSO supersedes stale JobResult on Deloitte
    detail_res = await client.get(
        f"/api/jobs/{jobs['Deloitte'].id}", headers=headers
    )
    assert detail_res.status_code == 200
    detail = detail_res.json()
    assert detail["company_tier"] == "tier_d"
    assert detail["company_score"] == 10.0
    assert detail["company_reputation_source"] == "curated_baseline"



