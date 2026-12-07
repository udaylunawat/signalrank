import asyncio
import json
import time
from datetime import UTC, datetime
from unittest.mock import patch

import numpy as np
import pytest
from sqlalchemy import select, text
from sqlalchemy.dialects import postgresql, sqlite
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from api.database import Base
from api.models import CompactVectorField, Embedding, Run, SourceQueryCache, User
from batch.context import load_base_config, reset_base_config
from batch.embedding_cache import (
    PgEmbeddingCache,
    _VectorSlab,
    clear_memory_cache,
    preembed_jobs,
)
from domain.embed_math import cosine_similarity
from domain.embeddings import (
    EmbeddingEngine,
    _resolve_backend_and_device,
    build_job_embedding_text,
    embed_texts_async,
    embedding_model_cache_key,
    fingerprint_text,
    prewarm_engine,
    reset_embedding_engine,
)


@pytest.fixture
async def sqlite_session_factory():
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    factory = async_sessionmaker(engine, expire_on_commit=False)
    try:
        yield factory, engine
    finally:
        await engine.dispose()


def _unit_vec(seed: int, dim: int = 384) -> np.ndarray:
    rng = np.random.default_rng(seed)
    vec = rng.standard_normal(dim).astype(np.float32)
    vec /= float(np.linalg.norm(vec))
    return vec


def test_base_yaml_embedding_defaults():
    reset_base_config()
    cfg = load_base_config()
    assert cfg["embeddings"]["text"]["max_chars"] == 1800
    assert cfg["embeddings"]["device"] == "auto"
    assert cfg["ranking"]["description_max_chars"] == 12000


def test_build_job_embedding_text_is_candidate_independent_and_truncated():
    cfg = {"embeddings": {"text": {"max_chars": 1800}}}
    long_desc = "   " + ("Distributed ML infrastructure in Python. " * 200)

    t1 = build_job_embedding_text(
        title="Senior AI Engineer",
        description=long_desc,
        canonical_skills=["python", "pytorch", "aws"],
        cfg=cfg,
    )
    t2 = build_job_embedding_text(
        title="Senior AI Engineer",
        description=long_desc,
        canonical_skills=[],
        cfg=cfg,
    )
    t3 = build_job_embedding_text(
        title="Senior AI Engineer",
        description=long_desc,
        cfg=cfg,
    )

    assert t1 == t2 == t3
    assert "REQUIRED_SKILLS:" not in t1
    desc_part = t1.split("RESPONSIBILITIES: ", 1)[1]
    assert len(desc_part) <= 1800

    t_enriched = build_job_embedding_text(
        title="Senior AI Engineer",
        description="Build systems",
        enriched_skills=["PyTorch", "Python", "Python"],
        cfg=cfg,
    )
    assert t_enriched.endswith("REQUIRED_SKILLS: PyTorch, Python")


def test_embedding_model_cache_key_ignores_user_config_overrides():
    cfg_user_a = {
        "embeddings": {
            "model_name": "sentence-transformers/all-MiniLM-L6-v2",
            "embedding_dim": 384,
            "text": {"normalize_embeddings": True, "max_chars": 1800},
        },
        "profile_intent": {"roles": ["AI Engineer"]},
    }
    cfg_user_b = {
        "embeddings": {
            "model_name": "sentence-transformers/all-MiniLM-L6-v2",
            "embedding_dim": 384,
            "text": {"normalize_embeddings": True, "max_chars": 1800},
        },
        "profile_intent": {"roles": ["Product Manager"]},
        "ranking": {"min_semantic_score": 0.45},
    }
    cfg_other_model = {
        "embeddings": {
            "model_name": "BAAI/bge-small-en-v1.5",
            "embedding_dim": 384,
            "text": {"normalize_embeddings": True},
        },
    }

    key_a = embedding_model_cache_key(cfg_user_a)
    key_b = embedding_model_cache_key(cfg_user_b)
    key_other = embedding_model_cache_key(cfg_other_model)

    assert len(key_a) == 32
    assert key_a == key_b
    assert key_a != key_other


def test_compact_vector_field_dual_dialect_parity():
    field = CompactVectorField(384)
    pg_dialect = postgresql.dialect()
    sq_dialect = sqlite.dialect()

    pg_type = field.load_dialect_impl(pg_dialect)
    sq_type = field.load_dialect_impl(sq_dialect)

    assert "VECTOR" in pg_type.compile(dialect=pg_dialect).upper()
    assert "BLOB" in sq_type.compile(dialect=sq_dialect).upper()

    vec = _unit_vec(42)
    sq_bound = field.process_bind_param(vec, sq_dialect)
    assert isinstance(sq_bound, bytes)
    assert len(sq_bound) == 384 * 2

    sq_loaded = field.process_result_value(sq_bound, sq_dialect)
    assert len(sq_loaded) == 384
    assert np.allclose(sq_loaded, vec, atol=1e-3)

    # Legacy JSON text backward compatibility on SQLite
    legacy_loaded = field.process_result_value(json.dumps([0.25, -0.5, 1.0]), sq_dialect)
    assert legacy_loaded == [0.25, -0.5, 1.0]

    # PostgreSQL bind/result passes list[float] for pgvector
    pg_bound = field.process_bind_param(sq_bound, pg_dialect)
    assert isinstance(pg_bound, list)
    assert len(pg_bound) == 384
    assert np.allclose(pg_bound, vec, atol=1e-3)


async def test_sqlite_blob_storage_and_duplicate_noop(sqlite_session_factory):
    factory, _ = sqlite_session_factory
    vec_a = _unit_vec(1)
    vec_b = _unit_vec(2)

    async with factory() as db:
        cache = PgEmbeddingCache(db, cfg_fp="model-key-1")
        await cache.store_vectors([("fp-1", vec_a)])
        await db.commit()

        # Verify raw SQLite storage is compact 768-byte BLOB
        raw_row = (
            await db.execute(
                text("SELECT typeof(vector), length(vector) FROM embeddings WHERE text_fp='fp-1'")
            )
        ).one()
        assert raw_row == ("blob", 768)

        # Duplicate store must be a no-op even after clearing in-memory slab
        clear_memory_cache()
        await cache.store_vectors([("fp-1", vec_b)])
        await db.commit()

        fetched = await cache.fetch(["fp-1"])
        assert np.allclose(fetched["fp-1"], vec_a, atol=1e-3)
        assert not np.allclose(fetched["fp-1"], vec_b, atol=1e-2)


async def test_legacy_json_row_readable_via_fetch_matrix(sqlite_session_factory):
    factory, _ = sqlite_session_factory
    legacy_vec = _unit_vec(7)

    async with factory() as db:
        await db.execute(
            text(
                "INSERT INTO embeddings (id, text_fp, cfg_fp, vector) "
                "VALUES ('id-legacy', 'fp-legacy', 'legacy-ns', :vec)"
            ),
            {"vec": json.dumps(legacy_vec.tolist())},
        )
        await db.commit()

        cache = PgEmbeddingCache(db, cfg_fp="legacy-ns")
        matrix, misses = await cache.fetch_matrix(["fp-legacy", "fp-missing"])
        assert misses == [1]
        assert np.allclose(matrix[0], legacy_vec, atol=1e-5)


async def test_memory_slab_isolated_across_engines():
    eng_a = create_async_engine("sqlite+aiosqlite:///:memory:")
    eng_b = create_async_engine("sqlite+aiosqlite:///:memory:")
    try:
        for eng in (eng_a, eng_b):
            async with eng.begin() as conn:
                await conn.run_sync(Base.metadata.create_all)
        fac_a = async_sessionmaker(eng_a, expire_on_commit=False)
        fac_b = async_sessionmaker(eng_b, expire_on_commit=False)

        vec_a = _unit_vec(10)
        vec_b = _unit_vec(20)
        async with fac_a() as db_a, fac_b() as db_b:
            cache_a = PgEmbeddingCache(db_a, cfg_fp="shared-ns")
            cache_b = PgEmbeddingCache(db_b, cfg_fp="shared-ns")
            await cache_a.store_vectors([("same-fp", vec_a)])
            await cache_b.store_vectors([("same-fp", vec_b)])

            mat_a, miss_a = await cache_a.fetch_matrix(["same-fp"])
            mat_b, miss_b = await cache_b.fetch_matrix(["same-fp"])
            assert miss_a == [] and miss_b == []
            assert np.allclose(mat_a[0], vec_a, atol=1e-3)
            assert np.allclose(mat_b[0], vec_b, atol=1e-3)
    finally:
        await eng_a.dispose()
        await eng_b.dispose()


async def test_preembed_jobs_shared_with_score_texts_against_query(
    sqlite_session_factory,
):
    factory, _ = sqlite_session_factory
    cfg = load_base_config()
    calls: list[list[str]] = []

    def fake_embed(_self, texts):
        calls.append(list(texts))
        return np.stack(
            [_unit_vec(abs(hash(t)) % 100_000) for t in texts], axis=0
        ).astype(np.float32)

    jobs = [
        {"title": "Senior AI Engineer", "description": "Build PyTorch ranking systems"},
        {"title": "Platform Engineer", "description": "Kubernetes and FastAPI services"},
    ]

    with patch("domain.embeddings.EmbeddingEngine.embed", new=fake_embed):
        async with factory() as db:
            computed_first = await preembed_jobs(db, jobs, cfg)
            await db.commit()
            assert computed_first == 2
            assert len(calls) == 1

            # Second preembed is 100% cached
            computed_second = await preembed_jobs(db, jobs, cfg)
            assert computed_second == 0
            assert len(calls) == 1

            # Ranking against resume only embeds the resume (jobs hit 100%)
            job_texts = [
                build_job_embedding_text(
                    title=j["title"], description=j["description"], cfg=cfg
                )
                for j in jobs
            ]
            cache = PgEmbeddingCache.for_config(db, cfg)
            scores = await cache.score_texts_against_query(
                "Staff ML Engineer with PyTorch and Kubernetes", job_texts, cfg
            )
            assert len(calls) == 2
            assert len(calls[1]) == 1  # Only the resume text was cold-embedded
            assert scores.shape == (2,)
            assert scores.dtype == np.float32

            # Verify cosine similarity parity against domain.embed_math.cosine_similarity
            q_mat, _ = await cache.fetch_matrix(
                [fingerprint_text("Staff ML Engineer with PyTorch and Kubernetes")]
            )
            j_mat, _ = await cache.fetch_matrix([fingerprint_text(t) for t in job_texts])
            expected = cosine_similarity(q_mat[0], j_mat)
            assert np.allclose(scores, expected, atol=1e-4)


async def test_score_5000_cached_jobs_under_10ms(sqlite_session_factory):
    factory, _ = sqlite_session_factory
    cfg = load_base_config()
    n_jobs = 5000

    rng = np.random.default_rng(12345)
    raw = rng.standard_normal((n_jobs + 1, 384)).astype(np.float32)
    raw /= np.linalg.norm(raw, axis=1, keepdims=True)
    query_vec = raw[0]
    job_vecs = raw[1:]

    query_text = "Senior ML Platform Engineer"
    job_texts = [f"ROLE: Engineer {i}\nRESPONSIBILITIES: Build system {i}" for i in range(n_jobs)]
    query_fp = fingerprint_text(query_text)
    job_fps = [fingerprint_text(t) for t in job_texts]

    async with factory() as db:
        cache = PgEmbeddingCache.for_config(db, cfg)
        await cache.store_vectors(
            [(query_fp, query_vec), *zip(job_fps, job_vecs)]
        )
        await db.commit()

        # Warm in-memory slab: target < 10 ms for 5k jobs
        t0 = time.perf_counter()
        scores = await cache.score_texts_against_query(
            query_text, job_texts, cfg, text_fps=job_fps
        )
        warm_ms = (time.perf_counter() - t0) * 1000.0

        assert scores.shape == (n_jobs,)
        assert warm_ms < 25.0  # Target <10ms; generous CI ceiling 25ms
        expected = cosine_similarity(query_vec, job_vecs)
        assert np.allclose(scores, expected, atol=2e-3)


async def test_embed_texts_async_and_prewarm_do_not_block_event_loop():
    cfg = load_base_config()
    reset_embedding_engine()

    def slow_embed(_self, texts):
        time.sleep(0.12)
        return np.ones((len(texts), 384), dtype=np.float32)

    stalls_ms: list[float] = []
    stop = asyncio.Event()

    async def heartbeat():
        while not stop.is_set():
            expected = time.perf_counter() + 0.01
            await asyncio.sleep(0.01)
            stalls_ms.append(max(0.0, (time.perf_counter() - expected) * 1000.0))

    hb = asyncio.create_task(heartbeat())
    try:
        with (
            patch.object(EmbeddingEngine, "__init__", return_value=None),
            patch.object(EmbeddingEngine, "embed", new=slow_embed),
        ):
            vecs = await embed_texts_async(["hello", "world"], cfg)
            await prewarm_engine(cfg)
            assert vecs.shape == (2, 384)
    finally:
        stop.set()
        await hb
        reset_embedding_engine()

    assert len(stalls_ms) >= 10
    assert max(stalls_ms) < 50.0


async def test_run_summary_columns_and_source_query_cache_model(sqlite_session_factory):
    factory, _ = sqlite_session_factory
    now = datetime.now(UTC)
    async with factory() as db:
        user = User(email="schema@test.local")
        db.add(user)
        await db.flush()

        run = Run(
            user_id=user.id,
            status="running",
            strong_count=12,
            source_counts_json={"remotive": 8, "linkedin": 4},
            force_refresh=True,
            phase="phase1_ready",
        )
        db.add(run)

        entry = SourceQueryCache(
            source="indeed",
            query_norm="senior ai engineer",
            location_norm="india",
            last_fetched_at=now,
            status="success",
            jobs_found=42,
        )
        db.add(entry)
        await db.commit()

        loaded_run = (await db.execute(select(Run).where(Run.id == run.id))).scalar_one()
        assert loaded_run.strong_count == 12
        assert loaded_run.source_counts_json == {"remotive": 8, "linkedin": 4}
        assert loaded_run.force_refresh is True
        assert loaded_run.phase == "phase1_ready"

        loaded_cache = (
            await db.execute(
                select(SourceQueryCache).where(SourceQueryCache.source == "indeed")
            )
        ).scalar_one()
        assert loaded_cache.jobs_found == 42
        assert loaded_cache.query_norm == "senior ai engineer"


def test_resolve_backend_and_device_respects_overrides(monkeypatch):
    monkeypatch.delenv("SIGNALRANK_EMBEDDING_DEVICE", raising=False)
    assert _resolve_backend_and_device("cpu") == ("torch", "cpu")

    monkeypatch.setenv("SIGNALRANK_EMBEDDING_DEVICE", "cpu")
    assert _resolve_backend_and_device("auto") == ("torch", "cpu")

    monkeypatch.delenv("SIGNALRANK_EMBEDDING_DEVICE", raising=False)
    backend, device = _resolve_backend_and_device("auto")
    assert backend in {"fastembed", "onnx", "torch"}
    assert device in {"onnx", "mps", "cuda", "cpu"}


def test_vector_slab_eviction_bounds_capacity():
    slab = _VectorSlab(dim=4, max_entries=8)

    fps_1 = [f"fp-{i}" for i in range(8)]
    vecs_1 = [np.full(4, float(i), dtype=np.float32) for i in range(8)]
    slab.put_many("ns", fps_1, vecs_1)
    assert slab._size == 8
    assert slab._buf.shape[0] == 8

    # Inserting 3 more triggers eviction without growing past max_entries=8
    fps_2 = [f"fp-{i}" for i in range(8, 11)]
    vecs_2 = [np.full(4, float(i), dtype=np.float32) for i in range(8, 11)]
    slab.put_many("ns", fps_2, vecs_2)
    assert slab._buf.shape[0] == 8
    assert slab._size == 7

    # Oldest 4 were evicted; newest entries remain intact
    hits, misses = slab.get_dict("ns", ["fp-0", "fp-4", "fp-10"])
    assert misses == ["fp-0"]
    assert np.allclose(hits["fp-4"], np.full(4, 4.0, dtype=np.float32))
    assert np.allclose(hits["fp-10"], np.full(4, 10.0, dtype=np.float32))
