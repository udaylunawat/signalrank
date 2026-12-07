import asyncio
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pandas as pd
from api.models import Profile, Run, RunSourceTelemetry, User
from batch import worker
from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import async_sessionmaker


async def _create_user_and_run(db, *, status="pending", lease_expires_at=None):
    user = User(email=f"worker-{status}@test.com", password_hash="hash")
    db.add(user)
    await db.flush()
    db.add(Profile(user_id=user.id, resume_text="AI platform engineer"))
    run = Run(
        user_id=user.id,
        status=status,
        lease_expires_at=lease_expires_at,
        lease_owner="dead-worker" if status == "running" else None,
    )
    db.add(run)
    await db.commit()
    return user, run


async def test_claim_next_run_recovers_expired_lease(db, test_engine):
    user, run = await _create_user_and_run(
        db,
        status="running",
        lease_expires_at=datetime.now(timezone.utc) - timedelta(minutes=1),
    )
    session_factory = async_sessionmaker(test_engine, expire_on_commit=False)

    claimed = await worker._claim_next_run(session_factory, "new-worker")

    assert claimed == (run.id, user.id)
    await db.refresh(run)
    assert run.status == "running"
    assert run.lease_owner == "new-worker"
    assert run.attempt_count == 1


async def test_claim_next_run_does_not_steal_live_lease(db, test_engine):
    await _create_user_and_run(
        db,
        status="running",
        lease_expires_at=datetime.now(timezone.utc) + timedelta(minutes=1),
    )
    session_factory = async_sessionmaker(test_engine, expire_on_commit=False)

    assert await worker._claim_next_run(session_factory, "new-worker") is None


async def test_process_run_persists_partial_source_telemetry(
    db, test_engine, monkeypatch
):
    user, run = await _create_user_and_run(db)
    session_factory = async_sessionmaker(test_engine, expire_on_commit=False)
    now = datetime.now(timezone.utc)

    async def fake_refresh(db, roles=None):
        return {
            "jobs_persisted": 0,
            "reports": [
                {
                    "source": "linkedin",
                    "query": "AI engineer",
                    "location": "India",
                    "status": "error",
                    "jobs_found": 0,
                    "duration_ms": 10,
                    "error_summary": "rate limited",
                    "started_at": now,
                    "finished_at": now,
                }
            ],
        }

    async def fake_score(**kwargs):
        return pd.DataFrame(columns=["id", "final_score"])

    monkeypatch.setattr(worker, "refresh_job_catalog", fake_refresh)
    monkeypatch.setattr(worker, "score_jobs_for_user", fake_score)

    await worker.process_run(run.id, user.id, session_factory)

    await db.refresh(run)
    assert run.status == "partial"
    assert run.stage == "complete"
    assert run.progress == 100
    assert run.job_count == 0
    assert "rate limited" in run.error_summary
    telemetry = (
        await db.execute(
            select(RunSourceTelemetry).where(RunSourceTelemetry.run_id == run.id)
        )
    ).scalar_one()
    assert telemetry.source == "linkedin"
    assert telemetry.query == "AI engineer"
    assert telemetry.status == "error"


async def test_process_run_passes_profile_roles_and_experience_to_ranker(
    db, test_engine, monkeypatch
):
    user, run = await _create_user_and_run(db)
    profile = (
        await db.execute(select(Profile).where(Profile.user_id == user.id))
    ).scalar_one()
    profile.target_roles = ["ML Platform Engineer"]
    profile.max_yoe = 6
    await db.commit()
    session_factory = async_sessionmaker(test_engine, expire_on_commit=False)
    captured = {}

    async def fake_refresh(db, roles=None, locations=None):
        captured["discovery_roles"] = roles
        return {"jobs_persisted": 0, "reports": []}

    async def fake_enrichment(*args, **kwargs):
        return SimpleNamespace(assessed=0, unknown=0, cached=0, status="success")

    async def fake_score(**kwargs):
        captured["config_overrides"] = kwargs["config_overrides"]
        return pd.DataFrame(columns=["id", "final_score"])

    monkeypatch.setattr(worker, "refresh_job_catalog", fake_refresh)
    monkeypatch.setattr(worker, "enrich_company_reputations", fake_enrichment)
    monkeypatch.setattr(worker, "score_jobs_for_user", fake_score)

    await worker.process_run(run.id, user.id, session_factory)

    assert captured["discovery_roles"] == ["ML Platform Engineer"]
    assert captured["config_overrides"] == {
        "profile_intent": {"roles": ["ML Platform Engineer"]},
        "experience": {"max_yoe": 6},
    }


async def test_process_run_recovers_from_aborted_catalog_transaction(
    db, test_engine, monkeypatch
):
    user, run = await _create_user_and_run(db)
    session_factory = async_sessionmaker(test_engine, expire_on_commit=False)

    async def fake_refresh(db, roles=None):
        await db.execute(text("select * from missing_catalog_table"))

    async def fake_score(**kwargs):
        return pd.DataFrame(columns=["id", "final_score"])

    monkeypatch.setattr(worker, "refresh_job_catalog", fake_refresh)
    monkeypatch.setattr(worker, "score_jobs_for_user", fake_score)

    await worker.process_run(run.id, user.id, session_factory)

    await db.refresh(run)
    assert run.status == "partial"
    assert run.stage == "complete"
    assert run.progress == 100
    assert run.job_count == 0
    assert "Catalog refresh failed" in run.error_summary


async def test_desktop_run_continues_when_company_enrichment_times_out(
    db, test_engine, monkeypatch
):
    user, run = await _create_user_and_run(db)
    session_factory = async_sessionmaker(test_engine, expire_on_commit=False)

    async def fake_refresh(db, roles=None):
        return {"jobs_persisted": 0, "reports": []}

    async def slow_enrichment(*args, **kwargs):
        await asyncio.sleep(1)

    async def fake_score(**kwargs):
        return pd.DataFrame(columns=["id", "final_score"])

    monkeypatch.setattr(worker, "refresh_job_catalog", fake_refresh)
    monkeypatch.setattr(worker, "enrich_company_reputations", slow_enrichment)
    monkeypatch.setattr(worker, "score_jobs_for_user", fake_score)
    monkeypatch.setattr(worker, "is_desktop_mode", lambda: True)
    monkeypatch.setattr(
        worker.settings, "desktop_company_enrichment_timeout_seconds", 0.01
    )

    await worker.process_run(run.id, user.id, session_factory)

    await db.refresh(run)
    assert run.status == "success"
    assert run.stage == "complete"


async def test_two_phase_warm_run_bulk_persists_summary_and_emits_sse(monkeypatch):
    from api.database import Base
    from api.models import JobRaw, JobResult
    from sqlalchemy.ext.asyncio import create_async_engine

    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    session_factory = async_sessionmaker(engine, expire_on_commit=False)

    async with session_factory() as db:
        user, run = await _create_user_and_run(db)
        job1 = JobRaw(
            job_url="https://example.com/j1",
            title="Senior AI Engineer",
            company="Acme",
            site="indeed",
            active=True,
        )
        job2 = JobRaw(
            job_url="https://example.com/j2",
            title="ML Engineer",
            company="Beta",
            site="remotive",
            active=True,
        )
        db.add_all([job1, job2])
        await db.commit()
        job1_id, job2_id = job1.id, job2.id

    score_calls = 0
    seen_company_targets: list[list[str]] = []
    seen_job_targets: list[list[str]] = []

    async def fake_score(**kwargs):
        nonlocal score_calls
        score_calls += 1
        return pd.DataFrame(
            [
                {
                    "id": job1_id,
                    "company": "Acme",
                    "site": "indeed",
                    "final_score": 84.5,
                    "semantic_score": 0.82,
                    "skills_score": 80.0,
                    "company_score": 75.0,
                    "seniority_score_dim": 90.0,
                    "location_score": 100.0,
                    "recency_score": 95.0,
                    "company_tier": "A",
                    "is_contract": False,
                },
                {
                    "id": job2_id,
                    "company": "Beta",
                    "site": "remotive",
                    "final_score": 62.0,
                    "semantic_score": 0.65,
                    "skills_score": 60.0,
                    "company_score": 50.0,
                    "seniority_score_dim": 80.0,
                    "location_score": 100.0,
                    "recency_score": 90.0,
                    "company_tier": "B",
                    "is_contract": False,
                },
            ]
        )

    async def fake_refresh(
        db, roles=None, locations=None, force_refresh=False, pre_embed=False
    ):
        return SimpleNamespace(
            jobs_persisted=0,
            net_new_jobs=0,
            all_cached=True,
            reports=(),
        )

    async def fake_company_enrichment(db, llm, max_companies=None, companies=None):
        seen_company_targets.append(list(companies or []))
        return SimpleNamespace(assessed=0, unknown=0, cached=2, status="complete")

    async def fake_job_enrichment(db, llm, max_jobs=None, job_ids=None):
        seen_job_targets.append(list(job_ids or []))
        return SimpleNamespace(assessed=0, unavailable=0, cached=2, status="complete")

    monkeypatch.setattr(worker, "score_jobs_for_user", fake_score)
    monkeypatch.setattr(worker, "refresh_job_catalog", fake_refresh)
    monkeypatch.setattr(worker, "enrich_company_reputations", fake_company_enrichment)
    monkeypatch.setattr(worker, "enrich_job_postings", fake_job_enrichment)

    events: list[tuple[str, dict]] = []
    async with worker.subscribe_run_events(run.id) as queue:
        await worker.process_run(run.id, user.id, session_factory)
        while not queue.empty():
            events.append(queue.get_nowait())

    async with session_factory() as db:
        refreshed_run = (await db.execute(select(Run).where(Run.id == run.id))).scalar_one()
        results = (
            await db.execute(select(JobResult).where(JobResult.run_id == run.id))
        ).scalars().all()

    assert score_calls == 1  # Warm run: no unnecessary delta re-rank
    assert len(results) == 2
    assert refreshed_run.status == "success"
    assert refreshed_run.stage == "complete"
    assert refreshed_run.phase == "complete"
    assert refreshed_run.job_count == 2
    assert refreshed_run.strong_count == 1
    assert refreshed_run.source_counts_json == {"indeed": 1, "remotive": 1}
    assert seen_company_targets == [["Acme", "Beta"]]
    assert seen_job_targets == [[job1_id, job2_id]]

    event_names = [name for name, _ in events]
    assert "phase1_ready" in event_names
    assert event_names[-1] == "complete"
    phase1_payload = dict(events)["phase1_ready"]
    assert phase1_payload["results_ready"] is True
    assert phase1_payload["results_version"] == 1
    assert phase1_payload["strong_count"] == 1
    assert phase1_payload["source_counts"] == {"indeed": 1, "remotive": 1}

    await engine.dispose()


async def test_two_phase_reranks_and_pushes_results_updated_when_enrichment_changes(
    monkeypatch,
):
    from api.database import Base
    from api.models import JobRaw
    from sqlalchemy.ext.asyncio import create_async_engine

    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    session_factory = async_sessionmaker(engine, expire_on_commit=False)

    async with session_factory() as db:
        user, run = await _create_user_and_run(db)
        job = JobRaw(
            job_url="https://example.com/enriched-job",
            title="Staff AI Engineer",
            company="Acme",
            site="linkedin",
            active=True,
        )
        db.add(job)
        await db.commit()
        job_id = job.id

    score_calls = 0

    async def fake_score(**kwargs):
        nonlocal score_calls
        score_calls += 1
        return pd.DataFrame(
            [
                {
                    "id": job_id,
                    "company": "Acme",
                    "site": "linkedin",
                    "final_score": 68.0 if score_calls == 1 else 79.0,
                }
            ]
        )

    async def fake_refresh(
        db, roles=None, locations=None, force_refresh=False, pre_embed=False
    ):
        return SimpleNamespace(
            jobs_persisted=0, net_new_jobs=0, all_cached=True, reports=()
        )

    async def fake_company_enrichment(db, llm, max_companies=None, companies=None):
        return SimpleNamespace(assessed=1, unknown=0, cached=0, status="complete")

    async def fake_job_enrichment(db, llm, max_jobs=None, job_ids=None):
        return SimpleNamespace(assessed=0, unavailable=0, cached=1, status="complete")

    monkeypatch.setattr(worker, "score_jobs_for_user", fake_score)
    monkeypatch.setattr(worker, "refresh_job_catalog", fake_refresh)
    monkeypatch.setattr(worker, "enrich_company_reputations", fake_company_enrichment)
    monkeypatch.setattr(worker, "enrich_job_postings", fake_job_enrichment)

    events: list[tuple[str, dict]] = []
    async with worker.subscribe_run_events(run.id) as queue:
        await worker.process_run(run.id, user.id, session_factory)
        while not queue.empty():
            events.append(queue.get_nowait())

    assert score_calls == 2
    event_names = [name for name, _ in events]
    assert "phase1_ready" in event_names
    assert "results_updated" in event_names
    assert event_names[-1] == "complete"
    updated_payload = [payload for name, payload in events if name == "results_updated"][0]
    assert updated_payload["results_version"] == 2
    assert updated_payload["strong_count"] == 1

    await engine.dispose()


async def test_runs_sse_events_endpoint_streams_and_enforces_auth():
    import json

    from api.auth import create_access_token
    from api.database import Base, get_db
    from api.main import app
    from httpx import ASGITransport, AsyncClient
    from sqlalchemy.ext.asyncio import create_async_engine

    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    session_factory = async_sessionmaker(engine, expire_on_commit=False)

    async with session_factory() as db:
        user = User(email="sse@test.com", password_hash="hash")
        other = User(email="other@test.com", password_hash="hash")
        db.add_all([user, other])
        await db.flush()
        run = Run(
            user_id=user.id,
            status="success",
            stage="complete",
            phase="complete",
            progress=100,
            job_count=3,
            strong_count=2,
            source_counts_json={"indeed": 3},
        )
        db.add(run)
        await db.commit()
        run_id = run.id
        token = create_access_token(user.id, user.email)
        other_token = create_access_token(other.id, other.email)

    async def override_get_db():
        async with session_factory() as session:
            yield session

    app.dependency_overrides[get_db] = override_get_db
    try:
        transport = ASGITransport(app=app)
        async with AsyncClient(transport=transport, base_url="http://test") as client:
            # Missing auth -> 403/401
            unauth = await client.get(f"/api/runs/{run_id}/events")
            assert unauth.status_code in (401, 403)

            # Wrong user -> 404
            wrong_user = await client.get(
                f"/api/runs/{run_id}/events",
                headers={"Authorization": f"Bearer {other_token}"},
            )
            assert wrong_user.status_code == 404

            # Valid user -> streams SSE complete event for completed run
            resp = await client.get(
                f"/api/runs/{run_id}/events",
                headers={"Authorization": f"Bearer {token}"},
            )
            assert resp.status_code == 200
            assert "text/event-stream" in resp.headers["content-type"]
            body = resp.text
            assert "event: complete" in body
            data_line = [
                line for line in body.splitlines() if line.startswith("data:")
            ][0]
            payload = json.loads(data_line.removeprefix("data:").strip())
            assert payload["run_id"] == run_id
            assert payload["status"] == "success"
            assert payload["strong_count"] == 2
            assert payload["source_counts"] == {"indeed": 3}

            # force_refresh flag persists on POST /api/runs/trigger
            trig = await client.post(
                "/api/runs/trigger?force_refresh=true",
                headers={"Authorization": f"Bearer {token}"},
            )
            assert trig.status_code == 202
            trig_id = trig.json()["run_id"]
            status_resp = await client.get(
                f"/api/runs/{trig_id}/status",
                headers={"Authorization": f"Bearer {token}"},
            )
            assert status_resp.status_code == 200
            assert status_resp.json()["force_refresh"] is True
    finally:
        app.dependency_overrides.clear()
        await engine.dispose()
