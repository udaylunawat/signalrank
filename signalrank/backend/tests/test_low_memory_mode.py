from __future__ import annotations

import asyncio
import math
import sys
import types
import uuid
from datetime import datetime, timedelta, timezone

import numpy as np
import pandas as pd
import pytest
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

import api.config as api_config
import batch.embedding_cache as embedding_cache
import batch.ingest as ingest
import batch.ranker as ranker
import batch.sources.ats_direct as ats_direct
import batch.worker as worker
import domain.embeddings as domain_embeddings
from api.database import Base
from api.models import JobRaw, Profile, Run, User
from batch.context import load_base_config, reset_base_config
from batch.embedding_cache import (
    LOW_MEMORY_MAX_SLAB_ENTRIES,
    PgEmbeddingCache,
    clear_memory_cache,
)
from domain.embeddings import (
    LOW_MEMORY_BATCH_SIZE,
    LOW_MEMORY_TORCH_THREADS,
    build_job_embedding_text,
    build_resume_embedding_text,
    fingerprint_text,
    unload_embedding_engine,
)


def test_ram_detection_and_three_tier_precedence(monkeypatch):
    # Normalize helper covers bools, ints, strings, and fallback to auto
    assert api_config.normalize_low_memory_mode(True) == "on"
    assert api_config.normalize_low_memory_mode("true") == "on"
    assert api_config.normalize_low_memory_mode("1") == "on"
    assert api_config.normalize_low_memory_mode("ON") == "on"
    assert api_config.normalize_low_memory_mode(False) == "off"
    assert api_config.normalize_low_memory_mode("false") == "off"
    assert api_config.normalize_low_memory_mode("0") == "off"
    assert api_config.normalize_low_memory_mode("auto") == "auto"
    assert api_config.normalize_low_memory_mode(None) == "auto"

    # Hardware auto-detection: <= 8.0 GiB auto-enables, 16.0 GiB auto-disables
    assert api_config.resolve_effective_low_memory_mode(total_ram_gb=4.0) is True
    assert api_config.resolve_effective_low_memory_mode(total_ram_gb=8.0) is True
    assert api_config.resolve_effective_low_memory_mode(total_ram_gb=16.0) is False

    # Mock OS RAM detection to 8 GiB exact and 16 GiB
    monkeypatch.setattr(api_config, "detect_total_ram_bytes", lambda: 8 * 1024**3)
    assert api_config.detect_total_ram_gb() == 8.0
    assert api_config.resolve_effective_low_memory_mode() is True

    monkeypatch.setattr(api_config, "detect_total_ram_bytes", lambda: 16 * 1024**3)
    assert api_config.detect_total_ram_gb() == 16.0
    assert api_config.resolve_effective_low_memory_mode() is False

    # 3-tier precedence: user_mode > env_mode > hardware RAM
    assert (
        api_config.resolve_effective_low_memory_mode(
            user_mode="on", env_mode="off", total_ram_gb=32.0
        )
        is True
    )
    assert (
        api_config.resolve_effective_low_memory_mode(
            user_mode="off", env_mode="on", total_ram_gb=4.0
        )
        is False
    )
    assert (
        api_config.resolve_effective_low_memory_mode(
            user_mode="auto", env_mode="on", total_ram_gb=32.0
        )
        is True
    )
    assert (
        api_config.resolve_effective_low_memory_mode(
            user_mode="auto", env_mode="off", total_ram_gb=4.0
        )
        is False
    )

    # Settings.is_low_memory_mode respects SIGNALRANK_LOW_MEMORY_MODE env var
    monkeypatch.setenv("SIGNALRANK_LOW_MEMORY_MODE", "true")
    assert api_config.settings.is_low_memory_mode() is True
    assert api_config.settings.is_low_memory_mode("off") is False
    monkeypatch.setenv("SIGNALRANK_LOW_MEMORY_MODE", "false")
    assert api_config.settings.is_low_memory_mode() is False
    assert api_config.settings.is_low_memory_mode("on") is True


def test_embedding_engine_low_memory_cpu_threads_batch_and_unload(monkeypatch):
    unload_embedding_engine()
    monkeypatch.delenv("SIGNALRANK_EMBEDDING_DEVICE", raising=False)

    # Simulate torch module with MPS available so we verify low_memory forces CPU + 2 threads
    calls = {"threads": None, "mps_emptied": False, "loaded_device": None}

    fake_torch = types.ModuleType("torch")
    fake_torch.set_num_threads = lambda n: calls.__setitem__("threads", n)
    fake_torch.backends = types.SimpleNamespace(
        mps=types.SimpleNamespace(is_available=lambda: True)
    )
    fake_torch.mps = types.SimpleNamespace(
        empty_cache=lambda: calls.__setitem__("mps_emptied", True)
    )
    fake_torch.cuda = types.SimpleNamespace(is_available=lambda: False)
    monkeypatch.setitem(sys.modules, "torch", fake_torch)
    monkeypatch.setattr(domain_embeddings, "_module_available", lambda name: False)

    class _FakeModel:
        def encode(self, texts, **_kwargs):
            return np.ones((len(texts), 384), dtype=np.float32)

    def _fake_loader(model_source, *, device, backend="torch", use_fp16=False):
        calls["loaded_device"] = device
        return _FakeModel()

    monkeypatch.setattr(domain_embeddings, "_load_sentence_transformer", _fake_loader)

    cfg = {
        "embeddings": {
            "model_name": "sentence-transformers/all-MiniLM-L6-v2",
            "embedding_dim": 384,
            "device": "auto",
            "batch_size": 128,
            "low_memory": True,
            "text": {"normalize_embeddings": True, "max_chars": 1800},
        }
    }

    try:
        engine = domain_embeddings.EmbeddingEngine(cfg)
        assert engine.low_memory is True
        assert engine.device == "cpu"
        assert calls["loaded_device"] == "cpu"
        assert engine.batch_size == LOW_MEMORY_BATCH_SIZE == 32
        assert calls["threads"] == LOW_MEMORY_TORCH_THREADS == 2
        assert domain_embeddings._ENGINE is engine

        unload_embedding_engine()
        assert domain_embeddings._ENGINE is None
        assert engine.model is None
        assert calls["mps_emptied"] is True
    finally:
        unload_embedding_engine()


@pytest.mark.asyncio
async def test_vector_slab_low_memory_cap_and_clear_memory_cache():
    clear_memory_cache()
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    factory = async_sessionmaker(engine, expire_on_commit=False)

    try:
        async with factory() as db:
            slab = embedding_cache._slab_for_session(db, 384, low_memory=True)
            assert slab.max_entries == LOW_MEMORY_MAX_SLAB_ENTRIES == 4_096

            # Switching an existing slab from standard to low-memory shrinks max_entries
            slab_std = embedding_cache._slab_for_session(db, 384, low_memory=False)
            assert slab_std.max_entries == embedding_cache._MAX_SLAB_ENTRIES == 32_768
            slab_low = embedding_cache._slab_for_session(db, 384, low_memory=True)
            assert slab_low.max_entries == LOW_MEMORY_MAX_SLAB_ENTRIES == 4_096

            # clear_memory_cache releases slabs completely
            clear_memory_cache()
            assert len(embedding_cache._SLABS_BY_ENGINE) == 0
            assert len(embedding_cache._FALLBACK_SLABS) == 0
    finally:
        clear_memory_cache()
        await engine.dispose()


@pytest.mark.asyncio
async def test_ranker_low_memory_caps_description_chars_and_max_results():
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    factory = async_sessionmaker(engine, expire_on_commit=False)

    reset_base_config()
    cfg = load_base_config()
    resume = "Senior Backend Engineer with Python and PostgreSQL."
    skills = ["python", "postgresql"]
    now = datetime.now(timezone.utc)

    res_vec = np.zeros(384, dtype=np.float32)
    res_vec[0] = 1.0
    v = np.zeros(384, dtype=np.float32)
    v[0] = 0.65
    v[1] = math.sqrt(max(0.0, 1.0 - 0.65 * 0.65))
    vec_list = v.tolist()

    long_desc = "Python PostgreSQL backend systems. " + ("x" * 6000)
    truncated_desc = long_desc[: ranker.LOW_MEMORY_DESCRIPTION_MAX_CHARS]

    job_rows = []
    cache_entries = [
        (
            fingerprint_text(build_resume_embedding_text(resume_text=resume, distilled=None)),
            res_vec.tolist(),
        )
    ]
    # 450 jobs (> LOW_MEMORY_MAX_RESULTS=400) with 6,000+ char descriptions
    for i in range(450):
        title = f"Senior Backend Engineer #{i}"
        job_rows.append(
            {
                "id": str(uuid.uuid5(uuid.NAMESPACE_URL, f"https://lowmem.example/{i}")),
                "job_url": f"https://lowmem.example/{i}",
                "title": title,
                "company": "Stripe" if i < 20 else f"Shop {i}",
                "description": long_desc,
                "location": "Remote",
                "site": "greenhouse",
                "date_posted": now - timedelta(days=1),
                "last_seen": now,
                "active": True,
            }
        )
        emb_txt = build_job_embedding_text(title=title, description=truncated_desc, cfg=cfg)
        cache_entries.append((fingerprint_text(emb_txt), vec_list))

    try:
        async with factory() as db:
            await db.execute(sqlite_insert(JobRaw).values(job_rows))
            await db.commit()
            cache = PgEmbeddingCache.for_config(db, cfg)
            await cache.store_vectors(cache_entries)

            ranked = await ranker.score_jobs_for_user(
                db,
                "lowmem-user",
                resume,
                {"profile_intent": {"roles": ["Senior Backend Engineer"]}},
                resume_skills=skills,
                low_memory=True,
            )
            assert len(ranked) == ranker.LOW_MEMORY_MAX_RESULTS == 400
            assert ranked["description"].map(len).max() <= ranker.LOW_MEMORY_DESCRIPTION_MAX_CHARS
    finally:
        clear_memory_cache()
        await engine.dispose()


@pytest.mark.asyncio
async def test_ats_direct_low_memory_caps_concurrency_to_4(monkeypatch):
    boards = [
        ats_direct.CompanyBoard(
            company=f"Company {i}",
            canonical_name=f"company {i}",
            provider="greenhouse",
            slug=f"company-{i}",
            priority=1,
        )
        for i in range(10)
    ]

    in_flight = 0
    max_in_flight = 0

    async def _fake_fetch_single(http_client, board, *, per_board_timeout, aliases):
        nonlocal in_flight, max_in_flight
        in_flight += 1
        max_in_flight = max(max_in_flight, in_flight)
        await asyncio.sleep(0.02)
        in_flight -= 1
        return [], ats_direct.BoardReport(
            source=board.cache_source,
            query=board.slug,
            location=board.region,
            status="empty",
            jobs_found=0,
            duration_ms=20,
        )

    monkeypatch.setattr(ats_direct, "_fetch_single_board", _fake_fetch_single)
    await ats_direct.fetch_ats_direct_jobs(
        boards=boards,
        concurrency=10,
        low_memory=True,
        overall_timeout=10.0,
    )
    assert max_in_flight <= ats_direct.LOW_MEMORY_ATS_CONCURRENCY == 4


def test_shutdown_jobspy_pools_terminates_and_kills_stuck_children():
    events = {"terminated": False, "killed": False, "closed": False, "shutdown": False}

    class _FakeProc:
        pid = None

        def __init__(self):
            self._alive = True

        def is_alive(self):
            return self._alive

        def terminate(self):
            events["terminated"] = True

        def join(self, timeout=None):
            pass

        def kill(self):
            events["killed"] = True
            self._alive = False

        def close(self):
            events["closed"] = True

    class _FakeExecutor:
        def __init__(self):
            self._processes = {1: _FakeProc()}

        def shutdown(self, wait=False, cancel_futures=True):
            events["shutdown"] = True

    pool = ingest._SiteWorkerPool("indeed")
    pool._executor = _FakeExecutor()
    with ingest._SITE_POOLS_LOCK:
        ingest._SITE_POOLS["indeed"] = pool

    ingest.shutdown_jobspy_pools()
    assert events == {"terminated": True, "killed": True, "closed": True, "shutdown": True}
    assert len(ingest._SITE_POOLS) == 0


@pytest.mark.asyncio
async def test_worker_low_memory_run_forwards_flags_and_releases_resources(monkeypatch):
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    factory = async_sessionmaker(engine, expire_on_commit=False)

    user_id = str(uuid.uuid4())
    run_id = str(uuid.uuid4())
    captured: dict[str, object] = {
        "ingest_low_memory": None,
        "ranker_low_memory": None,
        "cleanup_called": 0,
    }

    async def _fake_refresh(db, *, roles=None, locations=None, force_refresh=False, pre_embed=True, deep_search=False, hours_old=None, low_memory=None):
        captured["ingest_low_memory"] = low_memory
        return {"count": 0, "net_new_jobs": 0, "reports": []}

    async def _fake_ranker(db, user_id, resume_text, config_overrides, distilled_text=None, resume_skills=None, low_memory=None):
        captured["ranker_low_memory"] = low_memory
        return pd.DataFrame(columns=["final_score"])

    monkeypatch.setattr(worker, "refresh_job_catalog", _fake_refresh)
    monkeypatch.setattr(worker, "score_jobs_for_user", _fake_ranker)
    monkeypatch.setattr(worker, "get_llm_client", lambda: None)
    monkeypatch.setattr(worker, "enrich_company_reputations", lambda *a, **k: None)
    monkeypatch.setattr(worker, "enrich_job_postings", lambda *a, **k: None)
    monkeypatch.setattr(
        worker,
        "_release_low_memory_resources",
        lambda: captured.__setitem__("cleanup_called", int(captured["cleanup_called"]) + 1),
    )

    try:
        async with factory() as db:
            db.add(User(id=user_id, email="lowmem-worker@example.com", password_hash="x"))
            db.add(
                Profile(
                    user_id=user_id,
                    resume_text="Backend Engineer",
                    config_overrides={"low_memory_mode": "on"},
                )
            )
            db.add(
                Run(
                    id=run_id,
                    user_id=user_id,
                    status="running",
                    lease_owner="test-owner",
                    lease_expires_at=datetime.now(timezone.utc) + timedelta(minutes=5),
                )
            )
            await db.commit()

        await worker._execute_claimed_run(run_id, user_id, "test-owner", factory)
        assert captured["ingest_low_memory"] is True
        assert captured["ranker_low_memory"] is True
        assert captured["cleanup_called"] == 1
    finally:
        await engine.dispose()
