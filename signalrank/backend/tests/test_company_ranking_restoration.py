from datetime import datetime, timedelta, timezone
import math
import uuid

import numpy as np
import pandas as pd
import pytest
from sqlalchemy import select
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from api.database import Base
from api.models import CompanyReputation, JobRaw
from batch.company_enrichment import enrich_company_reputations
from batch.context import load_base_config, reset_base_config
from batch.embedding_cache import PgEmbeddingCache
from batch.ranker import (
    DIRECT_ATS_SITES,
    _apply_additive_scoring,
    _apply_pre_filters,
    _apply_prestige_and_tier_d_adjustments,
    _order_ranked_jobs,
    load_jobs_dataframe,
    score_jobs_for_user,
)
from batch.worker import _extract_enrichment_targets
from domain.company import (
    CompanyScorer,
    resolve_effective_company_reputation,
)
from domain.embeddings import (
    build_job_embedding_text,
    build_resume_embedding_text,
    fingerprint_text,
)
from llm.company_reputation import (
    MAX_RATIONALE_LENGTH,
    SYSTEM_PROMPT,
    CompanyReputationAssessor,
)
from llm.openrouter import PreflightStatus


def _fresh_base_cfg() -> dict:
    reset_base_config()
    return load_base_config()


def test_base_config_restores_curated_tiers_floor_and_max_results():
    cfg = _fresh_base_cfg()
    ranking = cfg["ranking"]
    assert ranking["company_semantic_floor"] == pytest.approx(0.45)
    assert ranking["stage1_semantic_floor"] == pytest.approx(0.35)
    assert ranking["prestige_gate_semantic"] == pytest.approx(0.45)
    assert ranking["prestige_boost_alpha"] == pytest.approx(12.0)
    assert ranking["tier_d_penalty"] == pytest.approx(15.0)
    assert ranking["max_results"] == 1000

    weights = ranking["scoring_weights"]
    assert weights["company_fit"] == pytest.approx(0.45)
    assert weights["skills_match"] == pytest.approx(0.25)
    assert weights["location"] == pytest.approx(0.12)
    assert weights["seniority"] == pytest.approx(0.10)
    assert weights["recency"] == pytest.approx(0.08)
    assert sum(weights.values()) == pytest.approx(1.0)

    company_cfg = cfg["company_scoring"]
    assert 20 <= len(company_cfg.get("tier_s", [])) <= 30
    assert 45 <= len(company_cfg.get("tier_a", [])) <= 60
    seen: dict[str, str] = {}
    for tier in ("tier_s", "tier_a", "tier_b", "tier_c", "tier_d"):
        entries = company_cfg.get(tier, [])
        assert len(entries) >= 20
        for name in entries:
            key = name.strip().casefold()
            assert key not in seen, f"Duplicate company {name!r} in {tier} and {seen[key]}"
            seen[key] = tier


def test_company_scorer_curated_baseline_and_aliases():
    cfg = _fresh_base_cfg()
    scorer = CompanyScorer(cfg)

    # Aliases and legal suffixes resolve in O(1)
    assert scorer.classify("Google") == "tier_s"
    assert scorer.classify("Google India") == "tier_s"
    assert scorer.classify("Google LLC") == "tier_s"
    assert scorer.classify("Alphabet Inc.") == "tier_s"
    assert scorer.classify("Meta Platforms, Inc.") == "tier_s"
    assert scorer.classify("Amazon.com Services LLC") == "tier_s"
    assert scorer.classify("AWS") == "tier_s"
    assert scorer.classify("Stripe, Inc.") == "tier_s"
    assert scorer.classify("Databricks Inc.") == "tier_s"

    # High-bar product & India unicorns in Tier A
    assert scorer.classify("Razorpay Software Pvt Ltd") == "tier_a"
    assert scorer.classify("PhonePe") == "tier_a"
    assert scorer.classify("Coinbase") == "tier_a"

    # Established enterprise & IT services separation
    assert scorer.classify("Siemens") == "tier_b"
    assert scorer.classify("John Deere") == "tier_c"
    assert scorer.classify("Tata Consultancy Services") == "tier_d"
    assert scorer.classify("Infosys Limited") == "tier_d"
    assert scorer.classify("Wipro") == "tier_d"
    assert scorer.classify("Deloitte Consulting") == "tier_d"
    assert scorer.classify("Random Unknown Agency XYZ") == "default"


def test_resolve_effective_company_reputation_precedence():
    cfg = _fresh_base_cfg()
    scorer = CompanyScorer(cfg)

    # 1. Curated baseline when AI reputation is missing
    baseline = resolve_effective_company_reputation("Google India", None, scorer)
    assert baseline["company_tier"] == "tier_s"
    assert baseline["company_score"] == 100.0
    assert baseline["confidence"] == 0.80
    assert baseline["source"] == "curated_baseline"
    assert baseline["rationale"]

    # 2. Failed or low-confidence AI row falls back to curated baseline
    failed_ai = {
        "reputation_tier": "unknown",
        "reputation_score": None,
        "confidence": 0.0,
        "assessment_status": "invalid_response",
        "manual_override": False,
    }
    fallback_after_fail = resolve_effective_company_reputation(
        "Stripe, Inc.", failed_ai, scorer
    )
    assert fallback_after_fail["company_tier"] == "tier_s"
    assert fallback_after_fail["company_score"] == 100.0
    assert fallback_after_fail["source"] == "curated_baseline"

    low_conf_ai = {
        "reputation_tier": "C",
        "reputation_score": 38.0,
        "confidence": 0.45,
        "assessment_status": "assessed",
        "manual_override": False,
    }
    fallback_low_conf = resolve_effective_company_reputation(
        "Razorpay", low_conf_ai, scorer
    )
    assert fallback_low_conf["company_tier"] == "tier_a"
    assert fallback_low_conf["company_score"] == 80.0
    assert fallback_low_conf["source"] == "curated_baseline"

    # 3. Curated baseline takes precedence over non-manual AI rows (prevents
    #    stale/poisoned LLM assessments from rating Deloitte/HCLTech as Tier S/A!)
    stale_ai_tier_s = {
        "reputation_tier": "S",
        "reputation_score": 88.0,
        "confidence": 0.95,
        "rationale": "Large global consultancy.",
        "assessment_status": "assessed",
        "manual_override": False,
    }
    deloitte_res = resolve_effective_company_reputation("Deloitte", stale_ai_tier_s, scorer)
    assert deloitte_res["company_tier"] == "tier_d"
    assert deloitte_res["company_score"] == 10.0
    assert deloitte_res["source"] == "curated_baseline"

    hcl_res = resolve_effective_company_reputation("HCLTech", stale_ai_tier_s, scorer)
    assert hcl_res["company_tier"] == "tier_d"
    assert hcl_res["company_score"] == 10.0
    assert hcl_res["source"] == "curated_baseline"

    # 4. High-confidence AI assessment still scores uncovered long-tail companies
    strong_ai = {
        "reputation_tier": "A",
        "reputation_score": 84.0,
        "confidence": 0.92,
        "rationale": "Breakout autonomous robotics startup.",
        "assessment_status": "assessed",
        "manual_override": False,
    }
    ai_wins = resolve_effective_company_reputation("Acme Frontier Robotics", strong_ai, scorer)
    assert ai_wins["company_tier"] == "tier_a"
    assert ai_wins["company_score"] == 84.0
    assert ai_wins["confidence"] == 0.92
    assert ai_wins["source"] == "ai_assessed"
    assert ai_wins["rationale"] == "Breakout autonomous robotics startup."

    # 5. Manual override always wins — even over curated employers
    manual = {
        "reputation_tier": "A",
        "reputation_score": 82.0,
        "confidence": 1.0,
        "rationale": "Verified by admin.",
        "assessment_status": "assessed",
        "manual_override": True,
    }
    manual_wins = resolve_effective_company_reputation("Deloitte", manual, scorer)
    assert manual_wins["company_tier"] == "tier_a"
    assert manual_wins["company_score"] == 82.0
    assert manual_wins["source"] == "manual_override"

    # 6. Unknown company with no AI falls back to neutral default (28.0)
    unknown = resolve_effective_company_reputation("Mystery Shop LLC", None, scorer)
    assert unknown == {
        "company_tier": "default",
        "company_score": 28.0,
        "confidence": 0.0,
        "source": "default",
        "rationale": None,
    }


@pytest.mark.asyncio
async def test_llm_reputation_validator_resilience_for_free_models():
    assert "merely because it is large or well known" not in SYSTEM_PROMPT.lower()

    long_rationale = "Established engineering organization. " * 12
    assert len(long_rationale) > MAX_RATIONALE_LENGTH

    class ResilientFakeLLM:
        last_model = "free/test-resilient"

        async def llm_json(self, **kwargs):
            return {
                "rubric_version": "company-reputation-v1",
                "assessments": [
                    {
                        # Alias + casing drift + float score + benign extra key + long rationale
                        "canonical_name": "Google LLC",
                        "display_name": "Google",
                        "score": 93.6,
                        "tier": "s",
                        "confidence": 0.91,
                        "rationale": long_rationale,
                    },
                    {
                        # Minor boundary drift: score=84 (high A) labeled S -> derived as A
                        "canonical_name": "Stripe",
                        "score": 84,
                        "tier": "S",
                        "confidence": 0.88,
                        "rationale": "Strong developer payments platform.",
                    },
                    {
                        # Wild mismatch (51 vs A, drift=19) -> still rejected
                        "canonical_name": "bad drift",
                        "score": 51,
                        "tier": "A",
                        "confidence": 0.8,
                        "rationale": "Inconsistent score and tier.",
                    },
                ],
            }

    assessor = CompanyReputationAssessor(
        ResilientFakeLLM(),
        aliases={"Google LLC": "Google", "Google India": "Google"},
    )
    results = await assessor.assess(["Google India", "Stripe", "Bad Drift"])

    assert results["google"].assessment_status == "assessed"
    assert results["google"].score == 94
    assert results["google"].tier == "S"
    assert len(results["google"].rationale) <= MAX_RATIONALE_LENGTH

    assert results["stripe"].assessment_status == "assessed"
    assert results["stripe"].score == 84
    assert results["stripe"].tier == "A"

    assert results["bad drift"].assessment_status == "invalid_response"
    assert results["bad drift"].score is None


@pytest.mark.asyncio
async def test_company_enrichment_fixes_60_day_failure_poisoning_and_uses_aliases():
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    factory = async_sessionmaker(engine, expire_on_commit=False)

    class FailingThenSucceedingLLM:
        last_model = "free/test"

        def __init__(self):
            self.calls = 0

        async def preflight(self):
            return PreflightStatus(status="ready", authenticated=True)

        async def llm_json(self, **kwargs):
            self.calls += 1
            if self.calls == 1:
                return {"_error": "invalid_json"}
            return {
                "assessments": [
                    {
                        "canonical_name": "google",
                        "score": 96,
                        "tier": "S",
                        "confidence": 0.95,
                        "rationale": "Global technology and engineering leader.",
                    }
                ]
            }

    try:
        async with factory() as db:
            now = datetime.now(timezone.utc)
            # 1. First failure should get short 2h TTL, NOT 60 days
            llm = FailingThenSucceedingLLM()
            first = await enrich_company_reputations(
                db, llm, companies=["Google India", "Alphabet Inc."]
            )
            assert first.unknown == 1
            assert llm.calls == 1

            row = (
                await db.execute(
                    select(CompanyReputation).where(
                        CompanyReputation.canonical_name == "google"
                    )
                )
            ).scalar_one()
            assert row.assessment_status == "invalid_response"
            exp = (
                row.expires_at.replace(tzinfo=timezone.utc)
                if row.expires_at.tzinfo is None
                else row.expires_at
            )
            assert exp <= now + timedelta(hours=2, minutes=5)

            # 2. Simulate an existing poisoned 60-day invalid_response row -> immediately retried
            row.expires_at = now + timedelta(days=55)
            await db.commit()

            healed = await enrich_company_reputations(
                db, llm, companies=["Google LLC"]
            )
            assert healed.assessed == 1
            assert llm.calls == 2
            await db.refresh(row)
            assert row.assessment_status == "assessed"
            assert row.reputation_tier == "S"
            assert row.reputation_score == 96
            exp_healed = (
                row.expires_at.replace(tzinfo=timezone.utc)
                if row.expires_at.tzinfo is None
                else row.expires_at
            )
            assert exp_healed >= now + timedelta(days=59)
    finally:
        await engine.dispose()


def test_top_reputed_and_selected_tiers_prefilter_use_curated_baseline():
    cfg = _fresh_base_cfg()
    frame = pd.DataFrame(
        {
            "title": ["AI Engineer", "AI Engineer", "AI Engineer", "AI Engineer"],
            "company": [
                "Google India",
                "Razorpay Software",
                "Infosys Limited",
                "Unknown Boutique Shop",
            ],
            "description": ["", "", "", ""],
            "ai_company_tier": ["unknown", "unknown", "unknown", "unknown"],
            "company_reputation_confidence": [0.0, 0.0, 0.0, 0.0],
            "ai_assessment_status": [
                "invalid_response",
                None,
                None,
                None,
            ],
        }
    )

    top_filtered = _apply_pre_filters(
        frame,
        {
            **cfg,
            "company_preferences": {"filter_mode": "top_reputed"},
        },
    )
    assert top_filtered["company"].tolist() == ["Google India", "Razorpay Software"]

    tier_s_filtered = _apply_pre_filters(
        frame,
        {
            **cfg,
            "company_preferences": {
                "filter_mode": "selected_tiers",
                "tiers": ["tier_s"],
            },
        },
    )
    assert tier_s_filtered["company"].tolist() == ["Google India"]


def test_semantic_floor_045_preserves_tier_s_advantage_and_tiebreaks():
    cfg = _fresh_base_cfg()
    now = datetime.now(timezone.utc)
    frame = pd.DataFrame(
        {
            "title": ["AI Engineer", "AI Engineer", "AI Engineer", "AI Engineer"],
            "description": ["Python ML"] * 4,
            "company": ["Google", "Unknown Co", "Infosys", "Google"],
            "company_tier": ["tier_s", "default", "tier_d", "tier_s"],
            "_effective_company_base_score": [100.0, 28.0, 10.0, 100.0],
            "semantic_score": [0.52, 0.52, 0.52, 0.225],
            "skill_overlap": [2, 2, 2, 2],
            "seniority_score": [1.0, 1.0, 1.0, 1.0],
            "location_weight": [1.4, 1.4, 1.4, 1.4],
            "date_posted": [now] * 4,
        }
    )
    scored = _apply_additive_scoring(frame.copy(), cfg)

    # At sem=0.52 (>= 0.45 floor), Tier-S keeps full 100.0 score
    assert scored.loc[0, "company_score"] == pytest.approx(100.0)
    assert scored.loc[1, "company_score"] == pytest.approx(28.0)
    assert scored.loc[2, "company_score"] == pytest.approx(10.0)
    assert scored.loc[0, "final_score"] > scored.loc[1, "final_score"] > scored.loc[2, "final_score"]

    # At sem=0.225 (half of 0.45 floor), company score is dampened by 0.5x
    assert scored.loc[3, "company_score"] == pytest.approx(50.0)

    # Tie-breaker: equal final_score orders by company_score DESC, then date_posted DESC
    tied = pd.DataFrame(
        {
            "title": ["Role A", "Role B", "Role C"],
            "match_lane": ["primary", "primary", "primary"],
            "final_score": [75.0, 75.0, 75.0],
            "company_score": [28.0, 100.0, 100.0],
            "date_posted": [
                now,
                now - timedelta(days=5),
                now - timedelta(days=1),
            ],
        }
    )
    ordered = _order_ranked_jobs(tied, prioritize_primary_lane=True)
    assert ordered["title"].tolist() == ["Role C", "Role B", "Role A"]


@pytest.mark.asyncio
async def test_evergreen_ats_age_exemption_in_db_and_prefilters():
    assert {"greenhouse", "ashby", "lever", "smartrecruiters"}.issubset(DIRECT_ATS_SITES)
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    factory = async_sessionmaker(engine, expire_on_commit=False)

    now = datetime.now(timezone.utc)
    ninety_days_ago = now - timedelta(days=90)
    forty_five_days_ago = now - timedelta(days=45)

    try:
        async with factory() as db:
            db.add_all(
                [
                    JobRaw(
                        id=str(uuid.uuid4()),
                        job_url="https://evergreen.example/gh-live",
                        title="Staff Software Engineer",
                        company="Stripe",
                        description="Build payments infrastructure.",
                        location="Remote",
                        site="greenhouse",
                        date_posted=ninety_days_ago,
                        last_seen=now,
                        active=True,
                    ),
                    JobRaw(
                        id=str(uuid.uuid4()),
                        job_url="https://evergreen.example/ashby-live",
                        title="ML Engineer",
                        company="Anthropic",
                        description="Train frontier models.",
                        location="San Francisco",
                        site="ashby",
                        date_posted=ninety_days_ago,
                        last_seen=now - timedelta(days=2),
                        active=True,
                    ),
                    JobRaw(
                        id=str(uuid.uuid4()),
                        job_url="https://evergreen.example/gh-stale-seen",
                        title="Old ATS Role",
                        company="Stripe",
                        description="Stale last_seen.",
                        location="Remote",
                        site="greenhouse",
                        date_posted=ninety_days_ago,
                        last_seen=forty_five_days_ago,
                        active=True,
                    ),
                    JobRaw(
                        id=str(uuid.uuid4()),
                        job_url="https://evergreen.example/indeed-old",
                        title="Old Aggregator Role",
                        company="Stripe",
                        description="Old Indeed posting.",
                        location="Remote",
                        site="indeed",
                        date_posted=ninety_days_ago,
                        last_seen=now,
                        active=True,
                    ),
                ]
            )
            await db.commit()

            loaded = await load_jobs_dataframe(db, max_age_days=30)
            assert set(loaded["job_url"].tolist()) == {
                "https://evergreen.example/gh-live",
                "https://evergreen.example/ashby-live",
            }

            # Verify _apply_pre_filters enforces the exact same rule
            all_rows = await load_jobs_dataframe(db, max_age_days=None)
            filtered = _apply_pre_filters(all_rows, {"ranking": {"max_job_age_days": 30}})
            assert set(filtered["job_url"].tolist()) == {
                "https://evergreen.example/gh-live",
                "https://evergreen.example/ashby-live",
            }
    finally:
        await engine.dispose()


def test_gated_prestige_bonus_and_tier_d_dampener_with_explainability():
    cfg = _fresh_base_cfg()
    now = datetime.now(timezone.utc)
    frame = pd.DataFrame(
        {
            "title": ["AI Engineer", "AI Engineer", "AI Engineer", "AI Engineer"],
            "description": ["Python ML"] * 4,
            "company": ["Google", "Google", "Unknown Co", "Infosys"],
            "company_tier": ["tier_s", "tier_s", "default", "tier_d"],
            "_effective_company_base_score": [100.0, 100.0, 28.0, 10.0],
            "semantic_score": [0.55, 0.40, 0.55, 0.55],
            "skill_overlap": [2, 2, 2, 2],
            "seniority_score": [1.0, 1.0, 1.0, 1.0],
            "location_weight": [1.4, 1.4, 1.4, 1.4],
            "date_posted": [now] * 4,
        }
    )
    base_scored = _apply_additive_scoring(frame.copy(), cfg)
    before_scores = base_scored["final_score"].to_numpy(copy=True)
    adjusted = _apply_prestige_and_tier_d_adjustments(base_scored.copy(), cfg)

    # Row 0: Tier S (100.0) with sem=0.55 >= 0.45 -> receives full +12.0 prestige bonus
    expected_bonus = 12.0
    assert adjusted.loc[0, "prestige_bonus"] == pytest.approx(expected_bonus, abs=1e-6)
    assert adjusted.loc[0, "tier_d_penalty"] == pytest.approx(0.0)
    assert adjusted.loc[0, "final_score"] == pytest.approx(
        min(100.0, before_scores[0] + expected_bonus), abs=1e-6
    )

    # Row 1: Tier S with sem=0.40 < 0.45 -> gated out, prestige_bonus == 0.0
    assert adjusted.loc[1, "prestige_bonus"] == pytest.approx(0.0)
    assert adjusted.loc[1, "tier_d_penalty"] == pytest.approx(0.0)
    assert adjusted.loc[1, "final_score"] == pytest.approx(before_scores[1], abs=1e-6)

    # Row 2: Default company (28.0) with sem=0.55 -> 0 bonus, 0 penalty
    assert adjusted.loc[2, "prestige_bonus"] == pytest.approx(0.0)
    assert adjusted.loc[2, "tier_d_penalty"] == pytest.approx(0.0)
    assert adjusted.loc[2, "final_score"] == pytest.approx(before_scores[2], abs=1e-6)

    # Row 3: Tier D with sem=0.55 -> explicit -15.0 dampener
    assert adjusted.loc[3, "prestige_bonus"] == pytest.approx(0.0)
    assert adjusted.loc[3, "tier_d_penalty"] == pytest.approx(15.0)
    assert adjusted.loc[3, "final_score"] == pytest.approx(
        max(0.0, before_scores[3] - 15.0), abs=1e-6
    )


@pytest.mark.asyncio
async def test_stage1_preprune_preserves_small_corpus_and_prunes_large_corpus():
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    factory = async_sessionmaker(engine, expire_on_commit=False)

    resume = "Senior Backend Engineer skilled in Python and PostgreSQL."
    skills = ["python", "postgresql"]
    cfg = _fresh_base_cfg()
    now = datetime.now(timezone.utc)

    res_vec = np.zeros(384, dtype=np.float32)
    res_vec[0] = 1.0

    def vec_with_sim(sim: float) -> list[float]:
        v = np.zeros(384, dtype=np.float32)
        v[0] = sim
        v[1] = math.sqrt(max(0.0, 1.0 - sim * sim))
        return v.tolist()

    job_rows = []
    cache_entries = [
        (
            fingerprint_text(build_resume_embedding_text(resume_text=resume, distilled=None)),
            res_vec.tolist(),
        )
    ]
    # 30 high-sim jobs (>= 0.52) + 20 low-sim jobs (0.25 < stage1_floor=0.35)
    for i in range(50):
        high = i < 30
        title = f"Senior Backend Engineer #{i}"
        company = "Stripe" if (high and i % 3 == 0) else ("Infosys" if high and i % 3 == 1 else f"MidCo {i}")
        desc = "Build Python and PostgreSQL distributed backend services."
        sim = 0.56 if high else 0.25
        job_rows.append(
            {
                "id": str(uuid.uuid5(uuid.NAMESPACE_URL, f"https://stage1.example/{i}")),
                "job_url": f"https://stage1.example/{i}",
                "title": title,
                "company": company,
                "description": desc,
                "location": "Remote",
                "site": "greenhouse",
                "date_posted": now - timedelta(days=90),  # Evergreen ATS >30d!
                "last_seen": now,
                "active": True,
            }
        )
        emb_txt = build_job_embedding_text(title=title, description=desc, cfg=cfg)
        cache_entries.append((fingerprint_text(emb_txt), vec_with_sim(sim)))

    try:
        async with factory() as db:
            await db.execute(sqlite_insert(JobRaw).values(job_rows))
            await db.commit()
            cache = PgEmbeddingCache.for_config(db, cfg)
            await cache.store_vectors(cache_entries)

            # 1. Small corpus (50 <= max_results=1000): ALL 50 retained (0.25 jobs NOT pruned)
            small_ranked = await score_jobs_for_user(
                db,
                "stage1-user",
                resume,
                {"profile_intent": {"roles": ["Senior Backend Engineer"]}},
                resume_skills=skills,
            )
            assert len(small_ranked) == 50
            assert small_ranked.iloc[0]["company"] == "Stripe"
            assert small_ranked.iloc[0]["explanation"]["prestige_bonus"] > 0
            infosys_rows = small_ranked[small_ranked["company"] == "Infosys"]
            assert (infosys_rows["explanation"].map(lambda e: e["tier_d_penalty"]) == 15.0).all()

            # 2. Large-corpus cap (max_results=20 < 30 high-sim jobs): Stage-1 prunes all <0.35 rows
            capped_ranked = await score_jobs_for_user(
                db,
                "stage1-user",
                resume,
                {
                    "profile_intent": {"roles": ["Senior Backend Engineer"]},
                    "ranking": {"max_results": 20},
                },
                resume_skills=skills,
            )
            assert len(capped_ranked) == 20
            assert (capped_ranked["semantic_score"] >= 0.35).all()
            assert capped_ranked.iloc[0]["company"] == "Stripe"
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_score_jobs_exceeds_200_cap_preserves_broader_and_ranks_top_companies_first():
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    factory = async_sessionmaker(engine, expire_on_commit=False)

    resume = "Senior AI Engineer skilled in Python, PyTorch, and distributed systems."
    skills = ["python", "pytorch"]
    cfg_overrides = {
        "profile_intent": {"roles": ["AI Engineer"]},
        "location_scoring": {"preferred_locations": ["Remote"], "preferred_weight": 1.4},
    }
    cfg = _fresh_base_cfg()
    now = datetime.now(timezone.utc)

    res_vec = np.zeros(384, dtype=np.float32)
    res_vec[0] = 1.0

    def vec_with_sim(sim: float) -> list[float]:
        v = np.zeros(384, dtype=np.float32)
        v[0] = sim
        v[1] = math.sqrt(max(0.0, 1.0 - sim * sim))
        return v.tolist()

    job_rows = []
    cache_entries = [
        (
            fingerprint_text(build_resume_embedding_text(resume_text=resume, distilled=None)),
            res_vec.tolist(),
        )
    ]

    # 120 primary jobs (mix of Google India, Stripe, Unknown Startup, Infosys) + 230 broader jobs = 350
    primary_companies = ["Google India", "Stripe, Inc.", "Unknown Startup", "Infosys Limited"]
    for i in range(350):
        is_primary = i < 120
        title = f"Senior AI Engineer #{i}" if is_primary else f"Backend Developer #{i}"
        company = (
            primary_companies[i % len(primary_companies)]
            if is_primary
            else f"Broader Co {i % 15}"
        )
        desc = "Build Python and PyTorch ML services at scale."
        job_id = str(uuid.uuid5(uuid.NAMESPACE_URL, f"https://restore.example/{i}"))
        job_rows.append(
            {
                "id": job_id,
                "job_url": f"https://restore.example/{i}",
                "title": title,
                "company": company,
                "description": desc,
                "location": "Remote",
                "site": "greenhouse",
                "date_posted": now - timedelta(days=i % 5),
                "active": True,
            }
        )
        emb_txt = build_job_embedding_text(title=title, description=desc, cfg=cfg)
        cache_entries.append((fingerprint_text(emb_txt), vec_with_sim(0.55)))

    try:
        async with factory() as db:
            await db.execute(sqlite_insert(JobRaw).values(job_rows))
            await db.commit()

            cache = PgEmbeddingCache.for_config(db, cfg)
            await cache.store_vectors(cache_entries)

            ranked = await score_jobs_for_user(
                db,
                "restore-user",
                resume,
                cfg_overrides,
                resume_skills=skills,
            )

            # Returns all 350 rows (not truncated at 200) and preserves broader lane
            assert len(ranked) == 350
            assert (ranked["match_lane"] == "primary").sum() == 120
            assert (ranked["match_lane"] == "broader").sum() == 230

            # Top results are Tier-S product companies via curated baseline (zero DB rows in company_reputations!)
            top_20_tiers = ranked.head(20)["company_tier"].tolist()
            assert all(t == "tier_s" for t in top_20_tiers)
            assert ranked.iloc[0]["company"] in {"Google India", "Stripe, Inc."}
            assert ranked.iloc[0]["explanation"]["company_reputation_source"] == "curated_baseline"
            assert (
                "Company reputation evidence is limited or unverified."
                not in ranked.iloc[0]["explanation"]["concerns"]
            )
    finally:
        await engine.dispose()


def test_worker_extract_enrichment_targets_expands_beyond_top_50_and_skips_fresh():
    rows = []
    # 70 distinct companies across ranks 1..140; rank > 50 companies have higher frequency
    for i in range(140):
        company = f"HighFreqCo {i % 10}" if i >= 60 else f"SingleCo {i}"
        source = "ai_assessed" if company == "SingleCo 0" else "default"
        rows.append(
            {
                "id": f"job-{i}",
                "company": company,
                "semantic_score": 0.72 if i >= 60 else 0.50,
                "company_reputation_source": source,
            }
        )
    df = pd.DataFrame(rows)

    job_ids, companies = _extract_enrichment_targets(
        df,
        limit=50,
        company_limit=100,
        fresh_assessed_canonicals={"singleco 1"},
    )

    assert len(job_ids) == 50
    # Companies beyond rank 50 are included and prioritized by frequency + semantic score
    assert len(companies) == 68  # 70 unique minus SingleCo 0 (ai_assessed) and SingleCo 1 (fresh)
    assert companies[:10] == [f"HighFreqCo {k}" for k in range(10)]
    assert "SingleCo 0" not in companies
    assert "SingleCo 1" not in companies


@pytest.mark.asyncio
async def test_b3_brand_first_weights_curated_precedence_and_bnb_parity():
    """Verify B3 brand-first weights, curated-over-AI precedence, and exact BnB parity."""
    import batch.ranker as ranker

    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    factory = async_sessionmaker(engine, expire_on_commit=False)

    resume = "Senior Backend Engineer with Python, PostgreSQL, Go, and distributed systems."
    skills = ["python", "postgresql", "go"]
    cfg = _fresh_base_cfg()
    now = datetime.now(timezone.utc)

    res_vec = np.zeros(384, dtype=np.float32)
    res_vec[0] = 1.0

    def vec_with_sim(sim: float) -> list[float]:
        v = np.zeros(384, dtype=np.float32)
        v[0] = sim
        v[1] = math.sqrt(max(0.0, 1.0 - sim * sim))
        return v.tolist()

    # Build 450 rows (> _PRUNE_MIN_ROWS=400) so Branch-and-Bound pruning actively triggers
    job_rows = []
    cache_entries = [
        (
            fingerprint_text(build_resume_embedding_text(resume_text=resume, distilled=None)),
            res_vec.tolist(),
        )
    ]

    special_specs = [
        # Matching Tier-S company (sem=0.52 >= 0.45) should beat slightly higher-sem Unknown & Tier-B
        ("Stripe", "Senior Backend Engineer - Payments", 0.52),
        ("Unknown Shop Labs", "Senior Backend Engineer - Core", 0.62),
        ("Dropbox", "Senior Backend Engineer - Storage", 0.58),
        # Curated Tier-D with poisoned non-manual AI Tier-S row MUST stay Tier-D (-15 penalty)!
        ("Deloitte", "Senior Backend Engineer - Cloud", 0.65),
        # Uncovered long-tail company with valid AI Tier-A row keeps AI Tier-A!
        ("HyperNova Robotics", "Senior Backend Engineer - Platform", 0.54),
    ]
    for idx, (comp, title, sim) in enumerate(special_specs):
        desc = f"{title} at {comp}. Python, PostgreSQL, Go distributed backend."
        job_rows.append(
            {
                "id": str(uuid.uuid5(uuid.NAMESPACE_URL, f"https://b3.example/special/{idx}")),
                "job_url": f"https://b3.example/special/{idx}",
                "title": title,
                "company": comp,
                "description": desc,
                "location": "Remote",
                "site": "greenhouse",
                "date_posted": now - timedelta(days=1),
                "last_seen": now,
                "active": True,
            }
        )
        cache_entries.append(
            (fingerprint_text(build_job_embedding_text(title=title, description=desc, cfg=cfg)), vec_with_sim(sim))
        )

    for i in range(445):
        comp = "Datadog" if i % 10 == 0 else (f"MidStartup {i % 25}")
        title = f"Senior Backend Engineer #{i}"
        desc = f"{title} building Python and PostgreSQL services."
        sim = 0.46 + (i % 15) * 0.005
        job_rows.append(
            {
                "id": str(uuid.uuid5(uuid.NAMESPACE_URL, f"https://b3.example/bulk/{i}")),
                "job_url": f"https://b3.example/bulk/{i}",
                "title": title,
                "company": comp,
                "description": desc,
                "location": "Remote",
                "site": "greenhouse",
                "date_posted": now - timedelta(days=2),
                "last_seen": now,
                "active": True,
            }
        )
        cache_entries.append(
            (fingerprint_text(build_job_embedding_text(title=title, description=desc, cfg=cfg)), vec_with_sim(sim))
        )

    try:
        async with factory() as db:
            db.add_all(
                [
                    # Poisoned non-manual AI row claiming Deloitte is Tier S (88.0)
                    CompanyReputation(
                        canonical_name="deloitte",
                        display_name="Deloitte",
                        reputation_score=88.0,
                        reputation_tier="S",
                        confidence=0.95,
                        rationale="Poisoned AI override test.",
                        assessment_status="assessed",
                        manual_override=False,
                    ),
                    # Valid AI row for uncovered long-tail company
                    CompanyReputation(
                        canonical_name="hypernova robotics",
                        display_name="HyperNova Robotics",
                        reputation_score=82.0,
                        reputation_tier="A",
                        confidence=0.90,
                        rationale="High-bar robotics startup.",
                        assessment_status="assessed",
                        manual_override=False,
                    ),
                ]
            )
            await db.execute(sqlite_insert(JobRaw).values(job_rows))
            await db.commit()
            cache = PgEmbeddingCache.for_config(db, cfg)
            await cache.store_vectors(cache_entries)

            overrides = {
                "profile_intent": {"roles": ["Senior Backend Engineer"]},
                "ranking": {"max_results": 50},
            }
            pruned = await score_jobs_for_user(
                db, "b3-user", resume, overrides, resume_skills=skills
            )

            # Verify exact BnB pruned-vs-unpruned parity under B3 weights & prestige/penalty
            orig_min = ranker._PRUNE_MIN_ROWS
            try:
                ranker._PRUNE_MIN_ROWS = 10_000_000
                unpruned = await score_jobs_for_user(
                    db, "b3-user", resume, overrides, resume_skills=skills
                )
            finally:
                ranker._PRUNE_MIN_ROWS = orig_min

            assert pruned["job_url"].tolist() == unpruned["job_url"].tolist()
            assert np.allclose(
                pruned["final_score"].to_numpy(),
                unpruned["final_score"].to_numpy(),
                atol=1e-9,
            )

            # Stripe (Tier S, sem=0.52) MUST be #1 under B3 Brand-First weights
            assert pruned.iloc[0]["company"] == "Stripe"
            assert pruned.iloc[0]["company_tier"] == "tier_s"
            assert pruned.iloc[0]["explanation"]["prestige_bonus"] == pytest.approx(12.0, abs=0.1)

            # HyperNova Robotics (uncovered long-tail AI Tier-A) beats bulk Default startups
            assert "HyperNova Robotics" in set(pruned["company"].tolist())

            # Deloitte (curated Tier-D despite poisoned AI Tier-S row) must NOT enter top 50
            assert "Deloitte" not in set(pruned["company"].tolist())

            # Inspect full unpruned ranking to verify Deloitte stayed Tier-D with -15.0 penalty
            full_ranked = await score_jobs_for_user(
                db,
                "b3-user",
                resume,
                {"profile_intent": {"roles": ["Senior Backend Engineer"]}, "ranking": {"max_results": 500}},
                resume_skills=skills,
            )
            deloitte_row = full_ranked[full_ranked["company"] == "Deloitte"].iloc[0]
            assert deloitte_row["company_tier"] == "tier_d"
            assert deloitte_row["explanation"]["company_reputation_source"] == "curated_baseline"
            assert deloitte_row["explanation"]["tier_d_penalty"] == pytest.approx(15.0)
            assert deloitte_row["final_score"] < pruned.iloc[0]["final_score"] - 40.0
    finally:
        await engine.dispose()
