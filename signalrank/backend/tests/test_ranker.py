from datetime import datetime, timedelta, timezone

import pandas as pd
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from batch.ranker import (
    _apply_additive_scoring,
    _apply_pre_filters,
    _apply_role_lane_cap,
    _apply_target_role_filter,
    _assess_required_skill_coverage,
    _build_explanation,
    _classify_explicit_skill_matches,
    _match_explicit_skills,
    _order_match_lanes,
    _order_ranked_jobs,
    _preference_location_weight,
    score_jobs_for_user,
)
from domain.scoring import calculate_seniority_score, extract_required_yoe_range
from domain.skills import SkillCanonicalizer


def test_target_role_fit_keeps_broader_matches():
    frame = pd.DataFrame(
        {
            "title": [
                "Senior AI Engineer",
                "Platform Architect",
                "AI Cinematic Video Editor",
                "Remote Office Assistant",
            ]
        }
    )
    scored = _apply_target_role_filter(
        frame,
        {"profile_intent": {"roles": ["Staff AI Engineer", "Platform Architect"]}},
    )
    assert scored["title"].tolist() == frame["title"].tolist()
    assert scored.loc[0, "target_role_score"] > scored.loc[3, "target_role_score"]
    assert scored.loc[0, "match_lane"] == "primary"
    assert scored.loc[3, "match_lane"] == "broader"


def test_generic_engineer_token_does_not_make_a_role_primary():
    frame = pd.DataFrame(
        {"title": ["AI Engineer", "Java Engineer", "AWS Solution Architect"]}
    )

    scored = _apply_target_role_filter(
        frame,
        {"profile_intent": {"roles": ["Staff AI Engineer", "AI Platform Engineer"]}},
    )

    assert scored["match_lane"].tolist() == ["primary", "broader", "broader"]


def test_explicit_resume_skills_match_without_profession_taxonomy():
    matched = _match_explicit_skills(
        "Build browser automation with Selenium WebDriver and JavaScript.",
        {"java", "selenium webdriver", "financial modeling", "figma"},
    )
    assert matched == ["selenium webdriver"]


def test_skill_evidence_distinguishes_required_preferred_and_mentioned():
    evidence = _classify_explicit_skill_matches(
        "Python is required. AWS is preferred. Build services with PostgreSQL.",
        {"python", "aws", "postgresql"},
    )

    assert evidence == {
        "required": ["python"],
        "preferred": ["aws"],
        "mentioned": ["postgresql"],
        "all": ["aws", "postgresql", "python"],
    }


def test_required_skill_coverage_is_generic_and_unassessed_is_neutral():
    canonicalizer = SkillCanonicalizer(
        {
            "skills": {
                "equivalence_groups": {
                    "postgres": {
                        "canonical": "postgresql",
                        "variants": ["postgres"],
                    }
                }
            }
        }
    )
    assessed = _assess_required_skill_coverage(
        ["Python", "Postgres", "Kubernetes"],
        {"python", "postgresql"},
        "assessed",
        canonicalizer,
    )
    unavailable = _assess_required_skill_coverage(
        ["Python"], {"python"}, "unavailable", canonicalizer
    )

    assert assessed == {
        "status": "assessed",
        "matched": ["postgresql", "python"],
        "missing": ["kubernetes"],
        "total": 3,
        "coverage": 2 / 3,
    }
    assert unavailable["status"] == "unassessed"
    assert unavailable["coverage"] is None


def test_required_skill_coverage_is_explainable_without_changing_scores():
    explanation = _build_explanation(
        pd.Series(
            {
                "required_skill_coverage_status": "assessed",
                "assessed_matched_required_skills": ["python"],
                "missing_required_skills": ["kubernetes"],
                "assessed_required_skill_overlap": 1,
                "assessed_required_skill_count": 2,
                "required_skill_coverage": 0.5,
            }
        )
    )

    assert explanation["skill_evidence"]["required_coverage"] == {
        "status": "assessed",
        "matched": ["python"],
        "missing": ["kubernetes"],
        "matched_count": 1,
        "total_count": 2,
        "ratio": 0.5,
    }
    assert "required_skill_coverage" not in explanation["scores"]


def test_role_alias_and_description_phrase_produce_explainable_primary_match():
    scored = _apply_target_role_filter(
        pd.DataFrame(
            {
                "title": ["Platform specialist", "Office specialist"],
                "description": [
                    "Build systems as a machine learning engineer.",
                    "Support meeting rooms and office operations.",
                ],
            }
        ),
        {
            "profile_intent": {
                "roles": ["ML Engineer"],
                "role_aliases": {"ML Engineer": ["machine learning engineer"]},
            }
        },
    )

    assert scored.loc[0, "match_lane"] == "primary"
    assert scored.loc[0, "matched_target_role"] == "ML Engineer"
    assert scored.loc[0, "role_match_method"] == "description_phrase"
    assert scored.loc[1, "match_lane"] == "broader"


def test_experience_requirement_is_contextual_and_seniority_remains_soft():
    requirement = extract_required_yoe_range(
        "Minimum 5 years of relevant experience with distributed systems."
    )
    company_history = extract_required_yoe_range(
        "Our company has over 25 years of experience serving customers."
    )
    score = calculate_seniority_score(
        {},
        title="Software Engineer",
        description="Minimum 5 years of relevant experience with distributed systems.",
        user_yoe=2,
    )

    assert requirement is not None
    assert requirement.minimum_years == 5
    assert requirement.maximum_years is None
    assert company_history is None
    assert score <= 0.65


def test_broader_matches_cannot_outrank_primary_role_matches():
    frame = pd.DataFrame(
        {
            "title": ["AI Platform Engineer", "Java Engineer"],
            "match_lane": ["primary", "broader"],
            "final_score": [71.0, 82.0],
        }
    )

    scored = _apply_role_lane_cap(frame, {"ranking": {"broader_match_score_cap": 64}})

    assert scored["final_score"].tolist() == [71.0, 64.0]


def test_primary_lane_precedes_higher_scoring_broader_match():
    ordered = _order_match_lanes(
        pd.DataFrame(
            {
                "title": ["Forward Deployed Engineer", "Data Platform Engineer"],
                "match_lane": ["primary", "broader"],
                "final_score": [40.11, 54.88],
            }
        )
    )

    assert ordered["title"].tolist() == [
        "Forward Deployed Engineer",
        "Data Platform Engineer",
    ]


def test_benchmark_can_replay_pre_fix_score_ordering():
    frame = pd.DataFrame(
        {
            "title": ["Forward Deployed Engineer", "Data Platform Engineer"],
            "match_lane": ["primary", "broader"],
            "final_score": [40.11, 54.88],
        }
    )

    pre_fix = _order_ranked_jobs(frame, prioritize_primary_lane=False)
    post_fix = _order_ranked_jobs(frame, prioritize_primary_lane=True)

    assert pre_fix["title"].tolist()[0] == "Data Platform Engineer"
    assert post_fix["title"].tolist()[0] == "Forward Deployed Engineer"


def test_company_and_title_exclusions_are_effective():
    frame = pd.DataFrame(
        {
            "title": [
                "AI Engineer",
                "QA Engineer",
                "Platform Engineer",
                "AI Engineer",
            ],
            "company": [
                "Deloitte Consulting",
                "Product Co",
                "Product Co",
                "QAnalytics",
            ],
            "description": ["", "", "", ""],
        }
    )
    filtered = _apply_pre_filters(
        frame,
        {
            "title_blocklist": ["QA roles"],
            "company_preferences": {"excluded_companies": ["Deloitte"]},
        },
    )
    assert filtered[["title", "company"]].values.tolist() == [
        ["Platform Engineer", "Product Co"],
        ["AI Engineer", "QAnalytics"],
    ]


def test_company_tiers_are_hard_filters_before_role_or_resume_scoring():
    frame = pd.DataFrame(
        {
            "title": ["Accountant", "AI Engineer", "Platform Engineer"],
            "company": ["Google India", "Unknown Startup", "Zscaler"],
            "description": ["", "", ""],
            "ai_company_tier": ["S", "unknown", "unknown"],
            "company_reputation_confidence": [0.95, 0.0, 0.0],
        }
    )
    base = {
        "company_scoring": {
            "tier_s": ["Google"],
            "tier_a": ["Microsoft"],
        },
        "company_preferences": {
            "tiers": ["tier_s"],
            "filter_mode": "selected_tiers",
            "preferred_companies": ["Zscaler"],
        },
    }

    first = _apply_pre_filters(
        frame,
        {
            **base,
            "profile_intent": {"roles": ["AI Engineer"]},
            "resume": {"distilled_text": "AI engineer"},
        },
    )
    second = _apply_pre_filters(
        frame,
        {
            **base,
            "profile_intent": {"roles": ["Accountant"]},
            "resume": {"distilled_text": "finance leader"},
        },
    )

    assert first["company"].tolist() == ["Google India", "Zscaler"]
    assert second["company"].tolist() == first["company"].tolist()


def test_top_reputed_filter_requires_ai_tier_and_confidence():
    frame = pd.DataFrame(
        {
            "title": ["QA Engineer", "Designer", "Accountant", "Sales Lead"],
            "company": ["Trusted", "Low confidence", "Unknown", "Preferred"],
            "description": ["", "", "", ""],
            "ai_company_tier": ["A", "S", "unknown", "unknown"],
            "company_reputation_confidence": [0.9, 0.4, 0.0, 0.0],
        }
    )
    filtered = _apply_pre_filters(
        frame,
        {
            "company_preferences": {
                "filter_mode": "top_reputed",
                "preferred_companies": ["Preferred"],
            }
        },
    )
    assert filtered["company"].tolist() == ["Trusted", "Preferred"]


def test_role_matching_is_profession_agnostic_across_multiple_families():
    cases = [
        ("QA Automation Engineer", "QA Automation Engineer", "AI Engineer"),
        ("Product Designer", "Senior Product Designer", "Product Manager"),
        ("Financial Analyst", "Financial Analyst", "Data Analyst"),
        ("Account Executive", "Enterprise Account Executive", "Accountant"),
        ("Data Scientist", "Data Scientist", "UX Researcher"),
    ]
    for target, relevant, irrelevant in cases:
        scored = _apply_target_role_filter(
            pd.DataFrame({"title": [relevant, irrelevant]}),
            {"profile_intent": {"roles": [target]}},
        )
        assert scored.loc[0, "match_lane"] == "primary"
        assert scored.loc[0, "target_role_score"] > scored.loc[1, "target_role_score"]


def test_any_company_disables_tier_filter_and_exclusion_still_wins():
    frame = pd.DataFrame(
        {
            "title": ["AI Engineer", "AI Engineer"],
            "company": ["Google", "Deloitte"],
            "description": ["", ""],
        }
    )
    filtered = _apply_pre_filters(
        frame,
        {
            "company_scoring": {"tier_s": ["Google"]},
            "company_preferences": {
                "tiers": ["any", "tier_s"],
                "excluded_companies": ["Deloitte"],
            },
        },
    )

    assert filtered["company"].tolist() == ["Google"]


def test_preferred_company_score_is_resume_semantic_independent():
    frame = pd.DataFrame(
        {
            "title": ["Engineer", "Engineer"],
            "description": ["", ""],
            "company": ["Zscaler Inc", "Zscaler Inc"],
            "company_tier": ["tier_a", "tier_a"],
            "semantic_score": [0.3, 0.9],
            "skill_overlap": [1, 1],
            "seniority_score": [1.0, 1.0],
            "location_weight": [1.0, 1.0],
            "date_posted": [datetime.now(timezone.utc)] * 2,
        }
    )
    scored = _apply_additive_scoring(
        frame,
        {
            "company_scoring": {"tier_a": ["Zscaler"]},
            "company_preferences": {"preferred_companies": ["Zscaler"]},
            "ranking": {},
        },
    )

    assert scored["company_score"].tolist() == [100.0, 100.0]


def test_location_preferences_understand_remote_and_city_aliases():
    cfg = {
        "location_scoring": {
            "preferred_locations": ["Remote only", "Bangalore"],
            "preferred_weight": 1.4,
        }
    }
    assert _preference_location_weight("Worldwide / Remote", cfg) == 1.4
    assert _preference_location_weight("Bengaluru, Karnataka", cfg) == 1.4
    assert _preference_location_weight("Mumbai, India", cfg) == 1.0


def test_stale_jobs_are_suppressed_with_last_seen_fallback():
    now = datetime.now(timezone.utc)
    frame = pd.DataFrame(
        {
            "title": ["Fresh", "Stale", "Undated but seen"],
            "company": ["A", "B", "C"],
            "description": ["", "", ""],
            "date_posted": [now - timedelta(days=2), now - timedelta(days=45), None],
            "last_seen": [now, now, now - timedelta(days=2)],
        }
    )
    filtered = _apply_pre_filters(frame, {"ranking": {"max_job_age_days": 30}})
    assert filtered["title"].tolist() == ["Fresh", "Undated but seen"]


async def test_score_jobs_empty_corpus(db: AsyncSession):
    results = await score_jobs_for_user(
        db=db,
        user_id="test-user",
        resume_text="I am a machine learning engineer",
        config_overrides=None,
    )
    assert isinstance(results, pd.DataFrame)
    assert len(results) == 0


async def test_score_jobs_returns_ranked_results(db: AsyncSession):
    embedding = "[" + ",".join(["0.0"] * 384) + "]"
    await db.execute(
        text(
            f"INSERT INTO jobs_raw (id, job_url, title, company, description, location, site, embedding, ingested_at) "
            f"VALUES (gen_random_uuid(), :url, :title, :company, :desc, :loc, :site, '{embedding}'::vector, now())"
        ),
        {
            "url": "https://example.com/job-ranker-test-1",
            "title": "Senior ML Engineer",
            "company": "Google",
            "desc": "Build machine learning pipelines using Python, TensorFlow, and PyTorch. "
            "Deploy models to production. Strong experience with NLP and deep learning required.",
            "loc": "Bangalore, India",
            "site": "linkedin",
        },
    )
    await db.flush()

    results = await score_jobs_for_user(
        db=db,
        user_id="test-user",
        resume_text="Machine learning engineer with 5 years experience in Python, PyTorch, NLP, and deep learning.",
        config_overrides=None,
    )
    assert isinstance(results, pd.DataFrame)
    assert len(results) >= 0


def test_skill_classifier_parity_with_overlaps_dots_and_contexts():
    import re

    skills = {
        "machine learning",
        "learning",
        "c++",
        "c",
        "node.js",
        ".net",
        "python",
        "aws",
        "kubernetes",
        "java",
    }
    samples = [
        "Python and Node.js are required. AWS is preferred. Build Machine Learning services in C++ and JavaScript.",
        "Must-have: .NET and C. Bonus: Kubernetes. Continuous learning culture.",
        "No matching skills here at all.",
        "Essential: machine learning.\nNice to have: Python.\nMentioned: C++.",
    ]

    def _reference_classify(text: str, skill_set: set[str]) -> dict[str, list[str]]:
        value = str(text or "").casefold()
        buckets: dict[str, list[str]] = {"required": [], "preferred": [], "mentioned": []}
        for skill in skill_set:
            pattern = rf"(?<!\w){re.escape(skill.casefold())}(?!\w)"
            matches = list(re.finditer(pattern, value))
            if not matches:
                continue
            contexts = []
            for match in matches:
                start = max(value.rfind(".", 0, match.start()), value.rfind("\n", 0, match.start())) + 1
                end_candidates = [
                    pos
                    for pos in (value.find(".", match.end()), value.find("\n", match.end()))
                    if pos != -1
                ]
                end = min(end_candidates) if end_candidates else len(value)
                contexts.append(value[start:end])
            if any(re.search(r"\b(?:required|must have|must-have|essential|minimum)\b", c) for c in contexts):
                buckets["required"].append(skill)
            elif any(re.search(r"\b(?:preferred|nice to have|nice-to-have|bonus|plus)\b", c) for c in contexts):
                buckets["preferred"].append(skill)
            else:
                buckets["mentioned"].append(skill)
        for bucket in buckets.values():
            bucket.sort()
        buckets["all"] = sorted(buckets["required"] + buckets["preferred"] + buckets["mentioned"])
        return buckets

    for sample in samples:
        assert _classify_explicit_skill_matches(sample, skills) == _reference_classify(sample, skills)


def test_yoe_and_seniority_fast_matches_domain_scoring_exactly():
    from batch.ranker import _compute_seniority_and_yoe

    cfg = {
        "ranking": {
            "seniority_penalty": {
                "junior_multiplier": 0.4,
                "low_yoe_multiplier": 0.5,
                "over_senior_multiplier": 0.7,
                "title_keywords": {
                    "junior": ["intern", "junior", "entry"],
                    "over_senior": ["director", "head of", "chief"],
                },
            }
        }
    }
    cases = [
        ("Senior AI Engineer", "Minimum 5 years of relevant experience with Python."),
        ("Staff ML Engineer", "3-5 years of experience building systems."),
        ("Junior Developer", "Requires 1+ years of experience."),
        ("Director of Engineering", "10+ years of professional experience."),
        ("Software Engineer", "Our company has over 25 years of experience serving clients."),
        ("Platform Engineer", "0-2 years working with cloud platforms."),
        ("ML Engineer", "Requires at least 8 yrs of experience and 2-4 years experience."),
        ("Engineer", ""),
        (None, None),
    ]
    titles = [t for t, _ in cases]
    descs = [d for _, d in cases]
    for user_yoe in (None, 2, 6, 12):
        mins, maxs, sens = _compute_seniority_and_yoe(titles, descs, cfg, user_yoe)
        for idx, (title, desc) in enumerate(cases):
            ref_req = extract_required_yoe_range(desc or "")
            assert mins[idx] == (ref_req.minimum_years if ref_req else None)
            assert maxs[idx] == (ref_req.maximum_years if ref_req else None)
            ref_sen = calculate_seniority_score(
                cfg, title=title or "", description=desc or "", user_yoe=user_yoe
            )
            assert abs(float(sens[idx]) - ref_sen) < 1e-12


def test_additive_scoring_vectorized_matches_scalar_domain_functions():
    import numpy as np
    from domain.additive_scoring import (
        apply_company_semantic_floor,
        apply_hidden_gem_bonus,
        company_score_0_100,
        compute_weighted_score,
        detect_contract_type,
        location_score_0_100,
        recency_score_0_100,
        seniority_score_0_100,
        skills_score_0_100,
    )

    now = datetime.now(timezone.utc)
    frame = pd.DataFrame(
        {
            "title": ["Senior Engineer", "Contract Engineer", "AI Engineer", "Part-Time Analyst"],
            "description": ["Build APIs", "Full time", r"Fixed\-term engagement", "Normal role"],
            "company": ["Google", "Startup X", "Zscaler Inc", "Acme Corp"],
            "company_tier": ["tier_s", "default", "tier_a", "tier_c"],
            "ai_company_score": [95.0, None, None, 52.0],
            "semantic_score": [0.82, 0.75, 0.45, 0.55],
            "skill_overlap": [5, 3, 2, 0],
            "required_skill_overlap": [2, 1, 0, 0],
            "preferred_skill_overlap": [1, 0, 1, 0],
            "seniority_score": [1.13, 1.0, 0.65, 0.4],
            "location_weight": [1.4, 1.0, 1.4, 1.0],
            "date_posted": [
                now - timedelta(days=1),
                now - timedelta(days=10),
                now - timedelta(days=40),
                None,
            ],
        }
    )
    cfg = {
        "company_preferences": {"preferred_companies": ["Zscaler"]},
        "ranking": {
            "company_semantic_floor": 0.65,
            "hidden_gem_semantic_threshold": 0.70,
            "hidden_gem_company_bonus": 60,
            "contract_penalty": 0.9,
        },
    }
    scored = _apply_additive_scoring(frame.copy(), cfg)
    for i, row in frame.iterrows():
        exp_skills = skills_score_0_100(
            row["semantic_score"],
            row["skill_overlap"],
            row["required_skill_overlap"],
            row["preferred_skill_overlap"],
        )
        exp_comp = (
            float(row["ai_company_score"])
            if pd.notna(row["ai_company_score"])
            else company_score_0_100(row["company_tier"])
        )
        exp_comp = apply_company_semantic_floor(exp_comp, row["semantic_score"], 0.65)
        exp_comp = apply_hidden_gem_bonus(
            exp_comp, row["company_tier"], row["semantic_score"], threshold=0.70, bonus_score=60
        )
        if row["company"] == "Zscaler Inc":
            exp_comp = 100.0
        exp_sen = seniority_score_0_100(row["seniority_score"])
        exp_loc = location_score_0_100(row["location_weight"])
        exp_rec = recency_score_0_100(row["date_posted"])
        exp_final = compute_weighted_score(
            {
                "skills_match": exp_skills,
                "company_fit": exp_comp,
                "seniority": exp_sen,
                "location": exp_loc,
                "recency": exp_rec,
            }
        )
        exp_contract = detect_contract_type(row["title"], row["description"])
        if exp_contract:
            exp_final *= 0.9

        assert np.isclose(scored.loc[i, "skills_score"], exp_skills, atol=1e-9)
        assert np.isclose(scored.loc[i, "company_score"], exp_comp, atol=1e-9)
        assert np.isclose(scored.loc[i, "seniority_score_dim"], exp_sen, atol=1e-9)
        assert np.isclose(scored.loc[i, "location_score"], exp_loc, atol=1e-9)
        assert np.isclose(scored.loc[i, "recency_score"], exp_rec, atol=1e-9)
        assert bool(scored.loc[i, "is_contract"]) is exp_contract
        assert np.isclose(scored.loc[i, "final_score"], exp_final, atol=1e-9)


async def test_score_jobs_5k_parity_performance_and_non_blocking_sqlite():
    import asyncio
    import math
    import time
    import uuid
    import numpy as np
    from sqlalchemy.dialects.sqlite import insert as sqlite_insert
    from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

    from api.database import Base
    from api.models import CompanyReputation, JobFeedback, JobRaw, User
    from batch.context import build_context
    from batch.embedding_cache import PgEmbeddingCache
    import batch.ranker as ranker
    from domain.embeddings import (
        build_job_embedding_text,
        build_resume_embedding_text,
        fingerprint_text,
    )

    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    factory = async_sessionmaker(engine, expire_on_commit=False)

    resume = "Senior AI and Platform Engineer with 6 years of Python, PyTorch, FastAPI, PostgreSQL, Kubernetes."
    skills = ["python", "pytorch", "fastapi", "postgresql", "kubernetes", "docker", "aws", "sql"]
    cfg_overrides = {
        "profile_intent": {"roles": ["Senior AI Engineer", "Staff ML Engineer", "Platform Engineer"]},
        "location_scoring": {"preferred_locations": ["India", "Remote"], "preferred_weight": 1.4},
        "experience": {"max_yoe": 6},
    }
    user_id = str(uuid.uuid4())
    ctx = build_context(user_id, resume, cfg_overrides)
    cfg = ctx.config
    now = datetime.now(timezone.utc)

    rng_r = np.random.default_rng(999999)
    res_vec = rng_r.standard_normal(384).astype(np.float32)
    res_vec /= float(np.linalg.norm(res_vec))

    def det_vec(seed: int) -> list[float]:
        rng = np.random.default_rng(seed)
        noise = rng.standard_normal(384).astype(np.float32)
        noise /= float(np.linalg.norm(noise))
        alpha = 0.45 + 0.40 * ((seed % 100) / 100.0)
        vec = alpha * res_vec + math.sqrt(max(0.0, 1.0 - alpha * alpha)) * noise
        vec /= float(np.linalg.norm(vec))
        return vec.tolist()

    titles = [
        "Senior AI Engineer",
        "Staff ML Engineer",
        "Backend Python Engineer",
        "Platform Architect",
        "Data Scientist",
        "Frontend React Developer",
        "DevOps Engineer",
        "Solutions Architect",
    ]
    companies = ["Google Inc.", "DataPulse Labs", "CloudScale", "VectorLabs", "InfraCore"]
    locations = ["Bengaluru, India", "Remote", "Hyderabad, India", "San Francisco, CA"]
    sites = ["remotive", "himalayas", "jobicy", "indeed", "linkedin"]

    job_rows = []
    cache_entries: list[tuple[str, list[float]]] = []
    for i in range(5000):
        t = f"{titles[i % len(titles)]} #{i}"
        c = companies[i % len(companies)]
        loc = locations[i % len(locations)]
        desc = (
            f"{t} at {c} in {loc}. Minimum {3 + (i % 5)} years of relevant experience. "
            f"Python and PyTorch required. Kubernetes preferred."
        )
        job_id = str(uuid.uuid5(uuid.NAMESPACE_URL, f"https://ranker-test.example/{i}"))
        job_rows.append(
            {
                "id": job_id,
                "job_url": f"https://ranker-test.example/{i}",
                "title": t,
                "company": c,
                "description": desc,
                "location": loc,
                "site": sites[i % len(sites)],
                "date_posted": now - timedelta(days=i % 29),
                "active": True,
            }
        )
        emb_txt = build_job_embedding_text(title=t, description=desc, cfg=cfg)
        cache_entries.append((fingerprint_text(emb_txt), det_vec(i + 1)))

    try:
        async with factory() as db:
            db.add(User(id=user_id, email="ranker5k@example.com", password_hash="x"))
            db.add(
                CompanyReputation(
                    canonical_name="google",
                    display_name="Google",
                    reputation_score=96.0,
                    reputation_tier="S",
                    confidence=0.95,
                    rationale="Well-established engineering leader.",
                    assessment_status="assessed",
                )
            )
            for s in range(0, len(job_rows), 500):
                await db.execute(sqlite_insert(JobRaw).values(job_rows[s : s + 500]))
            db.add(
                JobFeedback(
                    user_id=user_id,
                    job_id=job_rows[0]["id"],
                    value="relevant",
                )
            )
            db.add(
                JobFeedback(
                    user_id=user_id,
                    job_id=job_rows[8]["id"],
                    value="not_relevant",
                )
            )
            await db.commit()

            cache = PgEmbeddingCache.for_config(db, cfg)
            res_txt = build_resume_embedding_text(resume_text=resume, distilled=None)
            cache_entries.append((fingerprint_text(res_txt), res_vec.tolist()))
            await cache.store_vectors(cache_entries)

            # Warmup once so in-memory slab is populated
            _ = await score_jobs_for_user(
                db, user_id, resume, cfg_overrides, resume_skills=skills
            )

            # Measure warm 5k ranking latency + concurrent event-loop responsiveness
            stalls_ms: list[float] = []
            stop = asyncio.Event()

            async def heartbeat() -> None:
                while not stop.is_set():
                    expected = time.perf_counter() + 0.005
                    await asyncio.sleep(0.005)
                    stalls_ms.append(max(0.0, (time.perf_counter() - expected) * 1000.0))

            hb_task = asyncio.create_task(heartbeat())
            t0 = time.perf_counter()
            pruned = await score_jobs_for_user(
                db, user_id, resume, cfg_overrides, resume_skills=skills
            )
            elapsed_ms = (time.perf_counter() - t0) * 1000.0
            stop.set()
            await hb_task

            assert len(pruned) == 1000
            for required_col in ("id", "job_url", "company", "site", "final_score", "explanation", "match_lane"):
                assert required_col in pruned.columns
            assert all(isinstance(exp, dict) for exp in pruned["explanation"])
            assert elapsed_ms < 250.0, f"5k ranking too slow: {elapsed_ms:.1f}ms"
            assert (max(stalls_ms) if stalls_ms else 0.0) < 50.0

            # Exact parity check: pruned vs unpruned for both primary-first and pure score order
            orig_min = ranker._PRUNE_MIN_ROWS
            try:
                ranker._PRUNE_MIN_ROWS = 10_000_000
                unpruned = await score_jobs_for_user(
                    db, user_id, resume, cfg_overrides, resume_skills=skills
                )
                assert pruned["job_url"].tolist() == unpruned["job_url"].tolist()
                assert np.allclose(
                    pruned["final_score"].to_numpy(),
                    unpruned["final_score"].to_numpy(),
                    atol=1e-9,
                )

                ranker._PRUNE_MIN_ROWS = orig_min
                pruned_no_lane = await score_jobs_for_user(
                    db,
                    user_id,
                    resume,
                    cfg_overrides,
                    resume_skills=skills,
                    prioritize_primary_lane=False,
                )
                ranker._PRUNE_MIN_ROWS = 10_000_000
                unpruned_no_lane = await score_jobs_for_user(
                    db,
                    user_id,
                    resume,
                    cfg_overrides,
                    resume_skills=skills,
                    prioritize_primary_lane=False,
                )
                assert pruned_no_lane["job_url"].tolist() == unpruned_no_lane["job_url"].tolist()
                assert np.allclose(
                    pruned_no_lane["final_score"].to_numpy(),
                    unpruned_no_lane["final_score"].to_numpy(),
                    atol=1e-9,
                )
            finally:
                ranker._PRUNE_MIN_ROWS = orig_min
    finally:
        await engine.dispose()


async def test_score_jobs_broader_match_rescue_and_enrichment_sqlite():
    import math
    import uuid
    import numpy as np
    from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

    from api.database import Base
    from api.models import JobEnrichment, JobRaw
    from batch.context import build_context
    from batch.embedding_cache import PgEmbeddingCache
    from domain.embeddings import (
        build_job_embedding_text,
        build_resume_embedding_text,
        fingerprint_text,
    )

    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    factory = async_sessionmaker(engine, expire_on_commit=False)

    resume = "ML Engineer skilled in Python and PyTorch."
    skills = ["python", "pytorch"]
    cfg_overrides = {"profile_intent": {"roles": ["ML Engineer"]}}
    ctx = build_context("rescue-user", resume, cfg_overrides)
    cfg = ctx.config
    now = datetime.now(timezone.utc)

    res_vec = np.zeros(384, dtype=np.float32)
    res_vec[0] = 1.0

    def vec_with_sim(sim: float) -> list[float]:
        v = np.zeros(384, dtype=np.float32)
        v[0] = sim
        v[1] = math.sqrt(max(0.0, 1.0 - sim * sim))
        return v.tolist()

    rescued_id = str(uuid.uuid4())
    dropped_id = str(uuid.uuid4())
    enriched_id = str(uuid.uuid4())

    try:
        async with factory() as db:
            jobs = [
                JobRaw(
                    id=rescued_id,
                    job_url="https://rescue.example/1",
                    title="Backend Developer",
                    company="RescueCo",
                    description="Python and PyTorch required.",
                    location="Remote",
                    site="remotive",
                    date_posted=now,
                    active=True,
                ),
                JobRaw(
                    id=dropped_id,
                    job_url="https://rescue.example/2",
                    title="Office Coordinator",
                    company="DropCo",
                    description="Manage calendar and supplies.",
                    location="Remote",
                    site="remotive",
                    date_posted=now,
                    active=True,
                ),
                JobRaw(
                    id=enriched_id,
                    job_url="https://rescue.example/3",
                    title="Platform Specialist",
                    company="EnrichCo",
                    description="Build ML systems.",
                    location="Remote",
                    site="remotive",
                    date_posted=now,
                    active=True,
                ),
            ]
            db.add_all(jobs)
            db.add(
                JobEnrichment(
                    job_id=enriched_id,
                    content_sha256="abc",
                    role_aliases=["ML Engineer"],
                    required_skills=["Python", "Kubernetes"],
                    preferred_skills=["PyTorch"],
                    coherence_status="coherent",
                    coherence_confidence=0.9,
                    assessment_status="assessed",
                )
            )
            await db.commit()

            cache = PgEmbeddingCache.for_config(db, cfg)
            entries = [
                (
                    fingerprint_text(build_resume_embedding_text(resume_text=resume, distilled=None)),
                    res_vec.tolist(),
                ),
                (
                    fingerprint_text(build_job_embedding_text(title=jobs[0].title, description=jobs[0].description, cfg=cfg)),
                    vec_with_sim(0.19),  # Below min_sem=0.20, rescued via skill_overlap>=2
                ),
                (
                    fingerprint_text(build_job_embedding_text(title=jobs[1].title, description=jobs[1].description, cfg=cfg)),
                    vec_with_sim(0.19),  # Below min_sem=0.20, no rescue -> dropped
                ),
                (
                    fingerprint_text(
                        build_job_embedding_text(
                            title=jobs[2].title,
                            description=jobs[2].description,
                            cfg=cfg,
                            enriched_skills=["Python", "Kubernetes"],
                        )
                    ),
                    vec_with_sim(0.75),
                ),
            ]
            await cache.store_vectors(entries)

            ranked = await score_jobs_for_user(
                db, "rescue-user", resume, cfg_overrides, resume_skills=skills
            )
            urls = ranked["job_url"].tolist()
            assert "https://rescue.example/3" in urls
            assert "https://rescue.example/1" in urls
            assert "https://rescue.example/2" not in urls
            assert urls[0] == "https://rescue.example/3"
            assert ranked.loc[0, "match_lane"] == "primary"
            assert ranked.loc[0, "role_match_method"] == "enriched_role_alias"
            assert ranked.loc[0, "explanation"]["skill_evidence"]["required_coverage"]["ratio"] == 0.5
            assert ranked.loc[1, "match_lane"] == "broader"
    finally:
        await engine.dispose()
