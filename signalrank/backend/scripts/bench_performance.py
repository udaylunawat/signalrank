"""Reproducible, deterministic, no-external-network performance benchmark for SignalRank.

Measures:
  (a) Ingest latency & upsert throughput (mocked free-API + JobSpy, 1,000 synthetic jobs)
  (b) Embedding cold latency (500 net-new jobs) & warm/cached latency (1,000 & 5,000 jobs)
  (c) score_jobs_for_user CPU latency on 5,000 synthetic jobs + golden top-200 snapshot
  (d) GET /api/jobs p50/p95 latency (search, filter, pagination on SQLite in-memory DB)
  (e) Event-loop responsiveness (max heartbeat stall ms during embedding + ranking)

Usage:
  uv run python scripts/bench_performance.py --save-baseline baseline_bench.json
  uv run python scripts/bench_performance.py --compare baseline_bench.json
"""

from __future__ import annotations

import argparse
import asyncio
import json
import math
import os
import statistics
import sys
import time
import uuid
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any
from unittest.mock import patch

import numpy as np
from httpx import ASGITransport, AsyncClient
from sqlalchemy.dialects.sqlite import insert as sqlite_insert  # noqa: E402
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

# Ensure backend root is on sys.path when invoked as `python scripts/bench_performance.py`
BACKEND_ROOT = Path(__file__).resolve().parent.parent
if str(BACKEND_ROOT) not in sys.path:
    sys.path.insert(0, str(BACKEND_ROOT))

# Force offline mode for HuggingFace / transformers so no external network is ever used
os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")

from api.database import Base, get_db  # noqa: E402
from api.main import app  # noqa: E402
from api.models import JobRaw, JobResult, Run, User  # noqa: E402
from batch.ingest import SourceReport, refresh_job_catalog  # noqa: E402
from batch.ranker import _compute_embeddings, score_jobs_for_user  # noqa: E402
from batch.context import build_context  # noqa: E402
from domain.embeddings import (  # noqa: E402
    build_job_embedding_text,
    build_resume_embedding_text,
    fingerprint_text,
)
from batch.embedding_cache import PgEmbeddingCache  # noqa: E402

SYNTHETIC_RESUME = (
    "Senior Machine Learning & Platform Engineer with 6 years of experience building "
    "Python, PyTorch, FastAPI, PostgreSQL, Kubernetes, and distributed data pipelines. "
    "Led LLM evaluation, vector search, and high-throughput ranking systems."
)
SYNTHETIC_SKILLS = [
    "python",
    "pytorch",
    "fastapi",
    "postgresql",
    "kubernetes",
    "docker",
    "sql",
    "aws",
]
SYNTHETIC_CONFIG_OVERRIDES = {
    "profile_intent": {
        "roles": ["Senior AI Engineer", "Staff ML Engineer", "Platform Engineer"],
        "locations": ["India", "Remote"],
    },
    "experience": {"max_yoe": 6},
}

_TITLES = [
    "Senior AI Engineer",
    "Staff ML Engineer",
    "Backend Python Engineer",
    "Platform Architect",
    "Data Scientist",
    "Frontend React Developer",
    "DevOps Engineer",
    "Solutions Architect",
]
_COMPANIES = [
    "Acme AI",
    "DataPulse",
    "CloudScale",
    "VectorLabs",
    "InfraCore",
    "FinTechOne",
    "HealthGrid",
    "DevFlow",
]
_LOCATIONS = [
    "Bengaluru, India",
    "Remote",
    "Hyderabad, India",
    "Mumbai, India",
    "San Francisco, CA",
    "London, UK",
]
_SITES = ["remotive", "himalayas", "jobicy", "indeed", "linkedin"]
_SKILL_SNIPPETS = [
    "Python, PyTorch, FastAPI, and PostgreSQL required. Kubernetes preferred.",
    "Build distributed systems with Go, Docker, AWS, and SQL.",
    "Experience with LLM evaluation, vector search, and Python backend services.",
    "React, TypeScript, CSS, and GraphQL for web applications.",
    "Terraform, AWS, Kubernetes, and CI/CD pipeline automation.",
]


def _make_synthetic_job(idx: int, base_time: datetime) -> dict[str, Any]:
    title = _TITLES[idx % len(_TITLES)]
    company = _COMPANIES[(idx * 3) % len(_COMPANIES)]
    location = _LOCATIONS[(idx * 7) % len(_LOCATIONS)]
    site = _SITES[idx % len(_SITES)]
    snippet = _SKILL_SNIPPETS[idx % len(_SKILL_SNIPPETS)]
    yoe = 2 + (idx % 6)
    return {
        "job_url": f"https://synthetic.example.com/jobs/{idx}",
        "title": f"{title} #{idx}",
        "company": company,
        "description": (
            f"{title} at {company} in {location}. "
            f"Requires {yoe}+ years of experience. {snippet}"
        ),
        "location": location,
        "site": site,
        "date_posted": base_time - timedelta(days=idx % 30),
    }


def _deterministic_vector(seed: int, dim: int = 384) -> list[float]:
    rng_res = np.random.default_rng(999999)
    res_vec = rng_res.standard_normal(dim).astype(np.float32)
    res_vec /= float(np.linalg.norm(res_vec))
    if seed == 999999:
        return res_vec.tolist()

    rng = np.random.default_rng(seed)
    noise = rng.standard_normal(dim).astype(np.float32)
    noise /= float(np.linalg.norm(noise))
    # Blend with resume vector so cosine similarity is ~0.55-0.85 and passes semantic gates
    alpha = 0.55 + 0.30 * ((seed % 100) / 100.0)
    vec = alpha * res_vec + math.sqrt(1.0 - alpha * alpha) * noise
    vec /= float(np.linalg.norm(vec))
    return vec.tolist()


def _percentile(values: list[float], pct: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    k = (len(ordered) - 1) * (pct / 100.0)
    f = math.floor(k)
    c = math.ceil(k)
    if f == c:
        return ordered[int(k)]
    return ordered[f] * (c - k) + ordered[c] * (k - f)


def spearman_correlation(
    baseline_top: list[dict[str, Any]], current_top: list[dict[str, Any]]
) -> tuple[float, int]:
    """Compute Spearman rank correlation over common job_urls in top-K snapshots.

    Re-ranks the common subset 1..n within both lists so the formula
    1 - 6*sum(d^2)/(n*(n^2-1)) is bounded in [-1, 1].
    Returns (rho, common_count).
    """
    curr_set = {row["job_url"] for row in current_top}
    base_common = [row["job_url"] for row in baseline_top if row["job_url"] in curr_set]
    base_set = set(base_common)
    curr_common = [row["job_url"] for row in current_top if row["job_url"] in base_set]
    n = len(base_common)
    if n < 2:
        return 0.0, n
    base_ranks = {url: i + 1 for i, url in enumerate(base_common)}
    curr_ranks = {url: i + 1 for i, url in enumerate(curr_common)}
    d_sq = sum((base_ranks[u] - curr_ranks[u]) ** 2 for u in base_common)
    rho = 1.0 - (6.0 * d_sq) / (n * (n * n - 1))
    return rho, n


async def _create_sqlite_session_factory():
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    factory = async_sessionmaker(engine, expire_on_commit=False)
    return engine, factory


async def bench_ingest(n_jobs: int = 1000) -> dict[str, Any]:
    engine, factory = await _create_sqlite_session_factory()
    base_time = datetime.now(UTC)
    half = n_jobs // 2
    free_rows = [_make_synthetic_job(i, base_time) for i in range(half)]
    jobspy_rows = [_make_synthetic_job(i, base_time) for i in range(half, n_jobs)]

    async def fake_free_sources(_queries):
        return free_rows, (
            SourceReport(
                source="mock_free",
                query=None,
                location=None,
                status="ok",
                jobs_found=len(free_rows),
                duration_ms=0,
            ),
        )

    def fake_jobspy(_plan):
        return jobspy_rows, (
            SourceReport(
                source="mock_jobspy",
                query=None,
                location=None,
                status="ok",
                jobs_found=len(jobspy_rows),
                duration_ms=0,
            ),
        )

    async with factory() as db:
        with (
            patch("batch.ingest._fetch_free_sources", side_effect=fake_free_sources),
            patch("batch.ingest.scrape_jobspy_jobs", side_effect=fake_jobspy),
        ):
            t0 = time.perf_counter()
            res = await refresh_job_catalog(
                db, roles=["Senior AI Engineer"], location="India", max_queries=2
            )
            elapsed_ms = (time.perf_counter() - t0) * 1000.0

    await engine.dispose()
    throughput = (res.jobs_persisted / (elapsed_ms / 1000.0)) if elapsed_ms > 0 else 0.0
    return {
        "jobs_discovered": res.jobs_discovered,
        "jobs_persisted": res.jobs_persisted,
        "elapsed_ms": round(elapsed_ms, 2),
        "throughput_jobs_per_sec": round(throughput, 1),
    }


async def _seed_jobs_and_cache(
    db: AsyncSession,
    n_jobs: int,
    *,
    seed_cache: bool,
    cfg: dict,
    cfg_fp: str,
) -> None:
    base_time = datetime.now(UTC)
    job_rows: list[dict[str, Any]] = []
    cache_entries: list[tuple[str, list[float]]] = []
    emb_cfg = cfg.get("embeddings", {}).get("text", {})
    max_chars = emb_cfg.get("max_chars", 12_000)

    for i in range(n_jobs):
        raw = _make_synthetic_job(i, base_time)
        job_rows.append(
            {
                "id": uuid.uuid5(uuid.NAMESPACE_URL, raw["job_url"]),
                "job_url": raw["job_url"],
                "title": raw["title"],
                "company": raw["company"],
                "description": raw["description"],
                "location": raw["location"],
                "site": raw["site"],
                "date_posted": raw["date_posted"],
                "active": True,
            }
        )
        if seed_cache:
            text = build_job_embedding_text(
                title=raw["title"],
                description=raw["description"][:max_chars],
                cfg=cfg,
            )
            fp = fingerprint_text(text)
            cache_entries.append((fp, _deterministic_vector(i + 1)))

    for start in range(0, len(job_rows), 500):
        await db.execute(sqlite_insert(JobRaw).values(job_rows[start : start + 500]))
    await db.commit()

    if seed_cache:
        resume_emb_text = build_resume_embedding_text(
            resume_text=SYNTHETIC_RESUME, distilled=None
        )
        cache_entries.append(
            (fingerprint_text(resume_emb_text), _deterministic_vector(999999))
        )
        cache = PgEmbeddingCache.for_config(db, cfg)
        await cache.store_vectors(cache_entries)


async def bench_embeddings(cold_jobs: int = 500, warm_1k: int = 1000, warm_5k: int = 5000) -> dict[str, Any]:
    ctx = build_context("bench-user", SYNTHETIC_RESUME, SYNTHETIC_CONFIG_OVERRIDES)
    cfg = ctx.config
    cfg_fp = ctx.config_fp

    # Prewarm EmbeddingEngine so cold_500_ms measures 500-job inference throughput
    from domain.embeddings import EmbeddingEngine

    EmbeddingEngine(cfg)

    # Cold: 500 net-new jobs (cache miss -> EmbeddingEngine)
    eng_cold, fac_cold = await _create_sqlite_session_factory()
    async with fac_cold() as db:
        await _seed_jobs_and_cache(db, cold_jobs, seed_cache=False, cfg=cfg, cfg_fp=cfg_fp)
        from batch.ranker import load_jobs_dataframe

        df_cold = await load_jobs_dataframe(db)
        t0 = time.perf_counter()
        await _compute_embeddings(
            df_cold,
            cfg,
            db,
            cfg_fp,
            SYNTHETIC_RESUME,
            resume_skills=SYNTHETIC_SKILLS,
        )
        cold_ms = (time.perf_counter() - t0) * 1000.0
    await eng_cold.dispose()

    # Warm 1k
    eng_1k, fac_1k = await _create_sqlite_session_factory()
    async with fac_1k() as db:
        await _seed_jobs_and_cache(db, warm_1k, seed_cache=True, cfg=cfg, cfg_fp=cfg_fp)
        df_1k = await load_jobs_dataframe(db)
        t0 = time.perf_counter()
        await _compute_embeddings(
            df_1k,
            cfg,
            db,
            cfg_fp,
            SYNTHETIC_RESUME,
            resume_skills=SYNTHETIC_SKILLS,
        )
        warm_1k_ms = (time.perf_counter() - t0) * 1000.0
    await eng_1k.dispose()

    # Warm 5k
    eng_5k, fac_5k = await _create_sqlite_session_factory()
    async with fac_5k() as db:
        await _seed_jobs_and_cache(db, warm_5k, seed_cache=True, cfg=cfg, cfg_fp=cfg_fp)
        df_5k = await load_jobs_dataframe(db)
        t0 = time.perf_counter()
        await _compute_embeddings(
            df_5k,
            cfg,
            db,
            cfg_fp,
            SYNTHETIC_RESUME,
            resume_skills=SYNTHETIC_SKILLS,
        )
        warm_5k_ms = (time.perf_counter() - t0) * 1000.0
    await eng_5k.dispose()

    return {
        "cold_500_ms": round(cold_ms, 2),
        "warm_1000_ms": round(warm_1k_ms, 2),
        "warm_5000_ms": round(warm_5k_ms, 2),
    }


async def bench_ranking_and_event_loop(n_jobs: int = 5000) -> tuple[dict[str, Any], list[dict[str, Any]], dict[str, Any]]:
    ctx = build_context("bench-user", SYNTHETIC_RESUME, SYNTHETIC_CONFIG_OVERRIDES)
    engine, factory = await _create_sqlite_session_factory()

    async with factory() as db:
        await _seed_jobs_and_cache(
            db, n_jobs, seed_cache=True, cfg=ctx.config, cfg_fp=ctx.config_fp
        )

        # Event-loop heartbeat monitor running concurrently during score_jobs_for_user
        stalls_ms: list[float] = []
        stop_event = asyncio.Event()

        async def heartbeat():
            interval = 0.01  # 10ms
            while not stop_event.is_set():
                expected = time.perf_counter() + interval
                await asyncio.sleep(interval)
                actual = time.perf_counter()
                stall = max(0.0, (actual - expected) * 1000.0)
                stalls_ms.append(stall)

        def fake_embed(_self, texts):
            vecs = []
            for t in texts:
                seed = int.from_bytes(
                    fingerprint_text(t).encode("utf-8")[:8], "little"
                )
                if t.startswith("Candidate"):
                    seed = 999999
                vecs.append(_deterministic_vector(seed))
            return np.asarray(vecs, dtype=np.float32)

        hb_task = asyncio.create_task(heartbeat())
        t0 = time.perf_counter()
        with patch("domain.embeddings.EmbeddingEngine.embed", new=fake_embed):
            ranked_df = await score_jobs_for_user(
                db,
                user_id="bench-user",
                resume_text=SYNTHETIC_RESUME,
                config_overrides=SYNTHETIC_CONFIG_OVERRIDES,
                resume_skills=SYNTHETIC_SKILLS,
            )
        ranking_ms = (time.perf_counter() - t0) * 1000.0
        stop_event.set()
        await hb_task

    await engine.dispose()

    top_200 = [
        {
            "job_url": str(row["job_url"]),
            "final_score": round(float(row["final_score"]), 4),
        }
        for _, row in ranked_df.head(200).iterrows()
    ]
    assert len(top_200) >= 100, f"Expected >= 100 ranked jobs, got {len(top_200)}"

    ranking_metrics = {
        "input_jobs": n_jobs,
        "ranked_jobs": int(len(ranked_df)),
        "elapsed_ms": round(ranking_ms, 2),
    }
    loop_metrics = {
        "heartbeat_samples": len(stalls_ms),
        "max_stall_ms": round(max(stalls_ms) if stalls_ms else 0.0, 2),
        "p95_stall_ms": round(_percentile(stalls_ms, 95), 2),
    }
    return ranking_metrics, top_200, loop_metrics


async def bench_api_jobs(n_jobs: int = 5000) -> dict[str, Any]:
    engine, factory = await _create_sqlite_session_factory()
    base_time = datetime.now(UTC)

    async with factory() as db:
        user = User(id="bench-api-user", email="bench@test.com", password_hash="x")
        run = Run(
            id=uuid.uuid4(),
            user_id=user.id,
            status="success",
        )
        db.add_all([user, run])

        raw_jobs = []
        results = []
        for i in range(n_jobs):
            raw = _make_synthetic_job(i, base_time)
            job_id = uuid.uuid5(uuid.NAMESPACE_URL, raw["job_url"])
            raw_jobs.append(
                {
                    "id": job_id,
                    "job_url": raw["job_url"],
                    "title": raw["title"],
                    "company": raw["company"],
                    "description": raw["description"],
                    "location": raw["location"],
                    "site": raw["site"],
                    "date_posted": raw["date_posted"],
                    "active": True,
                }
            )
            results.append(
                {
                    "id": uuid.uuid4(),
                    "run_id": run.id,
                    "user_id": user.id,
                    "job_id": job_id,
                    "final_score": float((i * 17) % 100),
                    "semantic_score": 0.75,
                    "seniority_score": 0.8,
                    "company_tier": "tier_a",
                    "explanation": {"matched_skills": ["python"]},
                }
            )
        for start in range(0, len(raw_jobs), 500):
            await db.execute(sqlite_insert(JobRaw).values(raw_jobs[start : start + 500]))
            await db.execute(sqlite_insert(JobResult).values(results[start : start + 500]))
        await db.commit()

        async def override_get_db():
            yield db

        app.dependency_overrides[get_db] = override_get_db
        transport = ASGITransport(app=app)
        latencies_ms: list[float] = []

        async with AsyncClient(transport=transport, base_url="http://test") as client:
            # Register/login or bypass auth? Let's register+login once
            await client.post(
                "/api/auth/register",
                json={"email": "bench2@test.com", "password": "pass"},
            )
            # Use existing user by creating token directly
            from api.auth import create_access_token

            token = create_access_token(user.id, user.email)
            headers = {"Authorization": f"Bearer {token}"}

            queries = [
                "/api/jobs?page=1&limit=50",
                "/api/jobs?page=2&limit=50&sort=newest",
                "/api/jobs?page=1&limit=50&q=AI",
                "/api/jobs?page=1&limit=50&min_score=50&source=remotive",
                "/api/jobs?page=5&limit=50&sort=company",
            ]
            # Warmup
            warm_resp = await client.get(queries[0], headers=headers)
            assert warm_resp.status_code == 200
            assert len(warm_resp.json()["jobs"]) > 0, "Expected populated /api/jobs response"

            for _ in range(4):
                for url in queries:
                    t0 = time.perf_counter()
                    resp = await client.get(url, headers=headers)
                    latencies_ms.append((time.perf_counter() - t0) * 1000.0)
                    assert resp.status_code == 200

        app.dependency_overrides.clear()

    await engine.dispose()
    return {
        "requests": len(latencies_ms),
        "p50_ms": round(_percentile(latencies_ms, 50), 2),
        "p95_ms": round(_percentile(latencies_ms, 95), 2),
        "mean_ms": round(statistics.mean(latencies_ms), 2),
    }


async def run_all() -> dict[str, Any]:
    ingest = await bench_ingest(1000)
    embeddings = await bench_embeddings(cold_jobs=500, warm_1k=1000, warm_5k=5000)
    ranking, top_200, event_loop = await bench_ranking_and_event_loop(5000)
    api_jobs = await bench_api_jobs(5000)
    return {
        "timestamp": datetime.now(UTC).isoformat(),
        "ingest_1k": ingest,
        "embeddings": embeddings,
        "ranking_5k": ranking,
        "event_loop": event_loop,
        "api_jobs_5k": api_jobs,
        "golden_top_200": top_200,
    }


def _print_comparison(baseline: dict[str, Any], current: dict[str, Any]) -> None:
    def _row(name: str, base_val: float, curr_val: float, unit: str = "ms") -> None:
        delta = curr_val - base_val
        pct = ((curr_val - base_val) / base_val * 100.0) if base_val else 0.0
        print(
            f"  {name:<32} {base_val:>9.2f}{unit} -> {curr_val:>9.2f}{unit}  ({pct:+.1f}%)"
        )

    print("\n=== Benchmark Comparison ===")
    _row("Ingest 1k", baseline["ingest_1k"]["elapsed_ms"], current["ingest_1k"]["elapsed_ms"])
    _row("Embed cold 500", baseline["embeddings"]["cold_500_ms"], current["embeddings"]["cold_500_ms"])
    _row("Embed warm 1k", baseline["embeddings"]["warm_1000_ms"], current["embeddings"]["warm_1000_ms"])
    _row("Embed warm 5k", baseline["embeddings"]["warm_5000_ms"], current["embeddings"]["warm_5000_ms"])
    _row("Rank 5k", baseline["ranking_5k"]["elapsed_ms"], current["ranking_5k"]["elapsed_ms"])
    _row("Event-loop max stall", baseline["event_loop"]["max_stall_ms"], current["event_loop"]["max_stall_ms"])
    _row("GET /api/jobs p50", baseline["api_jobs_5k"]["p50_ms"], current["api_jobs_5k"]["p50_ms"])
    _row("GET /api/jobs p95", baseline["api_jobs_5k"]["p95_ms"], current["api_jobs_5k"]["p95_ms"])

    rho, common_n = spearman_correlation(
        baseline.get("golden_top_200", []), current.get("golden_top_200", [])
    )
    print(f"\n  Golden Top-200 overlap: {common_n}/200 | Spearman rho: {rho:.6f}")


def main() -> None:
    parser = argparse.ArgumentParser(description="SignalRank performance benchmark")
    parser.add_argument(
        "--save-baseline",
        type=Path,
        default=None,
        help="Path to write baseline JSON results",
    )
    parser.add_argument(
        "--compare",
        type=Path,
        default=None,
        help="Path to baseline JSON to compare against",
    )
    args = parser.parse_args()

    results = asyncio.run(run_all())

    summary = {k: v for k, v in results.items() if k != "golden_top_200"}
    print(json.dumps(summary, indent=2))

    if args.save_baseline:
        args.save_baseline.parent.mkdir(parents=True, exist_ok=True)
        args.save_baseline.write_text(json.dumps(results, indent=2))
        print(f"\nSaved baseline to {args.save_baseline}")

    if args.compare:
        baseline = json.loads(args.compare.read_text())
        _print_comparison(baseline, results)


if __name__ == "__main__":
    main()
