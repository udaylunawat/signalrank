import asyncio
import logging
import math
import re
import uuid
from datetime import datetime, timedelta, timezone
from functools import lru_cache
from typing import Any

import numpy as np
import pandas as pd
from api.models import CompanyReputation as CompanyReputationModel
from api.models import JobEnrichment, JobFeedback, JobRaw
from domain.additive_scoring import CONTRACT_SIGNALS
from domain.company import (
    CURATED_TIER_SCORES,
    DEFAULT_COMPANY_SCORE,
    CompanyScorer,
    normalize_company_tier,
    resolve_effective_company_reputation,
)
from domain.embeddings import (
    build_job_embedding_text,
    build_resume_embedding_text,
    fingerprint_text,
)
from domain.scoring import location_weight
from domain.skills import SkillCanonicalizer
from llm.company_reputation import canonicalize_company_name
from sqlalchemy import and_, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from batch.context import build_context
from batch.embedding_cache import PgEmbeddingCache

logger = logging.getLogger(__name__)

TOP_N = 1000
LOW_MEMORY_DESCRIPTION_MAX_CHARS = 3_000
LOW_MEMORY_MAX_RESULTS = 400
_PRUNE_MIN_ROWS = 400
DIRECT_ATS_SITES = frozenset(
    {"greenhouse", "ashby", "lever", "smartrecruiters", "amazon"}
)
_ROLE_GENERIC_WORDS = frozenset(
    {
        "associate",
        "developer",
        "engineer",
        "junior",
        "lead",
        "manager",
        "principal",
        "senior",
        "specialist",
        "staff",
    }
)

_PREF_SPLIT_RE = re.compile(r"[,;\n]+")
_PREF_SUFFIX_RE = re.compile(
    r"\s+(?:roles?|jobs?|companies|firms)$", re.IGNORECASE
)
_TOKEN_RE = re.compile(r"[a-z0-9+#.]+")
_REQUIRED_CTX_RE = re.compile(
    r"\b(?:required|must have|must-have|essential|minimum)\b"
)
_PREFERRED_CTX_RE = re.compile(
    r"\b(?:preferred|nice to have|nice-to-have|bonus|plus)\b"
)
_CTX_KEYWORDS: tuple[tuple[str, int, bool], ...] = (
    ("required", 8, True),
    ("must have", 9, True),
    ("must-have", 9, True),
    ("essential", 9, True),
    ("minimum", 7, True),
    ("preferred", 9, False),
    ("nice to have", 12, False),
    ("nice-to-have", 12, False),
    ("bonus", 5, False),
    ("plus", 4, False),
)

_SENIORITY_SUFFIXES = re.compile(
    r"\s*[-\u2013\u2014]\s*(?:vice president|assistant vice president|"
    r"senior vice president|vp|avp|svp|associate|"
    r"senior associate|principal associate)\s*$",
    re.IGNORECASE,
)

# Pre-compiled YoE regexes (mirrors domain/scoring.py extract_required_yoe_range)
_YOE_PATTERNS = (
    re.compile(
        r"\b(?P<minimum>\d{1,2})\s*(?:-|–|to)\s*(?P<maximum>\d{1,2})"
        r"\s*(?:years?|yrs?)\s+(?:of\s+)?(?:relevant\s+|professional\s+)?experience\b"
    ),
    re.compile(
        r"\b(?:minimum(?:\s+of)?|at\s+least)\s+(?P<minimum>\d{1,2})"
        r"\s*(?:years?|yrs?)\s+(?:of\s+)?(?:relevant\s+|professional\s+)?experience\b"
    ),
    re.compile(
        r"\b(?P<minimum>\d{1,2})\s*\+\s*(?:years?|yrs?)\s+"
        r"(?:of\s+)?(?:relevant\s+|professional\s+)?experience\b"
    ),
    re.compile(
        r"\b(?P<minimum>\d{1,2})\s*(?:years?|yrs?)\s+"
        r"(?:of\s+)?(?:relevant\s+|professional\s+)?experience\b"
    ),
)
_COMPANY_HISTORY_RE = re.compile(
    r"\b(?:company|organization|business)\s+(?:has|with|over)\b"
)
_LOW_YOE_SIGNALS = ("0-2 years", "1-2 years", "2-3 years")

# Pre-compiled contract detection regex (mirrors domain/additive_scoring.py)
_CONTRACT_RE = re.compile(
    "|".join(re.escape(signal) for signal in CONTRACT_SIGNALS)
)

_COMPANY_TIER_SCORES: dict[object, float] = dict(CURATED_TIER_SCORES)

_RECENCY_XP = np.array([0.0, 7.0, 14.0, 30.0, 60.0], dtype=np.float64)
_RECENCY_FP = np.array([100.0, 80.0, 60.0, 30.0, 10.0], dtype=np.float64)

_INDIA_CITIES = (
    "bengaluru",
    "bangalore",
    "hyderabad",
    "mumbai",
    "pune",
    "delhi",
    "chennai",
)
_REMOTE_TERMS = ("remote", "worldwide", "anywhere")

_LOAD_COLUMNS = [
    "id",
    "job_url",
    "title",
    "company",
    "description",
    "location",
    "site",
    "date_posted",
    "last_seen",
    "enriched_role_aliases",
    "enriched_seniority_band",
    "enriched_required_skills",
    "enriched_preferred_skills",
    "coherence_status",
    "coherence_confidence",
    "coherence_reason",
    "enrichment_status",
]


def _split_preference_values(values: object) -> list[str]:
    raw = values if isinstance(values, list) else [values]
    result: list[str] = []
    for value in raw:
        if not isinstance(value, str):
            continue
        for item in _PREF_SPLIT_RE.split(value):
            cleaned = _PREF_SUFFIX_RE.sub("", item.strip())
            if cleaned:
                result.append(cleaned)
    return result


def _assess_required_skill_coverage(
    required_skills: object,
    resume_skills: set[str],
    enrichment_status: object,
    canonicalizer: SkillCanonicalizer,
) -> dict[str, object]:
    if str(enrichment_status or "") != "assessed" or not isinstance(
        required_skills, list
    ):
        return {
            "status": "unassessed",
            "matched": [],
            "missing": [],
            "total": None,
            "coverage": None,
        }
    required = canonicalizer.canonicalize(required_skills)
    if not required:
        return {
            "status": "assessed_no_requirements",
            "matched": [],
            "missing": [],
            "total": 0,
            "coverage": None,
        }
    matched = sorted(required & resume_skills)
    missing = sorted(required - resume_skills)
    return {
        "status": "assessed",
        "matched": matched,
        "missing": missing,
        "total": len(required),
        "coverage": len(matched) / len(required),
    }


def _preference_location_weight(location: object, cfg: dict) -> float:
    loc_cfg = cfg.get("location_scoring", {})
    preferred = loc_cfg.get("preferred_locations", [])
    if not preferred:
        return location_weight(str(location or ""), cfg)

    preferred_weight = float(loc_cfg.get("preferred_weight", 1.4))
    job_location = str(location or "").casefold()
    remote_job = any(term in job_location for term in _REMOTE_TERMS)
    for preference in preferred:
        value = str(preference).strip().casefold()
        if value in {"open to relocation", "open relocation"}:
            continue
        if value in {"remote", "remote only", "worldwide"} and remote_job:
            return preferred_weight
        if value in {"any india", "india", "anywhere in india"} and (
            "india" in job_location
            or any(city in job_location for city in _INDIA_CITIES)
        ):
            return preferred_weight
        aliases = {value}
        if value in {"bangalore", "bengaluru"}:
            aliases.update({"bangalore", "bengaluru"})
        if value in {"delhi/ncr", "delhi ncr", "ncr"}:
            aliases.update({"delhi", "ncr", "gurugram", "gurgaon", "noida"})
        if any(alias and alias in job_location for alias in aliases):
            return preferred_weight
    return 1.0


def _match_companies_mask(
    companies: pd.Series, scorer: CompanyScorer, targets: list[str]
) -> np.ndarray:
    n = len(companies)
    if not targets or n == 0:
        return np.zeros(n, dtype=bool)
    raw_list = companies.tolist()
    cache: dict[str, bool] = {}
    result = np.empty(n, dtype=bool)
    for i, comp in enumerate(raw_list):
        if not isinstance(comp, str) or not comp:
            result[i] = False
            continue
        hit = cache.get(comp)
        if hit is None:
            hit = scorer.matches(comp, targets)
            cache[comp] = hit
        result[i] = hit
    return result


def _classify_companies_cached(
    companies: pd.Series, scorer: CompanyScorer
) -> list[str]:
    raw_list = companies.tolist()
    cache: dict[str, str] = {}
    out: list[str] = ["default"] * len(raw_list)
    for i, comp in enumerate(raw_list):
        if not isinstance(comp, str) or not comp:
            continue
        tier = cache.get(comp)
        if tier is None:
            tier = scorer.classify(comp)
            cache[comp] = tier
        out[i] = tier
    return out


def _resolve_max_results(cfg: dict, top_n: int | None = None) -> int:
    if top_n is not None:
        return max(1, int(top_n))
    configured = cfg.get("ranking", {}).get("max_results", TOP_N)
    try:
        parsed = int(configured)
    except (TypeError, ValueError):
        return TOP_N
    return max(1, parsed)


def _configured_company_aliases(cfg: dict) -> dict[str, str]:
    raw_aliases = (cfg.get("company_scoring", {}) or {}).get("aliases", {}) or {}
    return {
        str(k): str(v)
        for k, v in raw_aliases.items()
        if isinstance(k, str) and isinstance(v, str)
    }


def _resolve_effective_reputations_batch(
    df: pd.DataFrame,
    scorer: CompanyScorer,
) -> tuple[list[str], np.ndarray, list[float], list[str], list[str | None]]:
    """Resolve effective company tier/score/confidence/source/rationale with per-tuple caching."""
    n = len(df)
    if n == 0:
        return [], np.empty(0, dtype=np.float64), [], [], []

    companies = df["company"].tolist()
    has_ai_tier = "ai_company_tier" in df.columns
    has_ai_score = "ai_company_score" in df.columns
    has_ai_conf = "company_reputation_confidence" in df.columns
    has_ai_rationale = "company_reputation_rationale" in df.columns
    has_ai_status = "ai_assessment_status" in df.columns
    has_manual = "ai_manual_override" in df.columns

    ai_tiers = df["ai_company_tier"].tolist() if has_ai_tier else [None] * n
    ai_scores = df["ai_company_score"].tolist() if has_ai_score else [None] * n
    ai_confs = (
        df["company_reputation_confidence"].tolist() if has_ai_conf else [None] * n
    )
    ai_rationales = (
        df["company_reputation_rationale"].tolist() if has_ai_rationale else [None] * n
    )
    ai_statuses = df["ai_assessment_status"].tolist() if has_ai_status else [None] * n
    ai_manuals = df["ai_manual_override"].tolist() if has_manual else [False] * n

    out_tiers: list[str] = ["default"] * n
    out_scores = np.empty(n, dtype=np.float64)
    out_confs: list[float] = [0.0] * n
    out_sources: list[str] = ["default"] * n
    out_rationales: list[str | None] = [None] * n

    cache: dict[tuple[Any, ...], dict[str, Any]] = {}
    for i in range(n):
        comp_raw = companies[i]
        comp_str = comp_raw if isinstance(comp_raw, str) else ""
        tier_val = ai_tiers[i]
        score_val = ai_scores[i]
        conf_val = ai_confs[i]
        rat_val = ai_rationales[i]
        stat_val = ai_statuses[i]
        man_val = bool(ai_manuals[i]) if ai_manuals[i] is not None else False

        if isinstance(score_val, float) and math.isnan(score_val):
            score_val = None
        if isinstance(conf_val, float) and math.isnan(conf_val):
            conf_val = None
        if isinstance(rat_val, float) and math.isnan(rat_val):
            rat_val = None
        if isinstance(stat_val, float) and math.isnan(stat_val):
            stat_val = None
        if isinstance(tier_val, float) and math.isnan(tier_val):
            tier_val = None

        key = (comp_str, tier_val, score_val, conf_val, rat_val, stat_val, man_val)
        resolved = cache.get(key)
        if resolved is None:
            ai_rep = (
                {
                    "reputation_tier": tier_val,
                    "reputation_score": score_val,
                    "confidence": conf_val,
                    "rationale": rat_val,
                    "assessment_status": stat_val,
                    "manual_override": man_val,
                }
                if (
                    tier_val is not None
                    or score_val is not None
                    or stat_val is not None
                    or man_val
                )
                else None
            )
            resolved = resolve_effective_company_reputation(comp_str, ai_rep, scorer)
            cache[key] = resolved

        out_tiers[i] = resolved["company_tier"]
        out_scores[i] = float(resolved["company_score"])
        out_confs[i] = float(resolved["confidence"])
        out_sources[i] = str(resolved["source"])
        out_rationales[i] = resolved["rationale"]

    return out_tiers, out_scores, out_confs, out_sources, out_rationales


def _build_initial_frame_and_canonicals(
    rows: list[Any],
    aliases: dict[str, str] | None = None,
) -> tuple[pd.DataFrame, list[object], dict[str, str], list[str]]:
    frame = pd.DataFrame(rows, columns=_LOAD_COLUMNS)
    raw_companies = frame["company"].tolist()
    unique_raw = {c for c in raw_companies if isinstance(c, str) and c}
    raw_to_canonical = {c: canonicalize_company_name(c, aliases) for c in unique_raw}
    unique_canonicals = sorted({canon for canon in raw_to_canonical.values() if canon})
    return frame, raw_companies, raw_to_canonical, unique_canonicals


def _attach_reputation_columns(
    frame: pd.DataFrame,
    raw_companies: list[object],
    raw_to_canonical: dict[str, str],
    reputations: dict[str, tuple[float | None, str, float, str | None, str | None, bool]],
) -> pd.DataFrame:
    if reputations:
        raw_to_rep = {
            raw: reputations.get(canon) for raw, canon in raw_to_canonical.items()
        }
        n = len(raw_companies)
        ai_scores: list[float | None] = [None] * n
        ai_tiers: list[str] = ["unknown"] * n
        ai_confs: list[float] = [0.0] * n
        ai_rationales: list[str | None] = [None] * n
        ai_statuses: list[str | None] = [None] * n
        ai_manuals: list[bool] = [False] * n
        for i, comp in enumerate(raw_companies):
            rep = raw_to_rep.get(comp) if isinstance(comp, str) else None
            if rep is not None:
                (
                    ai_scores[i],
                    ai_tiers[i],
                    ai_confs[i],
                    ai_rationales[i],
                    ai_statuses[i],
                    ai_manuals[i],
                ) = rep
        frame["ai_company_score"] = ai_scores
        frame["ai_company_tier"] = ai_tiers
        frame["company_reputation_confidence"] = ai_confs
        frame["company_reputation_rationale"] = ai_rationales
        frame["ai_assessment_status"] = ai_statuses
        frame["ai_manual_override"] = ai_manuals
    else:
        frame["ai_company_score"] = None
        frame["ai_company_tier"] = "unknown"
        frame["company_reputation_confidence"] = 0.0
        frame["company_reputation_rationale"] = None
        frame["ai_assessment_status"] = None
        frame["ai_manual_override"] = False
    return frame


async def load_jobs_dataframe(
    db: AsyncSession,
    *,
    max_age_days: int | None = None,
    description_max_chars: int | None = None,
    aliases: dict[str, str] | None = None,
) -> pd.DataFrame:
    filters = [JobRaw.active.is_(True)]
    if max_age_days:
        cutoff = datetime.now(timezone.utc) - timedelta(days=max_age_days)
        is_direct_ats = func.lower(func.coalesce(JobRaw.site, "")).in_(DIRECT_ATS_SITES)
        ats_fresh = and_(
            is_direct_ats,
            or_(
                JobRaw.last_seen >= cutoff,
                and_(
                    JobRaw.last_seen.is_(None),
                    or_(
                        JobRaw.date_posted.is_(None),
                        JobRaw.date_posted >= cutoff,
                    ),
                ),
            ),
        )
        standard_fresh = and_(
            ~is_direct_ats,
            or_(
                JobRaw.date_posted >= cutoff,
                and_(
                    JobRaw.date_posted.is_(None),
                    or_(
                        JobRaw.last_seen.is_(None),
                        JobRaw.last_seen >= cutoff,
                    ),
                ),
            ),
        )
        filters.append(or_(ats_fresh, standard_fresh))

    description = JobRaw.description
    if description_max_chars:
        description = func.substr(JobRaw.description, 1, description_max_chars).label(
            "description"
        )

    result = await db.execute(
        select(
            JobRaw.id,
            JobRaw.job_url,
            JobRaw.title,
            JobRaw.company,
            description,
            JobRaw.location,
            JobRaw.site,
            JobRaw.date_posted,
            JobRaw.last_seen,
            JobEnrichment.role_aliases.label("enriched_role_aliases"),
            JobEnrichment.seniority_band.label("enriched_seniority_band"),
            JobEnrichment.required_skills.label("enriched_required_skills"),
            JobEnrichment.preferred_skills.label("enriched_preferred_skills"),
            JobEnrichment.coherence_status.label("coherence_status"),
            JobEnrichment.coherence_confidence.label("coherence_confidence"),
            JobEnrichment.coherence_reason.label("coherence_reason"),
            JobEnrichment.assessment_status.label("enrichment_status"),
        )
        .outerjoin(JobEnrichment, JobEnrichment.job_id == JobRaw.id)
        .where(*filters)
    )
    rows = await asyncio.to_thread(lambda: result.tuples().all())
    if not rows:
        return pd.DataFrame(columns=_LOAD_COLUMNS)

    # Offload DataFrame construction + unique company canonicalization off event loop
    frame, raw_companies, raw_to_canonical, unique_canonicals = await asyncio.to_thread(
        _build_initial_frame_and_canonicals, rows, aliases
    )

    reputations: dict[
        str, tuple[float | None, str, float, str | None, str | None, bool]
    ] = {}
    for start in range(0, len(unique_canonicals), 500):
        chunk = unique_canonicals[start : start + 500]
        rep_rows = await db.execute(
            select(
                CompanyReputationModel.canonical_name,
                CompanyReputationModel.reputation_score,
                CompanyReputationModel.reputation_tier,
                CompanyReputationModel.confidence,
                CompanyReputationModel.rationale,
                CompanyReputationModel.assessment_status,
                CompanyReputationModel.manual_override,
            ).where(CompanyReputationModel.canonical_name.in_(chunk))
        )
        for row in rep_rows.all():
            reputations[row.canonical_name] = (
                row.reputation_score,
                row.reputation_tier,
                row.confidence,
                row.rationale,
                row.assessment_status,
                bool(row.manual_override),
            )

    if reputations:
        frame = await asyncio.to_thread(
            _attach_reputation_columns,
            frame,
            raw_companies,
            raw_to_canonical,
            reputations,
        )
    else:
        frame["ai_company_score"] = None
        frame["ai_company_tier"] = "unknown"
        frame["company_reputation_confidence"] = 0.0
        frame["company_reputation_rationale"] = None
        frame["ai_assessment_status"] = None
        frame["ai_manual_override"] = False

    return frame


def _effective_age_keep_mask(
    df: pd.DataFrame, max_age_days: float
) -> np.ndarray:
    """Fast, GIL-friendly age filter honoring evergreen direct ATS `last_seen`."""
    n = len(df)
    cutoff = datetime.now(timezone.utc) - timedelta(days=float(max_age_days))
    posted = df["date_posted"].tolist()
    seen = df["last_seen"].tolist()
    sites = df["site"].tolist() if "site" in df.columns else None

    site_cache: dict[str, bool] = {}
    keep = np.ones(n, dtype=bool)
    for i in range(n):
        is_ats = False
        if sites is not None:
            s = sites[i]
            if isinstance(s, str):
                hit = site_cache.get(s)
                if hit is None:
                    hit = s.strip().lower() in DIRECT_ATS_SITES
                    site_cache[s] = hit
                is_ats = hit

        p_val = posted[i]
        l_val = seen[i]
        p_missing = (
            p_val is None
            or p_val is pd.NaT
            or (isinstance(p_val, float) and math.isnan(p_val))
        )
        l_missing = (
            l_val is None
            or l_val is pd.NaT
            or (isinstance(l_val, float) and math.isnan(l_val))
        )
        val = (p_val if l_missing else l_val) if is_ats else (l_val if p_missing else p_val)
        if val is None or val is pd.NaT or (isinstance(val, float) and math.isnan(val)):
            continue
        if isinstance(val, datetime):
            dt = val if val.tzinfo is not None else val.replace(tzinfo=timezone.utc)
            if dt < cutoff:
                keep[i] = False
        else:
            ts = pd.to_datetime(val, utc=True, errors="coerce")
            if not pd.isna(ts) and ts.to_pydatetime() < cutoff:
                keep[i] = False
    return keep


def _apply_pre_filters(df: pd.DataFrame, cfg: dict) -> pd.DataFrame:
    n = len(df)
    if n == 0:
        return df

    keep = np.ones(n, dtype=bool)
    max_age_days = cfg.get("ranking", {}).get("max_job_age_days", 30)
    if max_age_days and "date_posted" in df.columns and "last_seen" in df.columns:
        keep &= _effective_age_keep_mask(df, float(max_age_days))

    company_preferences = cfg.get("company_preferences", {})
    filter_mode = company_preferences.get("filter_mode", "all")
    selected_tiers = {
        str(tier).strip().casefold()
        for tier in company_preferences.get("tiers", [])
        if str(tier).strip()
    }
    preferred_companies = _split_preference_values(
        company_preferences.get("preferred_companies", [])
    )
    excluded_companies = _split_preference_values(
        company_preferences.get("excluded_companies", [])
    )

    scorer: CompanyScorer | None = None
    if filter_mode == "top_reputed":
        scorer = CompanyScorer(cfg)
        eff_tiers, _, eff_confs, _, _ = _resolve_effective_reputations_batch(
            df, scorer
        )
        known_tier = np.fromiter(
            (t in {"tier_s", "tier_a"} for t in eff_tiers),
            dtype=bool,
            count=n,
        )
        confidence = np.asarray(eff_confs, dtype=np.float64)
        preferred_match = _match_companies_mask(
            df["company"], scorer, preferred_companies
        )
        keep &= (known_tier & (confidence >= 0.7)) | preferred_match
    elif (
        filter_mode == "selected_tiers"
        and selected_tiers
        and "any" not in selected_tiers
    ):
        scorer = CompanyScorer(cfg)
        normalized_selected = {
            normalize_company_tier(tier)
            for tier in selected_tiers
            if normalize_company_tier(tier) != "default"
        }
        eff_tiers, _, _, _, _ = _resolve_effective_reputations_batch(df, scorer)
        tier_match = np.fromiter(
            (t in normalized_selected for t in eff_tiers),
            dtype=bool,
            count=n,
        )
        preferred_match = _match_companies_mask(
            df["company"], scorer, preferred_companies
        )
        keep &= tier_match | preferred_match

    blocklist = _split_preference_values(cfg.get("title_blocklist", []))
    if blocklist:
        rx = re.compile(
            r"\b(?:%s)\b" % "|".join(map(re.escape, blocklist)), re.IGNORECASE
        )
        titles = df["title"].tolist()
        not_blocked = np.fromiter(
            (rx.search(t) is None if isinstance(t, str) else True for t in titles),
            dtype=bool,
            count=n,
        )
        keep &= not_blocked

    if excluded_companies:
        if scorer is None:
            scorer = CompanyScorer(cfg)
        excluded_mask = _match_companies_mask(
            df["company"], scorer, excluded_companies
        )
        keep &= ~excluded_mask

    if keep.all():
        return df
    return df.loc[keep].copy()


def _compile_role_signatures(
    cfg: dict,
) -> tuple[
    list[tuple[str, frozenset[str], float, str, re.Pattern[str]]],
    re.Pattern[str] | None,
]:
    roles = cfg.get("profile_intent", {}).get("roles", [])
    if not roles:
        return [], None

    configured_aliases = cfg.get("profile_intent", {}).get("role_aliases", {})
    compiled_sigs: list[tuple[str, frozenset[str], float, str, re.Pattern[str]]] = []
    all_role_tokens: set[str] = set()
    for role in roles:
        aliases = [role]
        if isinstance(configured_aliases, dict):
            aliases.extend(configured_aliases.get(str(role), []) or [])
        for alias in aliases:
            tokens_list = _TOKEN_RE.findall(str(alias).casefold())
            normalized = " ".join(tokens_list)
            if not normalized:
                continue
            tokens = set(tokens_list)
            discriminative = frozenset((tokens - _ROLE_GENERIC_WORDS) or tokens)
            all_role_tokens.update(discriminative)
            if len(tokens_list) == 1:
                phrase_re = re.compile(re.escape(tokens_list[0]))
            else:
                phrase_re = re.compile(
                    r"[^a-z0-9+#.]+".join(re.escape(w) for w in tokens_list)
                )
            compiled_sigs.append(
                (
                    normalized,
                    discriminative,
                    1.0 / max(1, len(discriminative)),
                    str(role),
                    phrase_re,
                )
            )

    if not compiled_sigs:
        return [], None

    ordered_tokens = sorted(all_role_tokens, key=len, reverse=True)
    desc_token_re = (
        re.compile(
            r"(?<![a-z0-9+#.])(?:"
            + "|".join(re.escape(t) for t in ordered_tokens)
            + r")(?![a-z0-9+#.])"
        )
        if ordered_tokens
        else None
    )
    return compiled_sigs, desc_token_re


def _score_target_roles_title_and_aliases(
    df: pd.DataFrame,
    compiled_sigs: list[tuple[str, frozenset[str], float, str, re.Pattern[str]]],
) -> tuple[np.ndarray, list[str | None], list[str]]:
    n = len(df)
    titles = df["title"].tolist()
    has_enriched = (
        "enriched_role_aliases" in df.columns and "enrichment_status" in df.columns
    )
    enriched_aliases_col = df["enriched_role_aliases"].tolist() if has_enriched else None
    enrichment_statuses = df["enrichment_status"].tolist() if has_enriched else None

    scores = np.empty(n, dtype=np.float64)
    matched_roles: list[str | None] = [None] * n
    methods: list[str] = ["none"] * n

    for i in range(n):
        title_val = titles[i]
        title_str = (
            title_val
            if isinstance(title_val, str)
            else (
                ""
                if title_val is None
                or (isinstance(title_val, float) and math.isnan(title_val))
                else str(title_val)
            )
        )
        title_tokens_list = _TOKEN_RE.findall(title_str.casefold())
        normalized_title = " ".join(title_tokens_list)
        title_tokens = set(title_tokens_list)

        best_score = 0.0
        best_role: str | None = None
        best_method = "none"

        for role_phrase, tokens, inv_len, target_role, _ in compiled_sigs:
            if role_phrase in normalized_title:
                cand_score = 1.0
                cand_method = "title_phrase"
            else:
                cand_score = len(tokens & title_tokens) * inv_len * 0.88
                cand_method = "title_tokens"
            if cand_score > best_score:
                best_score = cand_score
                best_role = target_role
                best_method = cand_method
                if best_score >= 1.0:
                    break

        if best_score < 0.86 and has_enriched:
            status = enrichment_statuses[i]  # type: ignore[index]
            raw_aliases = enriched_aliases_col[i]  # type: ignore[index]
            if status == "assessed" and isinstance(raw_aliases, list) and raw_aliases:
                norm_aliases = [
                    " ".join(_TOKEN_RE.findall(a.casefold()))
                    for a in raw_aliases
                    if isinstance(a, str)
                ]
                if norm_aliases:
                    for role_phrase, _, _, target_role, _ in compiled_sigs:
                        if any(
                            role_phrase in alias or alias in role_phrase
                            for alias in norm_aliases
                        ):
                            best_score = 0.86
                            best_role = target_role
                            best_method = "enriched_role_alias"
                            break

        scores[i] = best_score
        matched_roles[i] = best_role
        methods[i] = best_method

    return scores, matched_roles, methods


def _upgrade_target_roles_with_description(
    descriptions: list[object] | None,
    scores: np.ndarray,
    matched_roles: list[str | None],
    methods: list[str],
    compiled_sigs: list[tuple[str, frozenset[str], float, str, re.Pattern[str]]],
    desc_token_re: re.Pattern[str] | None,
) -> None:
    if descriptions is None:
        return
    for i in range(len(scores)):
        best_score = scores[i]
        if best_score >= 0.78:
            continue
        desc_val = descriptions[i]
        if not isinstance(desc_val, str) or not desc_val:
            continue
        desc_lower = desc_val.casefold()
        matched_phrase = False
        for _, _, _, target_role, phrase_re in compiled_sigs:
            if phrase_re.search(desc_lower) is not None:
                scores[i] = 0.78
                matched_roles[i] = target_role
                methods[i] = "description_phrase"
                matched_phrase = True
                break
        if not matched_phrase and best_score < 0.68 and desc_token_re is not None:
            desc_tokens = set(desc_token_re.findall(desc_lower))
            if desc_tokens:
                best_role = matched_roles[i]
                best_method = methods[i]
                for _, tokens, inv_len, target_role, _ in compiled_sigs:
                    cand_score = len(tokens & desc_tokens) * inv_len * 0.68
                    if cand_score > best_score:
                        best_score = cand_score
                        best_role = target_role
                        best_method = "description_tokens"
                scores[i] = best_score
                matched_roles[i] = best_role
                methods[i] = best_method


def _apply_target_role_filter(df: pd.DataFrame, cfg: dict) -> pd.DataFrame:
    """Annotate role fit without dropping adjacent or semantically strong jobs."""
    out = df
    compiled_sigs, desc_token_re = _compile_role_signatures(cfg)
    if not compiled_sigs:
        out["target_role_score"] = 1.0
        out["match_lane"] = "primary"
        return out

    if len(out) == 0:
        out["target_role_score"] = pd.Series(dtype=np.float64)
        out["matched_target_role"] = pd.Series(dtype=object)
        out["role_match_method"] = pd.Series(dtype=object)
        out["match_lane"] = pd.Series(dtype=object)
        return out

    scores, matched_roles, methods = _score_target_roles_title_and_aliases(
        out, compiled_sigs
    )
    descriptions = out["description"].tolist() if "description" in out.columns else None
    _upgrade_target_roles_with_description(
        descriptions, scores, matched_roles, methods, compiled_sigs, desc_token_re
    )

    out["target_role_score"] = scores
    out["matched_target_role"] = matched_roles
    out["role_match_method"] = methods
    out["match_lane"] = np.where(scores >= 0.75, "primary", "broader")
    return out


def _apply_semantic_gates(df: pd.DataFrame, cfg: dict) -> pd.DataFrame:
    out = df
    ranking = cfg.get("ranking", {})
    min_sem = float(ranking.get("min_semantic_score", 0.20))
    rescue_sem = float(ranking.get("broader_match_semantic_score", 0.18))
    sem = out["semantic_score"].to_numpy(dtype=np.float64, copy=False)
    role_score = (
        out["target_role_score"].to_numpy(dtype=np.float64, copy=False)
        if "target_role_score" in out.columns
        else np.zeros(len(out), dtype=np.float64)
    )
    skill_ov = (
        out["skill_overlap"].to_numpy(dtype=np.float64, copy=False)
        if "skill_overlap" in out.columns
        else np.zeros(len(out), dtype=np.float64)
    )
    primary = sem >= min_sem
    rescue = (sem >= rescue_sem) & ((role_score >= 0.75) | (skill_ov >= 2))
    keep = primary | rescue
    if not keep.all():
        out = out.loc[keep].copy()
        primary_kept = primary[keep]
    else:
        primary_kept = primary
    if "match_lane" in out.columns and not primary_kept.all():
        out["match_lane"] = np.where(
            primary_kept, out["match_lane"].to_numpy(copy=False), "broader"
        )
    return out


def _recency_scores_vectorized(date_posted: pd.Series) -> np.ndarray:
    n = len(date_posted)
    if n == 0:
        return np.empty(0, dtype=np.float64)
    parsed = pd.to_datetime(date_posted, utc=True, errors="coerce")
    valid = parsed.notna().to_numpy(dtype=bool, copy=False)
    scores = np.full(n, 30.0, dtype=np.float64)
    if not valid.any():
        return scores
    now_ts = pd.Timestamp.now(tz="UTC")
    age_days = (now_ts - parsed.loc[valid]).dt.days.to_numpy(dtype=np.float64)
    scores[valid] = np.interp(age_days, _RECENCY_XP, _RECENCY_FP)
    return scores


def _compute_company_score_vectorized(
    tier_list: list[object],
    ai_company_score: np.ndarray | None,
    sem: np.ndarray,
    preferred_mask: np.ndarray | None,
    *,
    semantic_floor: float,
    gem_threshold: float,
    gem_bonus: float,
    effective_base_score: np.ndarray | None = None,
) -> np.ndarray:
    n = len(tier_list)
    if effective_base_score is not None:
        company_score = effective_base_score.astype(np.float64, copy=True)
    else:
        base_company = np.fromiter(
            (_COMPANY_TIER_SCORES.get(t, DEFAULT_COMPANY_SCORE) for t in tier_list),
            dtype=np.float64,
            count=n,
        )
        if ai_company_score is not None:
            company_score = np.where(
                np.isfinite(ai_company_score), ai_company_score, base_company
            )
        else:
            company_score = base_company

    if semantic_floor > 0:
        company_score = np.where(
            sem < semantic_floor,
            company_score * (sem / semantic_floor),
            company_score,
        )

    is_default_tier = np.fromiter(
        (
            t is None
            or t == "default"
            or t == ""
            or (isinstance(t, float) and math.isnan(t))
            for t in tier_list
        ),
        dtype=bool,
        count=n,
    )
    company_score = np.where(
        is_default_tier & (sem >= gem_threshold),
        np.maximum(company_score, gem_bonus),
        company_score,
    )
    if preferred_mask is not None:
        company_score = np.where(preferred_mask, 100.0, company_score)
    return company_score


def _detect_contracts_vectorized(
    titles: list[object], descs: list[object]
) -> np.ndarray:
    n = len(titles)
    return np.fromiter(
        (
            _CONTRACT_RE.search(
                f"{(t if isinstance(t, str) else '').lower()} "
                f"{(d[:200] if isinstance(d, str) else '').lower()}".replace("\\", "")
            )
            is not None
            for t, d in zip(titles, descs)
        ),
        dtype=bool,
        count=n,
    )


def _apply_additive_scoring(df: pd.DataFrame, cfg: dict) -> pd.DataFrame:
    n = len(df)
    if n == 0:
        for col in (
            "skills_score",
            "company_score",
            "seniority_score_dim",
            "location_score",
            "recency_score",
            "final_score",
        ):
            df[col] = pd.Series(dtype=np.float64)
        df["is_contract"] = pd.Series(dtype=bool)
        return df

    sem = df["semantic_score"].to_numpy(dtype=np.float64, copy=False)
    overlap = df["skill_overlap"].to_numpy(dtype=np.float64, copy=False)
    req_overlap = (
        df["required_skill_overlap"].to_numpy(dtype=np.float64, copy=False)
        if "required_skill_overlap" in df.columns
        else np.zeros(n, dtype=np.float64)
    )
    pref_overlap = (
        df["preferred_skill_overlap"].to_numpy(dtype=np.float64, copy=False)
        if "preferred_skill_overlap" in df.columns
        else np.zeros(n, dtype=np.float64)
    )
    mentioned = np.maximum(0.0, overlap - req_overlap - pref_overlap)
    skill_bonus = np.minimum(
        mentioned * 2.0 + req_overlap * 3.0 + pref_overlap * 1.5, 12.0
    )
    skills_score = np.clip(sem * 100.0 + skill_bonus, 0.0, 100.0)

    tier_list = df["company_tier"].tolist()
    effective_base_score = (
        df["_effective_company_base_score"].to_numpy(dtype=np.float64, copy=False)
        if "_effective_company_base_score" in df.columns
        else None
    )
    ai_score = (
        pd.to_numeric(df["ai_company_score"], errors="coerce").to_numpy(
            dtype=np.float64, copy=False
        )
        if "ai_company_score" in df.columns
        else None
    )
    ranking_cfg = cfg.get("ranking", {})
    preferred_companies = _split_preference_values(
        cfg.get("company_preferences", {}).get("preferred_companies", [])
    )
    preferred_mask: np.ndarray | None = None
    if preferred_companies:
        scorer = CompanyScorer(cfg)
        preferred_mask = _match_companies_mask(
            df["company"], scorer, preferred_companies
        )
    company_score = _compute_company_score_vectorized(
        tier_list,
        ai_score,
        sem,
        preferred_mask,
        semantic_floor=float(ranking_cfg.get("company_semantic_floor", 0.45)),
        gem_threshold=float(ranking_cfg.get("hidden_gem_semantic_threshold", 0.70)),
        gem_bonus=float(ranking_cfg.get("hidden_gem_company_bonus", 60)),
        effective_base_score=effective_base_score,
    )

    sen = df["seniority_score"].to_numpy(dtype=np.float64, copy=False)
    seniority_dim = np.clip(((sen - 0.4) / 0.75) * 90.0 + 10.0, 0.0, 100.0)

    loc_w = df["location_weight"].to_numpy(dtype=np.float64, copy=False)
    location_score = np.where(loc_w > 1.0, 100.0, 30.0)

    recency_score = (
        df["recency_score"].to_numpy(dtype=np.float64, copy=False)
        if "recency_score" in df.columns
        else _recency_scores_vectorized(df["date_posted"])
    )

    weights = ranking_cfg.get("scoring_weights", {}) or {}
    w_skills = float(weights.get("skills_match", 0.40))
    w_company = float(weights.get("company_fit", 0.20))
    w_seniority = float(weights.get("seniority", 0.15))
    w_location = float(weights.get("location", 0.15))
    w_recency = float(weights.get("recency", 0.10))

    final_score = np.nan_to_num(
        skills_score * w_skills
        + company_score * w_company
        + seniority_dim * w_seniority
        + location_score * w_location
        + recency_score * w_recency,
        nan=0.0,
    )

    contract_penalty = float(ranking_cfg.get("contract_penalty", 0.9))
    if "is_contract" in df.columns:
        is_contract = df["is_contract"].to_numpy(dtype=bool, copy=False)
    else:
        titles = df["title"].tolist()
        descs = (
            df["description"].tolist() if "description" in df.columns else [None] * n
        )
        is_contract = _detect_contracts_vectorized(titles, descs)
    final_score = np.where(is_contract, final_score * contract_penalty, final_score)

    df["skills_score"] = skills_score
    df["company_score"] = company_score
    df["seniority_score_dim"] = seniority_dim
    df["location_score"] = location_score
    df["recency_score"] = recency_score
    df["final_score"] = final_score
    df["is_contract"] = is_contract
    return df


def _compute_prestige_bonus_vectorized(
    sem: np.ndarray,
    company_score: np.ndarray,
    *,
    gate_semantic: float,
    alpha: float,
    baseline_score: float = DEFAULT_COMPANY_SCORE,
) -> np.ndarray:
    if alpha <= 0.0:
        return np.zeros(len(sem), dtype=np.float64)
    denom = max(1e-9, 100.0 - baseline_score)
    eligible = (sem >= gate_semantic) & (company_score > baseline_score)
    return np.where(
        eligible,
        alpha * np.minimum(1.0, (company_score - baseline_score) / denom),
        0.0,
    )


def _apply_prestige_and_tier_d_adjustments(df: pd.DataFrame, cfg: dict) -> pd.DataFrame:
    """Apply Stage-2 gated prestige boost and explicit Tier-D dampener."""
    n = len(df)
    if n == 0 or "final_score" not in df.columns:
        df["prestige_bonus"] = pd.Series(dtype=np.float64)
        df["tier_d_penalty"] = pd.Series(dtype=np.float64)
        return df

    ranking_cfg = cfg.get("ranking", {}) or {}
    gate_sem = float(ranking_cfg.get("prestige_gate_semantic", 0.45))
    alpha = float(ranking_cfg.get("prestige_boost_alpha", 0.0))
    tier_d_pen_val = float(ranking_cfg.get("tier_d_penalty", 0.0))

    sem = df["semantic_score"].to_numpy(dtype=np.float64, copy=False)
    comp = df["company_score"].to_numpy(dtype=np.float64, copy=False)
    prestige_bonus = _compute_prestige_bonus_vectorized(
        sem, comp, gate_semantic=gate_sem, alpha=alpha
    )

    if tier_d_pen_val > 0.0 and "company_tier" in df.columns:
        is_tier_d = (df["company_tier"] == "tier_d").to_numpy(dtype=bool, copy=False)
        tier_d_pen = np.where(is_tier_d, tier_d_pen_val, 0.0)
    else:
        tier_d_pen = np.zeros(n, dtype=np.float64)

    scores = df["final_score"].to_numpy(dtype=np.float64, copy=False)
    df["final_score"] = np.clip(scores + prestige_bonus - tier_d_pen, 0.0, 100.0)
    df["prestige_bonus"] = prestige_bonus
    df["tier_d_penalty"] = tier_d_pen
    return df


def _apply_role_lane_cap(df: pd.DataFrame, cfg: dict) -> pd.DataFrame:
    if "match_lane" not in df.columns or "final_score" not in df.columns:
        return df
    cap = float(cfg.get("ranking", {}).get("broader_match_score_cap", 64))
    broader = (df["match_lane"] == "broader").to_numpy(dtype=bool, copy=False)
    scores = df["final_score"].to_numpy(dtype=np.float64, copy=False)
    df["final_score"] = np.where(broader, np.minimum(scores, cap), scores)
    return df


def _compute_listing_quality_arrays(
    df: pd.DataFrame, cfg: dict
) -> tuple[np.ndarray, np.ndarray]:
    """Return (listing_quality_multiplier, contradictory_mask)."""
    n = len(df)
    if "enrichment_status" not in df.columns or n == 0:
        return np.ones(n, dtype=np.float64), np.zeros(n, dtype=bool)

    quality = cfg.get("ranking", {}).get("listing_quality", {})
    contradictory_threshold = float(
        quality.get("contradictory_confidence_threshold", 0.75)
    )
    contradictory_multiplier = float(
        quality.get("contradictory_score_multiplier", 0.72)
    )
    ambiguous_threshold = float(quality.get("ambiguous_confidence_threshold", 0.85))
    ambiguous_multiplier = float(quality.get("ambiguous_score_multiplier", 0.90))

    enrichment_status = df["enrichment_status"].fillna("pending")
    assessed = (enrichment_status == "assessed").to_numpy(dtype=bool, copy=False)
    if not assessed.any():
        return np.ones(n, dtype=np.float64), np.zeros(n, dtype=bool)

    confidence = (
        pd.to_numeric(df["coherence_confidence"], errors="coerce")
        .fillna(0.0)
        .to_numpy(dtype=np.float64, copy=False)
        if "coherence_confidence" in df.columns
        else np.zeros(n, dtype=np.float64)
    )
    status = (
        df["coherence_status"].fillna("unassessed")
        if "coherence_status" in df.columns
        else pd.Series("unassessed", index=df.index)
    )
    contradictory = (
        assessed
        & (status == "contradictory").to_numpy(dtype=bool, copy=False)
        & (confidence >= contradictory_threshold)
    )
    ambiguous = (
        assessed
        & (status == "ambiguous").to_numpy(dtype=bool, copy=False)
        & (confidence >= ambiguous_threshold)
    )
    multiplier = np.where(
        contradictory,
        contradictory_multiplier,
        np.where(ambiguous, ambiguous_multiplier, 1.0),
    )
    return multiplier, contradictory


def _apply_listing_quality(df: pd.DataFrame, cfg: dict) -> pd.DataFrame:
    """Use a high-confidence job-content contradiction as a conservative gate."""
    out = df
    multiplier, contradictory = _compute_listing_quality_arrays(out, cfg)
    out["listing_quality_multiplier"] = multiplier
    if "final_score" in out.columns:
        out["final_score"] = (
            out["final_score"].to_numpy(dtype=np.float64, copy=False) * multiplier
        )
    if "match_lane" in out.columns and contradictory.any():
        out["match_lane"] = np.where(
            contradictory, "broader", out["match_lane"].to_numpy(copy=False)
        )
    return out


def _order_by_rank_keys(
    df: pd.DataFrame, *, include_lane: bool
) -> pd.DataFrame:
    if "final_score" not in df.columns or df.empty:
        return df
    out = df
    sort_cols: list[str] = []
    ascending: list[bool] = []
    temp_cols: list[str] = []

    if include_lane and "match_lane" in out.columns:
        out["_match_lane_priority"] = np.where(out["match_lane"] == "primary", 0, 1)
        sort_cols.append("_match_lane_priority")
        ascending.append(True)
        temp_cols.append("_match_lane_priority")

    sort_cols.append("final_score")
    ascending.append(False)

    if "company_score" in out.columns:
        sort_cols.append("company_score")
        ascending.append(False)

    if "date_posted" in out.columns:
        parsed_dates = pd.to_datetime(out["date_posted"], utc=True, errors="coerce")
        date_ns = parsed_dates.astype("int64").to_numpy(copy=True)
        date_ns[parsed_dates.isna().to_numpy(copy=False)] = -(2**62)
        out["_sort_date_ns"] = date_ns
        sort_cols.append("_sort_date_ns")
        ascending.append(False)
        temp_cols.append("_sort_date_ns")

    ordered = out.sort_values(sort_cols, ascending=ascending, kind="mergesort")
    if temp_cols:
        ordered = ordered.drop(columns=temp_cols, errors="ignore")
    return ordered


def _order_match_lanes(df: pd.DataFrame) -> pd.DataFrame:
    if "match_lane" not in df.columns or "final_score" not in df.columns:
        return df
    return _order_by_rank_keys(df, include_lane=True)


def _order_ranked_jobs(
    df: pd.DataFrame, *, prioritize_primary_lane: bool
) -> pd.DataFrame:
    if prioritize_primary_lane:
        return _order_match_lanes(df)
    return _order_by_rank_keys(df, include_lane=False)


def _finite_float(value: Any, default: float = 0.0) -> float:
    """Return *value* as a finite float, or *default* if NaN/Inf/None."""
    if value is None:
        return default
    try:
        num = float(value)
    except (TypeError, ValueError):
        return default
    return num if math.isfinite(num) else default


def _safe_round(value: Any, ndigits: int = 1, default: float = 0.0) -> float:
    return round(_finite_float(value, default=default), ndigits)


def _build_explanation(row: pd.Series | dict[str, Any]) -> dict:
    concerns: list[str] = []
    if row.get("match_lane") == "broader":
        concerns.append("Title is an adjacent rather than direct target-role match.")
    confidence = row.get("company_reputation_confidence")
    if pd.isna(confidence) or float(confidence or 0) < 0.7:
        concerns.append("Company reputation evidence is limited or unverified.")
    required_yoe_min = row.get("required_yoe_min")
    candidate_yoe = row.get("candidate_yoe")
    if (
        pd.notna(required_yoe_min)
        and pd.notna(candidate_yoe)
        and float(candidate_yoe) + 1 < float(required_yoe_min)
    ):
        concerns.append("The stated experience requirement is above your profile.")
    if row.get("feedback_value") == "not_relevant":
        concerns.append("You previously marked this role as not relevant.")
    if (
        row.get("enrichment_status") == "assessed"
        and row.get("coherence_status") == "contradictory"
        and float(row.get("coherence_confidence") or 0) >= 0.75
    ):
        concerns.append("The listed title and responsibilities appear to conflict.")
    return {
        "role_fit": {
            "lane": str(row.get("match_lane", "primary")),
            "title_similarity": _safe_round(row.get("target_role_score", 1.0), 3, default=1.0),
            "matched_target": row.get("matched_target_role"),
            "method": str(row.get("role_match_method", "none")),
        },
        "matched_skills": list(row.get("matched_skills") or []),
        "skill_evidence": {
            "required": list(row.get("required_skills") or []),
            "preferred": list(row.get("preferred_skills") or []),
            "mentioned": list(row.get("mentioned_skills") or []),
            "required_coverage": {
                "status": str(row.get("required_skill_coverage_status", "unassessed")),
                "matched": list(row.get("assessed_matched_required_skills") or []),
                "missing": list(row.get("missing_required_skills") or []),
                "matched_count": int(
                    row.get("assessed_required_skill_overlap", 0) or 0
                ),
                "total_count": (
                    int(row["assessed_required_skill_count"])
                    if pd.notna(row.get("assessed_required_skill_count"))
                    else None
                ),
                "ratio": (
                    _safe_round(row["required_skill_coverage"], 3)
                    if pd.notna(row.get("required_skill_coverage"))
                    else None
                ),
            },
        },
        "scores": {
            "semantic": round(_finite_float(row.get("semantic_score", 0)) * 100, 1),
            "skills": _safe_round(row.get("skills_score", 0), 1),
            "company": _safe_round(row.get("company_score", 0), 1),
            "seniority": _safe_round(row.get("seniority_score_dim", 0), 1),
            "location": _safe_round(row.get("location_score", 0), 1),
            "recency": _safe_round(row.get("recency_score", 0), 1),
        },
        "concerns": concerns,
        "experience": {
            "required_min_years": (
                int(required_yoe_min) if pd.notna(required_yoe_min) else None
            ),
            "required_max_years": (
                int(row["required_yoe_max"])
                if pd.notna(row.get("required_yoe_max"))
                else None
            ),
            "candidate_years": int(candidate_yoe) if pd.notna(candidate_yoe) else None,
        },
        "listing_quality": {
            "status": str(row.get("coherence_status") or "unassessed"),
            "confidence": _safe_round(row.get("coherence_confidence"), 3),
            "reason": row.get("coherence_reason"),
            "assessment_status": str(row.get("enrichment_status") or "pending"),
            "score_multiplier": _safe_round(
                row.get("listing_quality_multiplier"), 3, default=1.0
            ),
        },
        "company_reputation_source": str(
            row.get("company_reputation_source") or "default"
        ),
        "prestige_bonus": _safe_round(row.get("prestige_bonus", 0.0), 2),
        "tier_d_penalty": _safe_round(row.get("tier_d_penalty", 0.0), 2),
    }


@lru_cache(maxsize=64)
def _prepare_skill_specs(
    skills_key: frozenset[str],
) -> tuple[
    tuple[tuple[str, int, tuple[str, ...]], ...],
    tuple[tuple[str, int, tuple[str, ...]], ...],
]:
    """Prepare folded skill lookup tables partitioned into normal vs dot/newline skills."""
    if not skills_key:
        return (), ()

    grouped: dict[str, list[str]] = {}
    for skill in skills_key:
        if not skill:
            continue
        grouped.setdefault(skill.casefold(), []).append(skill)

    normal: list[tuple[str, int, tuple[str, ...]]] = []
    dotted: list[tuple[str, int, tuple[str, ...]]] = []
    for folded, originals in grouped.items():
        entry = (folded, len(folded), tuple(originals))
        if "." in folded or "\n" in folded:
            dotted.append(entry)
        else:
            normal.append(entry)
    return tuple(normal), tuple(dotted)


def _has_word_match(text: str, sub: str, slen: int, n: int) -> bool:
    pos = text.find(sub)
    while pos != -1:
        end = pos + slen
        if (pos == 0 or not (text[pos - 1].isalnum() or text[pos - 1] == "_")) and (
            end == n or not (text[end].isalnum() or text[end] == "_")
        ):
            return True
        pos = text.find(sub, pos + 1)
    return False


def _classify_explicit_skill_matches_fast(
    text: str,
    normal_skills: tuple[tuple[str, int, tuple[str, ...]], ...],
    dotted_skills: tuple[tuple[str, int, tuple[str, ...]], ...],
) -> dict[str, list[str]]:
    if (not normal_skills and not dotted_skills) or not text:
        return {"required": [], "preferred": [], "mentioned": [], "all": []}

    value = text.casefold() if isinstance(text, str) else str(text).casefold()
    n = len(value)

    req_spans: set[tuple[int, int]] = set()
    pref_spans: set[tuple[int, int]] = set()
    if normal_skills:
        for kw, klen, is_req in _CTX_KEYWORDS:
            pos = value.find(kw)
            while pos != -1:
                end = pos + klen
                if (
                    pos == 0 or not (value[pos - 1].isalnum() or value[pos - 1] == "_")
                ) and (
                    end == n or not (value[end].isalnum() or value[end] == "_")
                ):
                    s_start = (
                        max(
                            value.rfind(".", 0, pos),
                            value.rfind("\n", 0, pos),
                        )
                        + 1
                    )
                    dot_p = value.find(".", end)
                    nl_p = value.find("\n", end)
                    if dot_p == -1:
                        s_end = nl_p if nl_p != -1 else n
                    elif nl_p == -1:
                        s_end = dot_p
                    else:
                        s_end = dot_p if dot_p < nl_p else nl_p
                    if is_req:
                        req_spans.add((s_start, s_end))
                    else:
                        pref_spans.add((s_start, s_end))
                    pos = value.find(kw, s_end)
                else:
                    pos = value.find(kw, end)

    req_text = "\n".join(value[a:b] for a, b in req_spans) if req_spans else ""
    pref_text = "\n".join(value[a:b] for a, b in pref_spans) if pref_spans else ""
    req_len = len(req_text)
    pref_len = len(pref_text)

    required: list[str] = []
    preferred: list[str] = []
    mentioned: list[str] = []

    for sf, slen, originals in normal_skills:
        if sf not in value:
            continue
        if req_len and _has_word_match(req_text, sf, slen, req_len):
            required.extend(originals)
        elif pref_len and _has_word_match(pref_text, sf, slen, pref_len):
            preferred.extend(originals)
        elif _has_word_match(value, sf, slen, n):
            mentioned.extend(originals)

    # Skills containing "." or "\n" (e.g. "node.js", ".net") need sentence bounds
    # computed around the full skill span so internal dots don't split the sentence.
    for sf, slen, originals in dotted_skills:
        pos = value.find(sf)
        if pos == -1:
            continue
        best = -1
        while pos != -1:
            end = pos + slen
            if (
                pos == 0 or not (value[pos - 1].isalnum() or value[pos - 1] == "_")
            ) and (
                end == n or not (value[end].isalnum() or value[end] == "_")
            ):
                s_start = (
                    max(
                        value.rfind(".", 0, pos),
                        value.rfind("\n", 0, pos),
                    )
                    + 1
                )
                dot_p = value.find(".", end)
                nl_p = value.find("\n", end)
                if dot_p == -1:
                    s_end = nl_p if nl_p != -1 else n
                elif nl_p == -1:
                    s_end = dot_p
                else:
                    s_end = dot_p if dot_p < nl_p else nl_p
                ctx = value[s_start:s_end]
                if _REQUIRED_CTX_RE.search(ctx):
                    best = 2
                    break
                if best < 1 and _PREFERRED_CTX_RE.search(ctx):
                    best = 1
                elif best < 0:
                    best = 0
            pos = value.find(sf, pos + 1)
        if best == 2:
            required.extend(originals)
        elif best == 1:
            preferred.extend(originals)
        elif best == 0:
            mentioned.extend(originals)

    required.sort()
    preferred.sort()
    mentioned.sort()
    all_skills = sorted(required + preferred + mentioned)
    return {
        "required": required,
        "preferred": preferred,
        "mentioned": mentioned,
        "all": all_skills,
    }


def _match_explicit_skills(text: str, resume_skills: set[str]) -> list[str]:
    return _classify_explicit_skill_matches(text, resume_skills)["all"]


def _classify_explicit_skill_matches(
    text: str, resume_skills: set[str]
) -> dict[str, list[str]]:
    if not resume_skills or not text:
        return {"required": [], "preferred": [], "mentioned": [], "all": []}
    normal_skills, dotted_skills = _prepare_skill_specs(frozenset(resume_skills))
    return _classify_explicit_skill_matches_fast(
        str(text), normal_skills, dotted_skills
    )


def _compute_skill_evidence(
    df: pd.DataFrame,
    cfg: dict,
    resume_skills: list[str] | None = None,
) -> pd.DataFrame:
    n = len(df)
    canon = SkillCanonicalizer(cfg)
    explicit_resume_skills = canon.canonicalize(resume_skills or [])

    has_enrichment = (
        "enrichment_status" in df.columns and "enriched_required_skills" in df.columns
    )
    if has_enrichment and (df["enrichment_status"] == "assessed").any():
        req_col = df["enriched_required_skills"].tolist()
        stat_col = df["enrichment_status"].tolist()
        cov_status: list[str] = ["unassessed"] * n
        cov_matched: list[list[str]] = [[] for _ in range(n)]
        cov_missing: list[list[str]] = [[] for _ in range(n)]
        cov_overlap = np.zeros(n, dtype=np.int64)
        cov_count: list[int | None] = [None] * n
        cov_ratio: list[float | None] = [None] * n
        for i, (req_skills, status) in enumerate(zip(req_col, stat_col)):
            if status != "assessed" or not isinstance(req_skills, list):
                continue
            assessed = _assess_required_skill_coverage(
                req_skills, explicit_resume_skills, status, canon
            )
            cov_status[i] = str(assessed["status"])
            matched_list: list[str] = assessed["matched"]  # type: ignore[assignment]
            cov_matched[i] = matched_list
            cov_missing[i] = assessed["missing"]  # type: ignore[assignment]
            cov_overlap[i] = len(matched_list)
            cov_count[i] = assessed["total"]  # type: ignore[assignment]
            cov_ratio[i] = assessed["coverage"]  # type: ignore[assignment]
        df["required_skill_coverage_status"] = cov_status
        df["assessed_matched_required_skills"] = cov_matched
        df["missing_required_skills"] = cov_missing
        df["assessed_required_skill_overlap"] = cov_overlap
        df["assessed_required_skill_count"] = cov_count
        df["required_skill_coverage"] = cov_ratio
    else:
        df["required_skill_coverage_status"] = "unassessed"
        df["assessed_matched_required_skills"] = [[] for _ in range(n)]
        df["missing_required_skills"] = [[] for _ in range(n)]
        df["assessed_required_skill_overlap"] = np.zeros(n, dtype=np.int64)
        df["assessed_required_skill_count"] = None
        df["required_skill_coverage"] = None

    if not explicit_resume_skills or n == 0:
        df["matched_skills"] = [[] for _ in range(n)]
        df["required_skills"] = [[] for _ in range(n)]
        df["preferred_skills"] = [[] for _ in range(n)]
        df["mentioned_skills"] = [[] for _ in range(n)]
        df["canonical_skills"] = [[] for _ in range(n)]
        df["skill_overlap"] = np.zeros(n, dtype=np.int64)
        df["required_skill_overlap"] = np.zeros(n, dtype=np.int64)
        df["preferred_skill_overlap"] = np.zeros(n, dtype=np.int64)
        return df

    normal_skills, dotted_skills = _prepare_skill_specs(
        frozenset(explicit_resume_skills)
    )
    titles = df["title"].tolist()
    descs = df["description"].tolist() if "description" in df.columns else [""] * n
    enr_req = (
        df["enriched_required_skills"].tolist()
        if "enriched_required_skills" in df.columns
        else None
    )
    enr_pref = (
        df["enriched_preferred_skills"].tolist()
        if "enriched_preferred_skills" in df.columns
        else None
    )

    matched_all: list[list[str]] = []
    req_list_out: list[list[str]] = []
    pref_list_out: list[list[str]] = []
    ment_list_out: list[list[str]] = []
    ov_all = np.empty(n, dtype=np.int64)
    ov_req = np.empty(n, dtype=np.int64)
    ov_pref = np.empty(n, dtype=np.int64)

    for i in range(n):
        t = titles[i] if isinstance(titles[i], str) else ""
        d = descs[i] if isinstance(descs[i], str) else ""
        text = f"{t}\n{d}"
        if enr_req is not None:
            r_vals = enr_req[i]
            if isinstance(r_vals, list) and r_vals:
                text = f"{text}\nRequired skills: {', '.join(r_vals)}"
        if enr_pref is not None:
            p_vals = enr_pref[i]
            if isinstance(p_vals, list) and p_vals:
                text = f"{text}\nPreferred skills: {', '.join(p_vals)}"

        ev = _classify_explicit_skill_matches_fast(
            text, normal_skills, dotted_skills
        )
        m_all = ev["all"]
        m_req = ev["required"]
        m_pref = ev["preferred"]
        matched_all.append(m_all)
        req_list_out.append(m_req)
        pref_list_out.append(m_pref)
        ment_list_out.append(ev["mentioned"])
        ov_all[i] = len(m_all)
        ov_req[i] = len(m_req)
        ov_pref[i] = len(m_pref)

    df["matched_skills"] = matched_all
    df["required_skills"] = req_list_out
    df["preferred_skills"] = pref_list_out
    df["mentioned_skills"] = ment_list_out
    df["canonical_skills"] = matched_all
    df["skill_overlap"] = ov_all
    df["required_skill_overlap"] = ov_req
    df["preferred_skill_overlap"] = ov_pref
    return df


def _build_job_embedding_inputs(
    df: pd.DataFrame, cfg: dict
) -> tuple[list[str], list[str]]:
    titles = df["title"].tolist()
    descriptions = (
        df["description"].tolist() if "description" in df.columns else [""] * len(df)
    )
    has_enrichment = (
        "enriched_required_skills" in df.columns and "enrichment_status" in df.columns
    )
    if has_enrichment and (df["enrichment_status"] == "assessed").any():
        req_col = df["enriched_required_skills"].tolist()
        stat_col = df["enrichment_status"].tolist()
        job_texts = [
            build_job_embedding_text(
                title=title if isinstance(title, str) else "",
                description=desc if isinstance(desc, str) else "",
                cfg=cfg,
                enriched_skills=(
                    req
                    if status == "assessed" and isinstance(req, list) and req
                    else None
                ),
            )
            for title, desc, req, status in zip(titles, descriptions, req_col, stat_col)
        ]
    else:
        job_texts = [
            build_job_embedding_text(
                title=title if isinstance(title, str) else "",
                description=desc if isinstance(desc, str) else "",
                cfg=cfg,
            )
            for title, desc in zip(titles, descriptions)
        ]
    job_fps = [fingerprint_text(text) for text in job_texts]
    return job_texts, job_fps


async def _compute_semantic_scores(
    df: pd.DataFrame,
    cfg: dict,
    db: AsyncSession,
    resume_text: str,
    distilled_text: str | None = None,
) -> pd.DataFrame:
    if df.empty:
        df["semantic_score"] = pd.Series(dtype=np.float32)
        return df

    resume_emb_text = build_resume_embedding_text(
        resume_text=resume_text,
        distilled=distilled_text,
    )
    job_texts, job_fps = await asyncio.to_thread(
        _build_job_embedding_inputs, df, cfg
    )
    cache = PgEmbeddingCache.for_config(db, cfg)
    semantic_scores = await cache.score_texts_against_query(
        resume_emb_text,
        job_texts,
        cfg,
        text_fps=job_fps,
    )
    df["semantic_score"] = np.asarray(semantic_scores, dtype=np.float32)
    return df


async def _compute_embeddings(
    df: pd.DataFrame,
    cfg: dict,
    db: AsyncSession,
    cfg_fp: str,
    resume_text: str,
    distilled_text: str | None = None,
    resume_skills: list[str] | None = None,
) -> pd.DataFrame:
    """Backward-compatible helper computing skill evidence and semantic scores."""
    df = await asyncio.to_thread(_compute_skill_evidence, df, cfg, resume_skills)
    df = await _compute_semantic_scores(
        df,
        cfg,
        db,
        resume_text,
        distilled_text=distilled_text,
    )
    return df


def _extract_yoe_from_lower(desc_lower: str) -> tuple[int | None, int | None]:
    """Fast anchored YoE extraction matching domain/scoring.py extract_required_yoe_range."""
    if not desc_lower:
        return None, None
    idx = desc_lower.find("experience")
    if idx == -1:
        return None, None

    n = len(desc_lower)
    matches: list[tuple[int, int | None]] = []
    prev_end = 0
    while idx != -1:
        end_word = idx + 10
        if end_word == n or not (
            desc_lower[end_word].isalnum() or desc_lower[end_word] == "_"
        ):
            w_start = max(prev_end, idx - 100)
            window = desc_lower[w_start:end_word]
            for pattern in _YOE_PATTERNS:
                for match in pattern.finditer(window):
                    abs_start = w_start + match.start()
                    if (
                        match.start() == 0
                        and w_start > 0
                        and (
                            desc_lower[w_start - 1].isalnum()
                            or desc_lower[w_start - 1] == "_"
                        )
                    ):
                        continue
                    abs_end = w_start + match.end()
                    ctx = desc_lower[max(0, abs_start - 80) : abs_end + 40]
                    if _COMPANY_HISTORY_RE.search(ctx):
                        continue
                    minimum = int(match.group("minimum"))
                    maximum_value = match.groupdict().get("maximum")
                    maximum = int(maximum_value) if maximum_value else None
                    matches.append((minimum, maximum))
            prev_end = end_word
        idx = desc_lower.find("experience", end_word)

    if not matches:
        return None, None
    return max(matches, key=lambda item: (item[0], item[1] or item[0]))


def _compute_seniority_and_yoe(
    titles: list[object],
    descriptions: list[object],
    cfg: dict,
    user_yoe: int | None,
) -> tuple[list[int | None], list[int | None], np.ndarray]:
    """Extract required YoE and seniority multiplier in a single pass."""
    n = len(titles)
    ranking = cfg.get("ranking", {})
    scfg = ranking.get("seniority_penalty", {})
    title_kw = scfg.get("title_keywords", {})
    junior_terms = tuple(title_kw.get("junior", []))
    over_senior_terms = tuple(title_kw.get("over_senior", []))
    senior_terms = tuple(
        ranking.get(
            "seniority_boosting_keywords",
            ("senior", "lead", "staff", "principal"),
        )
    )
    junior_mult = float(scfg.get("junior_multiplier", 0.4))
    low_yoe_mult = float(scfg.get("low_yoe_multiplier", 0.5))
    over_senior_mult = float(scfg.get("over_senior_multiplier", 0.7))

    req_mins: list[int | None] = [None] * n
    req_maxs: list[int | None] = [None] * n
    seniority = np.empty(n, dtype=np.float64)

    for i in range(n):
        t_raw = titles[i]
        d_raw = descriptions[i]
        t = t_raw.lower() if isinstance(t_raw, str) else ""
        d = d_raw.lower() if isinstance(d_raw, str) else ""

        req_min, req_max = _extract_yoe_from_lower(d)
        req_mins[i] = req_min
        req_maxs[i] = req_max

        if junior_terms and any(k in t for k in junior_terms):
            seniority[i] = junior_mult
            continue
        if any(x in d for x in _LOW_YOE_SIGNALS):
            seniority[i] = low_yoe_mult
            continue
        if over_senior_terms and any(k in t for k in over_senior_terms):
            seniority[i] = over_senior_mult
            continue

        boost = 1.08 if (senior_terms and any(k in t for k in senior_terms)) else 1.0
        if user_yoe is not None and req_min is not None:
            if user_yoe + 1 < req_min:
                seniority[i] = min(boost * 0.55, 0.65)
                continue
            if req_max is None or user_yoe <= req_max + 1:
                boost *= 1.05
            elif user_yoe >= req_max + 5:
                boost *= 0.9

        seniority[i] = min(boost, 1.15)

    return req_mins, req_maxs, seniority


def _nth_unique_threshold(
    indices: np.ndarray,
    scores: np.ndarray,
    urls: list[object],
    titles: list[object],
    companies: list[object],
    k: int,
) -> float | None:
    """Return the k-th highest deduplicated score among `indices`, or None if < k unique."""
    if len(indices) < k:
        return None
    order = indices[np.argsort(-scores[indices], kind="mergesort")]
    seen_urls: set[object] = set()
    seen_exact: set[object] = set()
    seen_fuzzy: set[object] = set()
    count = 0
    for idx in order:
        i = int(idx)
        url = urls[i]
        url_key = url if isinstance(url, str) else None
        if url_key in seen_urls:
            continue
        title = titles[i]
        company = companies[i]
        if isinstance(title, str) and isinstance(company, str):
            t_norm = title.strip().lower()
            c_norm = company.strip().lower()
            exact_key: str | None = f"{t_norm}|{c_norm}"
            fuzzy_key: str | None = f"{_SENIORITY_SUFFIXES.sub('', t_norm).strip()}|{c_norm}"
        else:
            exact_key = None
            fuzzy_key = None
        if exact_key in seen_exact or fuzzy_key in seen_fuzzy:
            continue
        seen_urls.add(url_key)
        seen_exact.add(exact_key)
        seen_fuzzy.add(fuzzy_key)
        count += 1
        if count >= k:
            return float(scores[i])
    return None


def _has_at_least_k_unique(
    indices: np.ndarray,
    urls: list[object],
    titles: list[object],
    companies: list[object],
    k: int,
) -> bool:
    if len(indices) < k:
        return False
    seen_urls: set[object] = set()
    seen_exact: set[object] = set()
    seen_fuzzy: set[object] = set()
    count = 0
    for idx in indices:
        i = int(idx)
        url = urls[i]
        url_key = url if isinstance(url, str) else None
        if url_key in seen_urls:
            continue
        title = titles[i]
        company = companies[i]
        if isinstance(title, str) and isinstance(company, str):
            t_norm = title.strip().lower()
            c_norm = company.strip().lower()
            exact_key: str | None = f"{t_norm}|{c_norm}"
            fuzzy_key: str | None = (
                f"{_SENIORITY_SUFFIXES.sub('', t_norm).strip()}|{c_norm}"
            )
        else:
            exact_key = None
            fuzzy_key = None
        if exact_key in seen_exact or fuzzy_key in seen_fuzzy:
            continue
        seen_urls.add(url_key)
        seen_exact.add(exact_key)
        seen_fuzzy.add(fuzzy_key)
        count += 1
        if count >= k:
            return True
    return False


def _score_candidates_sync(
    df: pd.DataFrame,
    cfg: dict,
    resume_skills: list[str] | None,
    *,
    feedback: dict[Any, str] | None = None,
    prioritize_primary_lane: bool = True,
    top_n: int = TOP_N,
) -> pd.DataFrame:
    """Funnel Stage 3: exact primary-lane + branch-and-bound pruning + vectorized scoring."""
    n = len(df)
    if n == 0:
        return pd.DataFrame(columns=["final_score"])

    ranking_cfg = cfg.get("ranking", {})
    min_sem = float(ranking_cfg.get("min_semantic_score", 0.20))
    cap = float(ranking_cfg.get("broader_match_score_cap", 64))
    contract_penalty = float(ranking_cfg.get("contract_penalty", 0.9))

    compiled_sigs, desc_token_re = _compile_role_signatures(cfg)
    if compiled_sigs:
        role_scores, matched_roles, role_methods = _score_target_roles_title_and_aliases(
            df, compiled_sigs
        )
    else:
        role_scores = np.ones(n, dtype=np.float64)
        matched_roles = [None] * n
        role_methods = ["none"] * n

    quality_mult, is_contradictory = _compute_listing_quality_arrays(df, cfg)
    sem_all = df["semantic_score"].to_numpy(dtype=np.float64, copy=False)
    titles = df["title"].tolist()
    has_desc = "description" in df.columns
    descs = df["description"].tolist() if has_desc else [None] * n

    # Fast exact primary-lane prune BEFORE company/location/contract/skill/YoE work:
    # Only `description_phrase` (0.78) can promote a non-title-primary row to primary
    # (`description_tokens` max is 0.68 < 0.75). Check phrase_re once for non-primary
    # rows that pass min_sem & aren't contradictory; if >= top_n unique primary rows
    # exist, NO broader row can mathematically enter Top-N when prioritize_primary_lane.
    phrase_checked = False
    if n > _PRUNE_MIN_ROWS and prioritize_primary_lane:
        if compiled_sigs and has_desc:
            phrase_checked = True
            for i in range(n):
                if (
                    role_scores[i] < 0.75
                    and sem_all[i] >= min_sem
                    and not is_contradictory[i]
                ):
                    desc_val = descs[i]
                    if isinstance(desc_val, str) and desc_val:
                        desc_lower = desc_val.casefold()
                        for _, _, _, target_role, phrase_re in compiled_sigs:
                            if phrase_re.search(desc_lower) is not None:
                                role_scores[i] = 0.78
                                matched_roles[i] = target_role
                                role_methods[i] = "description_phrase"
                                break

        exact_primary = (sem_all >= min_sem) & (role_scores >= 0.75) & (~is_contradictory)
        if not exact_primary.all():
            primary_idx = np.flatnonzero(exact_primary)
            urls_all = df["job_url"].tolist()
            companies_all = df["company"].tolist()
            if _has_at_least_k_unique(
                primary_idx, urls_all, titles, companies_all, top_n
            ):
                df = df.iloc[primary_idx].copy()
                role_scores = role_scores[primary_idx]
                matched_roles = [matched_roles[i] for i in primary_idx]
                role_methods = [role_methods[i] for i in primary_idx]
                quality_mult = quality_mult[primary_idx]
                is_contradictory = is_contradictory[primary_idx]
                sem_all = sem_all[primary_idx]
                titles = [titles[i] for i in primary_idx]
                descs = [descs[i] for i in primary_idx]
                n = len(df)

    # Compute lightweight metadata on surviving pool (often 4x smaller already!)
    scorer = CompanyScorer(cfg)
    (
        company_tiers,
        effective_base_scores,
        effective_confs,
        effective_sources,
        effective_rationales,
    ) = _resolve_effective_reputations_batch(df, scorer)

    loc_list = df["location"].tolist()
    loc_cache: dict[str, float] = {}
    loc_weights = np.empty(n, dtype=np.float64)
    for i, loc in enumerate(loc_list):
        key = loc if isinstance(loc, str) else ""
        w = loc_cache.get(key)
        if w is None:
            w = _preference_location_weight(key, cfg)
            loc_cache[key] = w
        loc_weights[i] = w

    recency_scores = _recency_scores_vectorized(df["date_posted"])
    is_contract = _detect_contracts_vectorized(titles, descs)

    # Exact lossless Branch-and-Bound pruning BEFORE skill classification and YoE.
    if n > _PRUNE_MIN_ROWS:
        sem_boosted_max = sem_all * 1.08
        sem_lo = np.minimum(sem_all, sem_boosted_max)
        sem_hi = np.maximum(sem_all, sem_boosted_max)

        skills_lo = np.clip(sem_lo * 100.0, 0.0, 100.0)
        skills_hi = np.clip(sem_hi * 100.0 + 12.0, 0.0, 100.0)

        preferred_companies = _split_preference_values(
            cfg.get("company_preferences", {}).get("preferred_companies", [])
        )
        preferred_mask = (
            _match_companies_mask(df["company"], scorer, preferred_companies)
            if preferred_companies
            else None
        )
        sem_floor = float(ranking_cfg.get("company_semantic_floor", 0.45))
        gem_thresh = float(ranking_cfg.get("hidden_gem_semantic_threshold", 0.70))
        gem_bonus = float(ranking_cfg.get("hidden_gem_company_bonus", 60))

        comp_lo = _compute_company_score_vectorized(
            company_tiers,
            None,
            sem_lo,
            preferred_mask,
            semantic_floor=sem_floor,
            gem_threshold=gem_thresh,
            gem_bonus=gem_bonus,
            effective_base_score=effective_base_scores,
        )
        comp_hi = _compute_company_score_vectorized(
            company_tiers,
            None,
            sem_hi,
            preferred_mask,
            semantic_floor=sem_floor,
            gem_threshold=gem_thresh,
            gem_bonus=gem_bonus,
            effective_base_score=effective_base_scores,
        )

        scfg = ranking_cfg.get("seniority_penalty", {})
        title_kw = scfg.get("title_keywords", {})
        junior_terms = tuple(title_kw.get("junior", []))
        over_senior_terms = tuple(title_kw.get("over_senior", []))
        senior_terms = tuple(
            ranking_cfg.get(
                "seniority_boosting_keywords",
                ("senior", "lead", "staff", "principal"),
            )
        )
        junior_m = float(scfg.get("junior_multiplier", 0.4))
        low_yoe_m = float(scfg.get("low_yoe_multiplier", 0.5))
        over_senior_m = float(scfg.get("over_senior_multiplier", 0.7))

        def _m_to_dim(m: float) -> float:
            return max(0.0, min(100.0, ((m - 0.4) / 0.75) * 90.0 + 10.0))

        junior_dim = _m_to_dim(junior_m)
        min_non_junior_dim = _m_to_dim(min(low_yoe_m, 0.55))
        over_senior_hi_dim = _m_to_dim(max(low_yoe_m, over_senior_m))
        over_senior_lo_dim = _m_to_dim(min(low_yoe_m, over_senior_m))
        normal_hi_dim = _m_to_dim(1.05)
        senior_hi_dim = _m_to_dim(1.15)

        sen_lo = np.empty(n, dtype=np.float64)
        sen_hi = np.empty(n, dtype=np.float64)
        for i, t_raw in enumerate(titles):
            t = t_raw.lower() if isinstance(t_raw, str) else ""
            if junior_terms and any(k in t for k in junior_terms):
                sen_lo[i] = junior_dim
                sen_hi[i] = junior_dim
            elif over_senior_terms and any(k in t for k in over_senior_terms):
                sen_lo[i] = over_senior_lo_dim
                sen_hi[i] = over_senior_hi_dim
            elif senior_terms and any(k in t for k in senior_terms):
                sen_lo[i] = min_non_junior_dim
                sen_hi[i] = senior_hi_dim
            else:
                sen_lo[i] = min_non_junior_dim
                sen_hi[i] = normal_hi_dim

        loc_scores = np.where(loc_weights > 1.0, 100.0, 30.0)
        weights = ranking_cfg.get("scoring_weights", {}) or {}
        w_s = float(weights.get("skills_match", 0.40))
        w_c = float(weights.get("company_fit", 0.20))
        w_sen = float(weights.get("seniority", 0.15))
        w_l = float(weights.get("location", 0.15))
        w_r = float(weights.get("recency", 0.10))

        base_lo = np.nan_to_num(
            skills_lo * w_s + comp_lo * w_c + sen_lo * w_sen + loc_scores * w_l + recency_scores * w_r,
            nan=0.0,
        )
        base_hi = np.nan_to_num(
            skills_hi * w_s + comp_hi * w_c + sen_hi * w_sen + loc_scores * w_l + recency_scores * w_r,
            nan=0.0,
        )
        contract_mult = np.where(is_contract, contract_penalty, 1.0)
        score_lo = base_lo * contract_mult * quality_mult
        score_hi = base_hi * contract_mult * quality_mult

        gate_sem = float(ranking_cfg.get("prestige_gate_semantic", 0.45))
        prestige_alpha = float(ranking_cfg.get("prestige_boost_alpha", 0.0))
        tier_d_pen_val = float(ranking_cfg.get("tier_d_penalty", 0.0))
        pb_lo = _compute_prestige_bonus_vectorized(
            sem_lo, comp_lo, gate_semantic=gate_sem, alpha=prestige_alpha
        )
        pb_hi = _compute_prestige_bonus_vectorized(
            sem_hi, comp_hi, gate_semantic=gate_sem, alpha=prestige_alpha
        )
        if tier_d_pen_val > 0.0:
            tier_d_pen = np.fromiter(
                (tier_d_pen_val if t == "tier_d" else 0.0 for t in company_tiers),
                dtype=np.float64,
                count=n,
            )
        else:
            tier_d_pen = np.zeros(n, dtype=np.float64)
        score_lo = np.clip(score_lo + pb_lo - tier_d_pen, 0.0, 100.0)
        score_hi = np.clip(score_hi + pb_hi - tier_d_pen, 0.0, 100.0)

        confirmed_primary = (sem_all >= min_sem) & (role_scores >= 0.75) & (~is_contradictory)
        guaranteed_broader = (sem_all < min_sem) | is_contradictory | (
            (~confirmed_primary) if phrase_checked else np.zeros(n, dtype=bool)
        )

        score_lo = np.where(confirmed_primary, score_lo, np.minimum(score_lo, cap))
        score_hi = np.where(guaranteed_broader, np.minimum(score_hi, cap), score_hi)

        if feedback:
            pos_bonus = float(ranking_cfg.get("relevant_feedback_bonus", 5))
            neg_pen = float(ranking_cfg.get("not_relevant_feedback_penalty", 35))
            fb_vals = df["id"].map(feedback)
            fb_delta = np.where(
                (fb_vals == "relevant").to_numpy(dtype=bool, copy=False),
                pos_bonus,
                np.where(
                    (fb_vals == "not_relevant").to_numpy(dtype=bool, copy=False),
                    -neg_pen,
                    0.0,
                ),
            )
            score_lo = np.clip(score_lo + fb_delta, 0.0, 100.0)
            score_hi = np.clip(score_hi + fb_delta, 0.0, 100.0)

        urls = df["job_url"].tolist()
        companies_list = df["company"].tolist()
        keep_mask: np.ndarray | None = None

        if prioritize_primary_lane:
            primary_idx = np.flatnonzero(confirmed_primary)
            threshold = _nth_unique_threshold(
                primary_idx, score_lo, urls, titles, companies_list, top_n
            )
            if threshold is not None:
                keep_mask = (~guaranteed_broader) & (score_hi >= threshold - 1e-9)
        else:
            passing_idx = np.flatnonzero(sem_all >= min_sem)
            threshold = _nth_unique_threshold(
                passing_idx, score_lo, urls, titles, companies_list, top_n
            )
            if threshold is not None:
                keep_mask = score_hi >= threshold - 1e-9

        if keep_mask is not None and not keep_mask.all():
            keep_pos = np.flatnonzero(keep_mask)
            df = df.iloc[keep_pos].copy()
            role_scores = role_scores[keep_pos]
            matched_roles = [matched_roles[i] for i in keep_pos]
            role_methods = [role_methods[i] for i in keep_pos]
            company_tiers = [company_tiers[i] for i in keep_pos]
            effective_base_scores = effective_base_scores[keep_pos]
            effective_confs = [effective_confs[i] for i in keep_pos]
            effective_sources = [effective_sources[i] for i in keep_pos]
            effective_rationales = [effective_rationales[i] for i in keep_pos]
            loc_weights = loc_weights[keep_pos]
            recency_scores = recency_scores[keep_pos]
            is_contract = is_contract[keep_pos]
            titles = [titles[i] for i in keep_pos]
            descs = [descs[i] for i in keep_pos]

    # Finish target role evaluation (description scan ONLY on surviving candidates)
    if compiled_sigs:
        _upgrade_target_roles_with_description(
            descs if has_desc else None,
            role_scores,
            matched_roles,
            role_methods,
            compiled_sigs,
            desc_token_re,
        )
        df["target_role_score"] = role_scores
        df["matched_target_role"] = matched_roles
        df["role_match_method"] = role_methods
        df["match_lane"] = np.where(role_scores >= 0.75, "primary", "broader")
    else:
        df["target_role_score"] = 1.0
        df["match_lane"] = "primary"

    df["company_tier"] = company_tiers
    df["_effective_company_base_score"] = effective_base_scores
    df["company_reputation_confidence"] = effective_confs
    df["company_reputation_source"] = effective_sources
    df["company_reputation_rationale"] = effective_rationales
    df["location_weight"] = loc_weights
    df["recency_score"] = recency_scores
    df["is_contract"] = is_contract

    df = _compute_skill_evidence(df, cfg, resume_skills)
    df = _apply_semantic_gates(df, cfg)
    if df.empty:
        return pd.DataFrame(columns=["final_score"])

    # Vectorized bounded_skill_boost (mirrors domain/skill_boost.py)
    overlap = df["skill_overlap"].to_numpy(dtype=np.float64, copy=False)
    skill_boost = np.where(
        overlap > 0, np.minimum(1.0 + overlap * 0.02, 1.08), 1.0
    )
    df["semantic_score"] = (
        df["semantic_score"].to_numpy(dtype=np.float64, copy=False) * skill_boost
    )

    # Single-pass pre-compiled YoE + seniority scoring on surviving candidates
    user_yoe = cfg.get("experience", {}).get("max_yoe")
    req_mins, req_maxs, seniority_arr = _compute_seniority_and_yoe(
        df["title"].tolist(),
        df["description"].tolist() if "description" in df.columns else [None] * len(df),
        cfg,
        user_yoe,
    )
    df["required_yoe_min"] = req_mins
    df["required_yoe_max"] = req_maxs
    df["candidate_yoe"] = user_yoe
    df["seniority_score"] = seniority_arr

    df = _apply_additive_scoring(df, cfg)
    df = _apply_listing_quality(df, cfg)
    df = _apply_prestige_and_tier_d_adjustments(df, cfg)
    df = _apply_role_lane_cap(df, cfg)
    return df


async def _fetch_user_feedback(
    db: AsyncSession, user_id: str
) -> dict[Any, str]:
    try:
        uuid.UUID(str(user_id))
    except ValueError:
        return {}
    result = await db.execute(
        select(JobFeedback.job_id, JobFeedback.value).where(
            JobFeedback.user_id == user_id
        )
    )
    return dict(result.all())


def _apply_feedback_map(
    df: pd.DataFrame,
    feedback: dict[Any, str],
    cfg: dict,
) -> pd.DataFrame:
    if not feedback:
        df["feedback_value"] = None
        return df
    out = df
    out["feedback_value"] = out["id"].map(feedback)
    ranking = cfg.get("ranking", {})
    positive_bonus = float(ranking.get("relevant_feedback_bonus", 5))
    negative_penalty = float(ranking.get("not_relevant_feedback_penalty", 35))
    fb = out["feedback_value"]
    scores = out["final_score"].to_numpy(dtype=np.float64, copy=True)
    scores += np.where(
        (fb == "relevant").to_numpy(dtype=bool, copy=False), positive_bonus, 0.0
    )
    scores -= np.where(
        (fb == "not_relevant").to_numpy(dtype=bool, copy=False), negative_penalty, 0.0
    )
    out["final_score"] = np.clip(scores, 0.0, 100.0)
    return out


async def _apply_feedback_adjustments(
    df: pd.DataFrame,
    db: AsyncSession,
    user_id: str,
    cfg: dict,
) -> pd.DataFrame:
    feedback = await _fetch_user_feedback(db, user_id)
    return _apply_feedback_map(df, feedback, cfg)


def _finalize_top_n_and_explanations(
    df: pd.DataFrame,
    *,
    prioritize_primary_lane: bool,
    top_n: int = TOP_N,
) -> pd.DataFrame:
    """Sort, deduplicate to TOP_N, and build explanations ONLY for surviving top rows."""
    if df.empty:
        return pd.DataFrame(columns=["final_score"])

    ordered = _order_ranked_jobs(
        df, prioritize_primary_lane=prioritize_primary_lane
    ).drop(columns=["_match_lane_priority"], errors="ignore")

    # Single-pass O(top_n) deduplication in sorted order (job_url, exact, fuzzy)
    urls = ordered["job_url"].tolist()
    titles = ordered["title"].tolist()
    companies = ordered["company"].tolist()

    seen_urls: set[object] = set()
    seen_exact: set[object] = set()
    seen_fuzzy: set[object] = set()
    kept_positions: list[int] = []

    for pos, (url, title, company) in enumerate(zip(urls, titles, companies)):
        url_key = url if isinstance(url, str) else None
        if url_key in seen_urls:
            continue

        if isinstance(title, str) and isinstance(company, str):
            t_norm = title.strip().lower()
            c_norm = company.strip().lower()
            exact_key: str | None = f"{t_norm}|{c_norm}"
            fuzzy_title = _SENIORITY_SUFFIXES.sub("", t_norm).strip()
            fuzzy_key: str | None = f"{fuzzy_title}|{c_norm}"
        else:
            exact_key = None
            fuzzy_key = None

        if exact_key in seen_exact or fuzzy_key in seen_fuzzy:
            continue

        seen_urls.add(url_key)
        seen_exact.add(exact_key)
        seen_fuzzy.add(fuzzy_key)
        kept_positions.append(pos)
        if len(kept_positions) >= top_n:
            break

    top_df = ordered.iloc[kept_positions].reset_index(drop=True)
    top_df = top_df.drop(columns=["_effective_company_base_score"], errors="ignore")
    records = top_df.to_dict("records")
    top_df["explanation"] = [_build_explanation(rec) for rec in records]
    return top_df


def _run_scoring_pipeline_sync(
    df: pd.DataFrame,
    cfg: dict,
    resume_skills: list[str] | None,
    feedback: dict[Any, str],
    *,
    prioritize_primary_lane: bool,
    top_n: int = TOP_N,
) -> pd.DataFrame:
    ranking_cfg = cfg.get("ranking", {})
    min_sem = float(ranking_cfg.get("min_semantic_score", 0.20))
    rescue_sem = float(ranking_cfg.get("broader_match_semantic_score", 0.18))
    hard_floor = min(min_sem, rescue_sem)
    sem_arr = df["semantic_score"].to_numpy(dtype=np.float64, copy=False)
    viable = sem_arr >= hard_floor
    if not viable.any():
        return pd.DataFrame(columns=["final_score"])
    if not viable.all():
        df = df.loc[viable].copy()
        sem_arr = df["semantic_score"].to_numpy(dtype=np.float64, copy=False)

    # Stage-1 fast pre-prune: when viable pool exceeds max_results and at least
    # max_results candidates meet stage1_semantic_floor, prune < stage1_floor
    # before heavy regex/skill/YoE scoring (~2.6x faster on 15k corpora while
    # preserving 100% small-corpus recall).
    stage1_floor = float(ranking_cfg.get("stage1_semantic_floor", 0.0))
    if stage1_floor > hard_floor and len(df) > top_n:
        stage1_mask = sem_arr >= stage1_floor
        if not stage1_mask.all() and int(stage1_mask.sum()) >= top_n:
            df = df.loc[stage1_mask].copy()

    df = _score_candidates_sync(
        df,
        cfg,
        resume_skills,
        feedback=feedback,
        prioritize_primary_lane=prioritize_primary_lane,
        top_n=top_n,
    )
    if df.empty:
        return pd.DataFrame(columns=["final_score"])
    df = _apply_feedback_map(df, feedback, cfg)
    return _finalize_top_n_and_explanations(
        df,
        prioritize_primary_lane=prioritize_primary_lane,
        top_n=top_n,
    )


async def score_jobs_for_user(
    db: AsyncSession,
    user_id: str,
    resume_text: str,
    config_overrides: dict | None,
    distilled_text: str | None = None,
    resume_skills: list[str] | None = None,
    prioritize_primary_lane: bool = True,
    max_results: int | None = None,
    low_memory: bool | None = None,
) -> pd.DataFrame:
    ctx = build_context(user_id, resume_text, config_overrides)
    cfg = ctx.config

    if low_memory is None:
        try:
            from api.config import settings

            user_low_mem = (
                config_overrides.get("low_memory_mode")
                if isinstance(config_overrides, dict)
                else None
            )
            effective_low_memory = settings.is_low_memory_mode(user_low_mem)
        except Exception:
            effective_low_memory = False
    else:
        effective_low_memory = bool(low_memory)

    ranking_cfg = cfg.get("ranking", {})
    embedding_cfg = cfg.setdefault("embeddings", {})
    embedding_text_cfg = embedding_cfg.get("text", {})
    effective_top_n = _resolve_max_results(cfg, top_n=max_results)
    desc_max_chars = int(
        ranking_cfg.get(
            "description_max_chars",
            embedding_text_cfg.get("max_chars", 12_000),
        )
        or 12_000
    )
    if effective_low_memory:
        embedding_cfg["low_memory"] = True
        desc_max_chars = min(desc_max_chars, LOW_MEMORY_DESCRIPTION_MAX_CHARS)
        effective_top_n = min(effective_top_n, LOW_MEMORY_MAX_RESULTS)
    aliases = _configured_company_aliases(cfg)
    df = await load_jobs_dataframe(
        db,
        max_age_days=ranking_cfg.get("max_job_age_days"),
        description_max_chars=desc_max_chars,
        aliases=aliases,
    )
    if df.empty:
        return pd.DataFrame(columns=["final_score"])

    df = await asyncio.to_thread(_apply_pre_filters, df, cfg)
    if df.empty:
        return pd.DataFrame(columns=["final_score"])

    # Funnel Stage 2: fast candidate-independent vector dot-product BEFORE
    # heavy description regexes, role tokenization, skill classification, or YoE.
    df = await _compute_semantic_scores(
        df,
        cfg,
        db,
        resume_text,
        distilled_text=distilled_text,
    )

    # Lossless early exit before DB feedback lookup: jobs below min(min_sem, rescue_sem)
    # can never pass _apply_semantic_gates regardless of target_role_score or skill_overlap.
    min_sem = float(ranking_cfg.get("min_semantic_score", 0.20))
    rescue_sem = float(ranking_cfg.get("broader_match_semantic_score", 0.18))
    hard_floor = min(min_sem, rescue_sem)
    sem_arr = df["semantic_score"].to_numpy(dtype=np.float64, copy=False)
    if not (sem_arr >= hard_floor).any():
        return pd.DataFrame(columns=["final_score"])

    # Fetch user feedback (indexed by user_id; skips DB when non-UUID) so exact
    # branch-and-bound pruning accounts for feedback bonuses/penalties too.
    feedback = await _fetch_user_feedback(db, user_id)

    # Funnel Stage 3 & 4: viable/stage-1 pruning, exact branch-and-bound pruning,
    # role fit, skill evidence, YoE/seniority, vectorized additive scoring,
    # dedup to max_results, and explanations ONLY for surviving rows — all off
    # the asyncio event loop.
    return await asyncio.to_thread(
        _run_scoring_pipeline_sync,
        df,
        cfg,
        resume_skills,
        feedback,
        prioritize_primary_lane=prioritize_primary_lane,
        top_n=effective_top_n,
    )
