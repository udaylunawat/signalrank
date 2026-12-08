import asyncio
from datetime import UTC, datetime, timedelta

import numpy as np
import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import async_sessionmaker

import api.main as api_main
from api.config import settings
from api.database import _build_engine, get_db, initialize_database
from api.main import app, lifespan
from api.models import Embedding, JobRaw, Profile, User
from api.routes import desktop
from batch import context as batch_context
from domain.embeddings import (
    build_job_embedding_text,
    embedding_model_cache_key,
    fingerprint_text,
)


@pytest.fixture
async def sqlite_api_runtime(tmp_path, monkeypatch):
    monkeypatch.delenv("SIGNALRANK_LOW_MEMORY_MODE", raising=False)
    monkeypatch.setattr(settings, "signalrank_low_memory_mode", "auto")
    monkeypatch.setattr(settings, "low_memory_mode", "auto")
    monkeypatch.setattr("api.config.detect_total_ram_gb", lambda: 16.0)
    monkeypatch.setattr("api.routes.profile.detect_total_ram_gb", lambda: 16.0)

    db_path = tmp_path / "low_memory_api.db"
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
                transport=ASGITransport(app=app), base_url="http://127.0.0.1:8000"
            ) as client:
                yield client, session, engine, session_factory
    finally:
        app.dependency_overrides.pop(get_db, None)
        await engine.dispose()


async def _register_and_login(client: AsyncClient, email: str) -> str:
    reg = await client.post(
        "/api/auth/register", json={"email": email, "password": "pass"}
    )
    assert reg.status_code in (200, 201)
    login = await client.post(
        "/api/auth/login", json={"email": email, "password": "pass"}
    )
    assert login.status_code == 200
    return login.json()["access_token"]


async def test_profile_low_memory_mode_roundtrip_and_override_preservation(
    sqlite_api_runtime,
):
    client, db, _, _ = sqlite_api_runtime
    token = await _register_and_login(client, "lowmem@test.com")
    headers = {"Authorization": f"Bearer {token}"}

    # Default is "auto" on 16 GB host -> effective False, max_open_tabs None
    initial = await client.get("/api/profile", headers=headers)
    assert initial.status_code == 200
    data = initial.json()
    assert data["low_memory_mode"] == "auto"
    assert data["effective_low_memory_mode"] is False
    assert data["system_ram_gb"] == 16.0
    assert data["max_open_tabs"] is None
    assert data["profile"]["low_memory_mode"] == "auto"
    assert data["profile"]["effective_low_memory_mode"] is False

    # Seed an extension key to verify PATCH /api/profile preserves extension data + low_memory_mode
    ext_facts = await client.put(
        "/api/extension/facts",
        headers=headers,
        json={"autofill_facts": {"city": "Bengaluru"}},
    )
    assert ext_facts.status_code == 200

    # Turn ON via PATCH /api/profile
    on_resp = await client.patch(
        "/api/profile", json={"low_memory_mode": "on"}, headers=headers
    )
    assert on_resp.status_code == 200
    after_on = (await client.get("/api/profile", headers=headers)).json()
    assert after_on["low_memory_mode"] == "on"
    assert after_on["effective_low_memory_mode"] is True
    assert after_on["max_open_tabs"] == 1
    assert after_on["profile"]["low_memory_mode"] == "on"
    assert after_on["profile"]["effective_low_memory_mode"] is True
    assert after_on["profile"]["max_open_tabs"] == 1

    # Patch unrelated config_overrides -> must preserve low_memory_mode AND extension autofill_facts!
    other_patch = await client.patch(
        "/api/profile",
        json={"config_overrides": {"company_preferences": {"tiers": ["tier_s"]}}},
        headers=headers,
    )
    assert other_patch.status_code == 200
    after_other = (await client.get("/api/profile", headers=headers)).json()
    assert after_other["low_memory_mode"] == "on"
    assert after_other["effective_low_memory_mode"] is True
    assert (
        after_other["profile"]["config_overrides"]["autofill_facts"]["city"]
        == "Bengaluru"
    )

    # Turn OFF explicitly (even if host RAM drops to 8.0 GB, user "off" wins)
    off_resp = await client.patch(
        "/api/profile", json={"low_memory_mode": "off"}, headers=headers
    )
    assert off_resp.status_code == 200
    after_off = (await client.get("/api/profile", headers=headers)).json()
    assert after_off["low_memory_mode"] == "off"
    assert after_off["effective_low_memory_mode"] is False
    assert after_off["max_open_tabs"] is None

    # Extension status reflects the exact same low-memory fields
    ext_status = (await client.get("/api/extension/status", headers=headers)).json()
    assert ext_status["low_memory_mode"] == "off"
    assert ext_status["effective_low_memory_mode"] is False
    assert ext_status["system_ram_gb"] == 16.0
    assert ext_status["max_open_tabs"] is None

    await client.patch("/api/profile", json={"low_memory_mode": "on"}, headers=headers)
    ext_status_on = (await client.get("/api/extension/status", headers=headers)).json()
    assert ext_status_on["low_memory_mode"] == "on"
    assert ext_status_on["effective_low_memory_mode"] is True
    assert ext_status_on["max_open_tabs"] == 1


async def test_desktop_status_exposes_low_memory_mode_fields(
    tmp_path, monkeypatch
):
    monkeypatch.delenv("SIGNALRANK_LOW_MEMORY_MODE", raising=False)
    monkeypatch.setattr(settings, "signalrank_low_memory_mode", "auto")
    monkeypatch.setattr(settings, "low_memory_mode", "auto")
    monkeypatch.setattr("api.config.detect_total_ram_gb", lambda: 8.0)
    monkeypatch.setattr("api.routes.profile.detect_total_ram_gb", lambda: 8.0)

    db_path = tmp_path / "desktop_lowmem.db"
    engine = _build_engine(f"sqlite+aiosqlite:///{db_path}")
    await initialize_database(engine)
    session_factory = async_sessionmaker(engine, expire_on_commit=False)

    monkeypatch.setattr(settings, "signalrank_mode", "desktop")
    monkeypatch.setattr(settings, "signalrank_app_data_dir", str(tmp_path))
    monkeypatch.setattr(settings, "signalrank_desktop_bootstrap_token", "desk-tok")
    monkeypatch.setattr(settings, "nextauth_secret", "a" * 32)
    monkeypatch.setattr(desktop, "_session_openrouter_key", "")
    monkeypatch.setattr(desktop, "_keyring_load_task", None)
    monkeypatch.setattr(desktop, "_load_keyring_key", lambda: "")

    async def override_get_db():
        async with session_factory() as session:
            yield session

    app.dependency_overrides[get_db] = override_get_db
    try:
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://127.0.0.1"
        ) as client:
            resp = await client.get(
                "/api/desktop/status",
                headers={"X-SignalRank-Desktop-Token": "desk-tok"},
            )
            assert resp.status_code == 200
            payload = resp.json()
            assert payload["mode"] == "desktop"
            assert payload["low_memory_mode"] == "auto"
            assert payload["effective_low_memory_mode"] is True
            assert payload["system_ram_gb"] == 8.0
            assert payload["max_open_tabs"] == 1
    finally:
        app.dependency_overrides.pop(get_db, None)
        await engine.dispose()


async def test_sqlite_low_memory_pragmas_vs_standard_pragmas(tmp_path, monkeypatch):
    monkeypatch.delenv("SIGNALRANK_LOW_MEMORY_MODE", raising=False)
    monkeypatch.setattr(settings, "signalrank_low_memory_mode", "auto")

    # Low-memory mode ON -> cache_size=-8000, mmap_size=0, temp_store=1 (FILE)
    monkeypatch.setattr(settings, "low_memory_mode", "on")
    low_eng = _build_engine(f"sqlite+aiosqlite:///{tmp_path / 'low.db'}")
    try:
        async with low_eng.connect() as conn:
            cache_size = (await conn.execute(text("PRAGMA cache_size"))).scalar()
            mmap_size = (await conn.execute(text("PRAGMA mmap_size"))).scalar()
            temp_store = (await conn.execute(text("PRAGMA temp_store"))).scalar()
        assert cache_size == -8000
        assert mmap_size == 0
        assert temp_store == 1  # FILE
    finally:
        await low_eng.dispose()

    # Low-memory mode OFF -> cache_size=-64000, mmap_size=268435456, temp_store=2 (MEMORY)
    monkeypatch.setattr(settings, "low_memory_mode", "off")
    std_eng = _build_engine(f"sqlite+aiosqlite:///{tmp_path / 'std.db'}")
    try:
        async with std_eng.connect() as conn:
            cache_size = (await conn.execute(text("PRAGMA cache_size"))).scalar()
            mmap_size = (await conn.execute(text("PRAGMA mmap_size"))).scalar()
            temp_store = (await conn.execute(text("PRAGMA temp_store"))).scalar()
        assert cache_size == -64000
        assert mmap_size == 268435456
        assert temp_store == 2  # MEMORY
    finally:
        await std_eng.dispose()


async def test_jobs_catalog_skips_hybrid_rrf_in_low_memory_mode(
    sqlite_api_runtime, monkeypatch
):
    client, db, _, _ = sqlite_api_runtime
    token = await _register_and_login(client, "jobslowmem@test.com")
    headers = {"Authorization": f"Bearer {token}"}

    cfg = batch_context.load_base_config()
    cfg_fp = embedding_model_cache_key(cfg)
    job = JobRaw(
        job_url="https://example.com/lowmem-rrf/1",
        title="Staff Distributed Systems Engineer",
        company="Stripe",
        canonical_company="stripe",
        location="Remote",
        site="greenhouse",
        date_posted=datetime.now(UTC) - timedelta(days=1),
        description="Build resilient payment ledgers and distributed systems.",
        active=True,
    )
    db.add(job)
    await db.flush()
    fp = fingerprint_text(
        build_job_embedding_text(
            title=job.title or "", description=job.description or "", cfg=cfg
        )
    )
    vec = [1.0] + [0.0] * 383
    db.add(Embedding(text_fp=fp, cfg_fp=cfg_fp, vector=vec))
    await db.commit()

    class FakeWarmEmbedder:
        _initialized = True

        def embed(self, texts):
            return np.asarray([vec], dtype=np.float32)

    monkeypatch.setattr(
        "api.routes.jobs._get_warm_embedding_engine", lambda: FakeWarmEmbedder()
    )

    # With low_memory_mode="off", S4 hybrid_rrf activates
    await client.patch("/api/profile", json={"low_memory_mode": "off"}, headers=headers)
    off_res = await client.get(
        "/api/jobs",
        params={"scope": "catalog", "q": "distributed systems"},
        headers=headers,
    )
    assert off_res.status_code == 200
    assert off_res.json()["search_mode"] == "hybrid_rrf"

    # With low_memory_mode="on", S4 hybrid_rrf is skipped completely -> pure FTS5!
    await client.patch("/api/profile", json={"low_memory_mode": "on"}, headers=headers)
    on_res = await client.get(
        "/api/jobs",
        params={"scope": "catalog", "q": "distributed systems"},
        headers=headers,
    )
    assert on_res.status_code == 200
    assert on_res.json()["search_mode"] == "fts5"
    assert on_res.json()["total"] == 1


async def test_lifespan_skips_prewarm_embeddings_in_low_memory_mode(
    tmp_path, monkeypatch
):
    monkeypatch.delenv("SIGNALRANK_LOW_MEMORY_MODE", raising=False)
    monkeypatch.setattr(settings, "signalrank_low_memory_mode", "auto")
    monkeypatch.setattr(settings, "low_memory_mode", "auto")
    monkeypatch.setattr("api.config.detect_total_ram_gb", lambda: 16.0)

    db_path = tmp_path / "lifespan_lowmem.db"
    engine = _build_engine(f"sqlite+aiosqlite:///{db_path}")
    await initialize_database(engine)
    session_factory = async_sessionmaker(engine, expire_on_commit=False)

    # Seed desktop user with persisted low_memory_mode = "on"
    async with session_factory() as session:
        user = User(email=desktop.DESKTOP_USER_EMAIL, provider="desktop")
        session.add(user)
        await session.flush()
        session.add(Profile(user_id=user.id, config_overrides={"low_memory_mode": "on"}))
        await session.commit()

    prewarm_called = False

    async def fake_prewarm():
        nonlocal prewarm_called
        prewarm_called = True

    async def fake_worker(_sf):
        await asyncio.sleep(60)

    monkeypatch.setattr(api_main, "initialize_database", lambda: asyncio.sleep(0))
    monkeypatch.setattr(api_main, "AsyncSessionLocal", session_factory)
    monkeypatch.setattr(api_main, "_prewarm_embeddings", fake_prewarm)
    monkeypatch.setattr(api_main, "worker_loop", fake_worker)
    monkeypatch.setattr(api_main, "shutdown_jobspy_pools", lambda: None)
    monkeypatch.setattr(settings, "signalrank_mode", "desktop")

    # 1. Desktop user persisted low_memory_mode="on" -> prewarm MUST be skipped!
    async with lifespan(app):
        await asyncio.sleep(0)
        assert app.state.low_memory_mode is True
        assert app.state.prewarm_task is None
        assert prewarm_called is False

    # 2. Switch desktop user to low_memory_mode="off" -> prewarm MUST run!
    async with session_factory() as session:
        prof = (await session.execute(select(Profile))).scalar_one()
        prof.config_overrides = {"low_memory_mode": "off"}
        await session.commit()

    async with lifespan(app):
        await asyncio.sleep(0.01)
        assert app.state.low_memory_mode is False
        assert app.state.prewarm_task is not None
        assert prewarm_called is True

    await engine.dispose()
