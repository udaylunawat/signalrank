import asyncio
import csv
import json
import math
import re
from datetime import datetime, timedelta, timezone
from io import StringIO
from typing import Any, Literal
from uuid import UUID

import numpy as np
from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import StreamingResponse
from sqlalchemy import and_, case, func, literal, literal_column, or_, select, text
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import load_only

import domain.embeddings as embeddings_domain
from api.config import settings
from api.database import get_db
from api.deps import get_current_user
from api.models import (
    CompanyReputation,
    Embedding,
    JobFeedback,
    JobRaw,
    JobResult,
    Profile,
    Run,
    User,
)
from api.routes.profile import extract_low_memory_mode
from api.url_utils import normalize_job_url
from batch.context import load_base_config
from domain.company import (
    DEFAULT_COMPANY_SCORE,
    CompanyScorer,
    resolve_effective_company_reputation,
)
from domain.embeddings import (
    build_job_embedding_text,
    embedding_model_cache_key,
    fingerprint_text,
)
from llm.company_reputation import canonicalize_company_name

router = APIRouter(prefix="/api/jobs", tags=["jobs"])

CANONICAL_TIERS: tuple[str, ...] = (
    "tier_s",
    "tier_a",
    "tier_b",
    "tier_c",
    "tier_d",
    "default",
)

_NON_DEFAULT_TIERS: frozenset[str] = frozenset(
    {"tier_s", "tier_a", "tier_b", "tier_c", "tier_d"}
)

_TIER_ALIASES: dict[str, tuple[str, ...]] = {
    "top": ("tier_s", "tier_a"),
    "s": ("tier_s",),
    "tier_s": ("tier_s",),
    "a": ("tier_a",),
    "tier_a": ("tier_a",),
    "b": ("tier_b",),
    "tier_b": ("tier_b",),
    "c": ("tier_c",),
    "tier_c": ("tier_c",),
    "d": ("tier_d",),
    "tier_d": ("tier_d",),
    "default": ("default",),
    "unknown": ("default",),
    "unrated": ("default",),
}

_DATE_RANGE_DELTAS: dict[str, timedelta] = {
    "24h": timedelta(hours=24),
    "7d": timedelta(days=7),
    "15d": timedelta(days=15),
    "30d": timedelta(days=30),
}

_FTS5_TOKEN_RE = re.compile(r"[a-z0-9]+")
_FTS5_MAX_TOKENS = 12
_RRF_K = 60.0
_RRF_SEMANTIC_FLOOR = 0.30
_RRF_LEXICAL_CANDIDATES = 200
_RRF_SEMANTIC_CANDIDATES = 300

_PG_WEIGHTED_TSVECTOR_SQL = (
    "(setweight(to_tsvector('english', coalesce(jobs_raw.title, '')), 'A') || "
    "setweight(to_tsvector('english', coalesce(jobs_raw.company, '')), 'B') || "
    "setweight(to_tsvector('english', coalesce(jobs_raw.location, '')), 'C') || "
    "setweight(to_tsvector('english', left(coalesce(jobs_raw.description, ''), 4000)), 'D'))"
)


def _sanitize_json_value(value: Any) -> Any:
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, dict):
        return {k: _sanitize_json_value(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_sanitize_json_value(v) for v in value]
    if isinstance(value, tuple):
        return tuple(_sanitize_json_value(v) for v in value)
    return value


CSV_COLUMNS = (
    "run_id",
    "run_completed_at",
    "job_id",
    "title",
    "company",
    "location",
    "source",
    "job_url",
    "date_posted",
    "description",
    "final_score",
    "semantic_score",
    "skills_score",
    "company_score",
    "seniority_score",
    "location_score",
    "recency_score",
    "company_tier",
    "company_reputation_confidence",
    "company_reputation_rationale",
    "score_explanation_json",
    "is_contract",
)


def _empty_tier_counts() -> dict[str, int]:
    return {tier: 0 for tier in CANONICAL_TIERS}


def _normalize_tier_label(raw_tier: str | None) -> str:
    if not raw_tier:
        return "default"
    cleaned = raw_tier.strip().lower()
    mapped = _TIER_ALIASES.get(cleaned)
    if mapped and len(mapped) == 1:
        return mapped[0]
    return "default"


def _parse_tiers_param(tiers: str | None) -> set[str] | None:
    if not tiers or not tiers.strip():
        return None
    tokens = [tok.strip().lower() for tok in tiers.split(",") if tok.strip()]
    if not tokens:
        return None
    if any(tok in {"any", "all"} for tok in tokens):
        return None
    parsed: set[str] = set()
    for tok in tokens:
        mapped = _TIER_ALIASES.get(tok)
        if mapped:
            parsed.update(mapped)
    return parsed


def _date_range_cutoff(date_range: str | None) -> datetime | None:
    if not date_range or date_range == "any":
        return None
    delta = _DATE_RANGE_DELTAS.get(date_range)
    if delta is None:
        return None
    return datetime.now(timezone.utc) - delta


def _get_company_scorer_and_aliases() -> tuple[CompanyScorer, dict[str, str]]:
    cfg = load_base_config()
    scorer = CompanyScorer(cfg)
    raw_aliases = cfg.get("company_scoring", {}).get("aliases", {})
    aliases = (
        {
            str(k): str(v)
            for k, v in raw_aliases.items()
            if isinstance(k, str) and isinstance(v, str)
        }
        if isinstance(raw_aliases, dict)
        else {}
    )
    return scorer, aliases


def _resolve_effective_company_reputation(
    company_name: str,
    ai_reputation: Any | None,
    scorer: CompanyScorer,
) -> dict[str, Any]:
    return resolve_effective_company_reputation(company_name, ai_reputation, scorer)


def _get_warm_embedding_engine() -> Any | None:
    """Return the already-loaded singleton EmbeddingEngine without triggering a cold load."""
    engine = getattr(embeddings_domain, "_ENGINE", None)
    if engine is not None and getattr(engine, "_initialized", False):
        return engine
    return None


def _build_fts5_query(
    raw_query: str | None,
    *,
    prefix: bool = True,
    operator: Literal["AND", "OR"] = "AND",
) -> str | None:
    """Build a sanitized SQLite FTS5 MATCH expression immune to syntax errors.

    Extracts strictly alphanumeric tokens and double-quotes every token so FTS5
    operators/punctuation (`+`, `-`, `*`, `"`, `(`, `)`, `:`, `/`, `AND`/`OR`/`NOT`/`NEAR`)
    never raise `OperationalError: fts5: syntax error`.
    """
    if not raw_query or not raw_query.strip():
        return None
    seen: set[str] = set()
    tokens: list[str] = []
    for tok in _FTS5_TOKEN_RE.findall(raw_query.lower()):
        if tok not in seen:
            seen.add(tok)
            tokens.append(tok)
            if len(tokens) >= _FTS5_MAX_TOKENS:
                break
    if not tokens:
        return None
    parts = [
        f'"{tok}"*' if (prefix and len(tok) >= 3) else f'"{tok}"' for tok in tokens
    ]
    joiner = " OR " if operator == "OR" else " "
    return joiner.join(parts)


def _build_ilike_filter(q: str | None) -> Any | None:
    if not q or not q.strip():
        return None
    cleaned = q.strip()
    pattern = f"%{cleaned}%"
    return or_(
        JobRaw.title.ilike(pattern),
        JobRaw.company.ilike(pattern),
        JobRaw.location.ilike(pattern),
        JobRaw.description.ilike(pattern),
    )


def _build_pg_weighted_fts_exprs(q: str) -> tuple[Any, Any]:
    cleaned = q.strip()
    pattern = f"%{cleaned}%"
    fts_match = or_(
        text(
            f"{_PG_WEIGHTED_TSVECTOR_SQL} @@ plainto_tsquery('english', :pg_q)"
        ).bindparams(pg_q=cleaned),
        JobRaw.title.ilike(pattern),
        JobRaw.company.ilike(pattern),
        JobRaw.location.ilike(pattern),
    )
    fts_rank = text(
        f"ts_rank_cd({_PG_WEIGHTED_TSVECTOR_SQL}, plainto_tsquery('english', :pg_rank_q))"
    ).bindparams(pg_rank_q=cleaned)
    return fts_match, fts_rank


def _build_text_filters(db: AsyncSession, q: str | None) -> tuple[Any, Any]:
    """Return (primary_fts_filter, ilike_fallback_filter) for the active DB dialect."""
    if not q or not q.strip():
        return None, None
    cleaned = q.strip()
    ilike_filter = _build_ilike_filter(cleaned)
    bind = db.get_bind()
    dialect = bind.dialect.name if bind is not None else ""
    if dialect == "postgresql":
        pg_fts_filter, _ = _build_pg_weighted_fts_exprs(cleaned)
        return pg_fts_filter, ilike_filter
    if dialect == "sqlite":
        fts_q = _build_fts5_query(cleaned, prefix=False)
        if fts_q:
            sqlite_fts_filter = text(
                "jobs_raw.rowid IN (SELECT rowid FROM jobs_raw_fts WHERE jobs_raw_fts MATCH :fts_q)"
            ).bindparams(fts_q=fts_q)
            return sqlite_fts_filter, ilike_filter
    return None, ilike_filter


def _candidate_canonical_keys(
    company: str | None,
    canonical_company: str | None,
    scorer: CompanyScorer,
    aliases: dict[str, str],
) -> tuple[str, ...]:
    keys: list[str] = []
    if canonical_company and canonical_company.strip():
        keys.append(canonical_company.strip().lower())
    if company and company.strip():
        canon_llm = canonicalize_company_name(company, aliases=aliases)
        if canon_llm and canon_llm not in keys:
            keys.append(canon_llm)
        scorer_canon_fn = getattr(scorer, "canonical", None) or getattr(
            scorer, "_canonical", None
        )
        if callable(scorer_canon_fn):
            canon_scorer = str(scorer_canon_fn(company) or "").strip().lower()
            if canon_scorer and canon_scorer not in keys:
                keys.append(canon_scorer)
        raw_lower = company.strip().lower()
        if raw_lower not in keys:
            keys.append(raw_lower)
    return tuple(keys)


def _lookup_ai_reputation(
    company: str | None,
    canonical_company: str | None,
    reputation_by_canonical: dict[str, CompanyReputation],
    scorer: CompanyScorer,
    aliases: dict[str, str],
) -> CompanyReputation | None:
    for key in _candidate_canonical_keys(company, canonical_company, scorer, aliases):
        rep = reputation_by_canonical.get(key)
        if rep is not None:
            return rep
    return None


async def _load_active_company_reputations(
    db: AsyncSession,
    candidate_keys: set[str] | None = None,
) -> dict[str, CompanyReputation]:
    stmt = select(CompanyReputation).where(
        or_(
            CompanyReputation.manual_override.is_(True),
            CompanyReputation.assessment_status == "assessed",
        )
    )
    if candidate_keys is not None and 0 < len(candidate_keys) <= 500:
        stmt = stmt.where(CompanyReputation.canonical_name.in_(candidate_keys))
    rows = (await db.execute(stmt)).scalars().all()
    return {row.canonical_name.strip().lower(): row for row in rows if row.canonical_name}


async def _latest_completed_run(
    db: AsyncSession, user_id: str, run_id: str | None = None
) -> Run | None:
    phase_col = getattr(Run, "phase", None)
    ready_filter = (
        or_(
            Run.status.in_(("success", "partial")),
            phase_col.in_(("phase1_ready", "phase2_enriching")),
        )
        if phase_col is not None
        else Run.status.in_(("success", "partial"))
    )
    stmt = select(Run).where(Run.user_id == user_id)
    if run_id:
        stmt = stmt.where(Run.id == run_id)
    else:
        stmt = stmt.where(ready_filter).order_by(
            func.coalesce(Run.finished_at, Run.started_at).desc()
        )
    result = await db.execute(stmt.limit(1))
    return result.scalar_one_or_none()


def _job_payload(
    result: JobResult | None,
    job: JobRaw,
    feedback: dict[str, str | None] | None,
    *,
    include_description: bool = False,
    company_reputation: dict[str, Any] | None = None,
) -> dict[str, Any]:
    if result is None:
        resolved = company_reputation or {
            "company_tier": "default",
            "company_score": DEFAULT_COMPANY_SCORE,
            "confidence": 0.0,
            "source": "default",
            "rationale": None,
        }
        payload: dict[str, Any] = {
            "id": job.id,
            "job_url": normalize_job_url(job.job_url),
            "title": job.title,
            "company": job.company,
            "location": job.location,
            "site": job.site,
            "date_posted": str(job.date_posted) if job.date_posted else None,
            "final_score": None,
            "semantic_score": None,
            "skills_score": None,
            "company_score": resolved.get("company_score"),
            "seniority_score": None,
            "location_score": None,
            "recency_score": None,
            "company_tier": resolved.get("company_tier", "default"),
            "company_reputation_confidence": resolved.get("confidence"),
            "company_reputation_rationale": resolved.get("rationale"),
            "company_reputation_source": resolved.get("source", "default"),
            "explanation": None,
            "is_contract": None,
            "feedback": feedback,
        }
    else:
        resolved_source = (
            company_reputation.get("source") if company_reputation is not None else None
        )
        resolved_tier = (
            company_reputation.get("company_tier")
            if company_reputation is not None
            else None
        )
        has_authoritative_reputation = company_reputation is not None and (
            resolved_source == "manual_override"
            or (
                resolved_tier in _NON_DEFAULT_TIERS
                and resolved_source in ("curated_baseline", "ai_assessed")
            )
        )
        stored_tier = result.company_tier
        stored_is_explicit = bool(stored_tier and stored_tier != "default")

        if has_authoritative_reputation:
            assert company_reputation is not None
            effective_tier = resolved_tier
            effective_score = company_reputation.get("company_score")
            effective_conf = company_reputation.get("confidence")
            effective_rationale = (
                company_reputation.get("rationale")
                or result.company_reputation_rationale
            )
            effective_source = resolved_source
        elif stored_is_explicit:
            effective_tier = stored_tier
            effective_score = (
                result.company_score
                if result.company_score is not None
                else (company_reputation or {}).get("company_score")
            )
            effective_conf = result.company_reputation_confidence
            effective_rationale = result.company_reputation_rationale
            if resolved_source is not None:
                effective_source = resolved_source
            elif result.company_reputation_confidence is not None:
                effective_source = "ai_assessed"
            else:
                effective_source = "default"
        else:
            effective_tier = (
                stored_tier
                if stored_tier is not None
                else (resolved_tier if company_reputation is not None else None)
            )
            effective_score = (
                result.company_score
                if result.company_score is not None
                else (company_reputation or {}).get("company_score")
            )
            effective_conf = result.company_reputation_confidence
            effective_rationale = result.company_reputation_rationale
            effective_source = (
                company_reputation.get("source", "default")
                if company_reputation is not None
                else None
            )

        payload = {
            "id": job.id,
            "job_url": normalize_job_url(job.job_url),
            "title": job.title,
            "company": job.company,
            "location": job.location,
            "site": job.site,
            "date_posted": str(job.date_posted) if job.date_posted else None,
            "final_score": result.final_score,
            "semantic_score": result.semantic_score,
            "skills_score": result.skills_score,
            "company_score": effective_score,
            "seniority_score": result.seniority_score,
            "location_score": result.location_score,
            "recency_score": result.recency_score,
            "company_tier": effective_tier,
            "company_reputation_confidence": effective_conf,
            "company_reputation_rationale": effective_rationale,
            "company_reputation_source": effective_source,
            "explanation": result.explanation,
            "is_contract": result.is_contract,
            "feedback": feedback,
        }
    if include_description:
        payload["description"] = job.description
    return payload


def _safe_csv_value(value: Any) -> Any:
    if value is None:
        return ""
    if isinstance(value, str) and value.startswith(("=", "+", "-", "@")):
        return f"'{value}"
    return value


def _csv_line(values: Any, *, bom: bool = False) -> str:
    output = StringIO(newline="")
    csv.writer(output).writerow(_safe_csv_value(value) for value in values)
    return ("\ufeff" if bom else "") + output.getvalue()


def _build_company_in_filter(
    matching_companies: list[str],
    non_matching_companies: list[str],
    null_company_matches: bool,
):
    if len(matching_companies) <= len(non_matching_companies):
        if matching_companies and null_company_matches:
            return or_(JobRaw.company.in_(matching_companies), JobRaw.company.is_(None))
        if matching_companies:
            return JobRaw.company.in_(matching_companies)
        if null_company_matches:
            return JobRaw.company.is_(None)
        return literal(False)

    if non_matching_companies and null_company_matches:
        return or_(
            JobRaw.company.is_(None), JobRaw.company.notin_(non_matching_companies)
        )
    if non_matching_companies:
        return and_(
            JobRaw.company.is_not(None),
            JobRaw.company.notin_(non_matching_companies),
        )
    if null_company_matches:
        return literal(True)
    return JobRaw.company.is_not(None)


def _build_tier_company_filter(
    selected_tiers: set[str],
    resolved_by_company: dict[str, dict[str, Any]],
):
    matching_companies: list[str] = []
    non_matching_companies: list[str] = []
    for comp, rep in resolved_by_company.items():
        eff_tier = _normalize_tier_label(rep.get("company_tier"))
        if eff_tier in selected_tiers:
            matching_companies.append(comp)
        else:
            non_matching_companies.append(comp)
    null_matches = "default" in selected_tiers
    return _build_company_in_filter(
        matching_companies, non_matching_companies, null_matches
    )


def _build_non_default_score_whens(
    resolved_by_company: dict[str, dict[str, Any]],
) -> list[tuple[Any, float]]:
    companies_by_score: dict[float, list[str]] = {}
    for company, rep in resolved_by_company.items():
        if not company:
            continue
        if (
            rep.get("company_tier") in _NON_DEFAULT_TIERS
            or rep.get("source") == "manual_override"
        ):
            score = float(rep.get("company_score", DEFAULT_COMPANY_SCORE))
            companies_by_score.setdefault(score, []).append(company)
    whens: list[tuple[Any, float]] = []
    for score in sorted(companies_by_score.keys(), reverse=True):
        whens.append((JobRaw.company.in_(companies_by_score[score]), score))
    return whens


async def _resolve_catalog_companies(
    db: AsyncSession,
    reputation_by_canonical: dict[str, CompanyReputation],
    scorer: CompanyScorer,
    aliases: dict[str, str],
) -> tuple[dict[str, dict[str, Any]], dict[str, int]]:
    tier_counts = _empty_tier_counts()
    resolved_by_company: dict[str, dict[str, Any]] = {}
    company_groups = (
        await db.execute(
            select(JobRaw.company, JobRaw.canonical_company, func.count())
            .where(JobRaw.active.is_(True))
            .group_by(JobRaw.company, JobRaw.canonical_company)
        )
    ).all()

    for raw_company, canon_company, cnt in company_groups:
        ai_rep = _lookup_ai_reputation(
            raw_company, canon_company, reputation_by_canonical, scorer, aliases
        )
        resolved = _resolve_effective_company_reputation(
            raw_company or "", ai_rep, scorer
        )
        eff_tier = _normalize_tier_label(resolved.get("company_tier"))
        tier_counts[eff_tier] = tier_counts.get(eff_tier, 0) + int(cnt)
        if raw_company is not None:
            existing = resolved_by_company.get(raw_company)
            if existing is None or (
                existing.get("company_tier") == "default"
                and eff_tier in _NON_DEFAULT_TIERS
            ):
                resolved_by_company[raw_company] = resolved
    return resolved_by_company, tier_counts


async def _count_filtered_catalog(
    db: AsyncSession,
    *,
    dialect: str,
    q: str | None,
    source: str | None,
    location: str | None,
    cutoff: datetime | None,
    selected_tiers: set[str] | None,
    catalog_resolved_by_company: dict[str, dict[str, Any]] | None,
) -> int:
    filters: list[Any] = [JobRaw.active.is_(True)]
    if source and source.strip():
        filters.append(func.lower(JobRaw.site) == source.strip().lower())
    if location and location.strip():
        filters.append(JobRaw.location.ilike(f"%{location.strip()}%"))
    if cutoff is not None:
        filters.append(JobRaw.date_posted.is_not(None))
        filters.append(JobRaw.date_posted >= cutoff)
    if selected_tiers is not None and catalog_resolved_by_company is not None:
        filters.append(
            _build_tier_company_filter(selected_tiers, catalog_resolved_by_company)
        )

    cleaned_q = q.strip() if q and q.strip() else None
    if not cleaned_q:
        res = await db.execute(select(func.count()).select_from(JobRaw).where(*filters))
        return int(res.scalar() or 0)

    ilike_filter = _build_ilike_filter(cleaned_q)
    if dialect == "sqlite":
        fts_q = _build_fts5_query(cleaned_q, prefix=(cutoff is None))
        if fts_q:
            try:
                fts_filter = text(
                    "jobs_raw.rowid IN (SELECT rowid FROM jobs_raw_fts WHERE jobs_raw_fts MATCH :fts_q)"
                ).bindparams(fts_q=fts_q)
                cnt = int(
                    (
                        await db.execute(
                            select(func.count())
                            .select_from(JobRaw)
                            .where(*filters, fts_filter)
                        )
                    ).scalar()
                    or 0
                )
                if cnt > 0:
                    return cnt
            except Exception:
                pass
    elif dialect == "postgresql":
        pg_fts_filter, _ = _build_pg_weighted_fts_exprs(cleaned_q)
        try:
            cnt = int(
                (
                    await db.execute(
                        select(func.count())
                        .select_from(JobRaw)
                        .where(*filters, pg_fts_filter)
                    )
                ).scalar()
                or 0
            )
            if cnt > 0:
                return cnt
        except Exception:
            await db.rollback()

    res = await db.execute(
        select(func.count()).select_from(JobRaw).where(*filters, ilike_filter)
    )
    return int(res.scalar() or 0)


async def _try_hybrid_rrf_catalog_search(
    db: AsyncSession,
    *,
    dialect: str,
    cleaned_q: str,
    base_filters: list[Any],
    cutoff: datetime | None,
    run: Run | None,
    user_id: str,
    resolved_by_company: dict[str, dict[str, Any]],
    page: int,
    limit: int,
    job_result_cols: Any,
    job_raw_cols: Any,
) -> tuple[int, list[Any]] | None:
    """Opportunistic S4 Hybrid FTS5 + MiniLM Vector RRF for catalog queries.

    Only runs when an EmbeddingEngine is already warm in memory AND pre-computed
    embeddings exist in the database. Fixes both Audit #42 pitfalls:
      1. Never caps `total` at 200 (uses full lexical count + distinct semantic additions).
      2. Uses exact-stem `rowid IN` when `date_range` is active (no 686ms wildcard spike).
    Returns None to fall back cleanly to S3 FTS5 / PG FTS when unavailable or on deep pages.
    """
    warm_engine = _get_warm_embedding_engine()
    if warm_engine is None:
        return None

    offset = (page - 1) * limit
    if offset >= (_RRF_LEXICAL_CANDIDATES + _RRF_SEMANTIC_CANDIDATES):
        return None

    cfg = load_base_config()
    cfg_fp = embedding_model_cache_key(cfg)

    has_cached_emb = (
        await db.execute(
            select(Embedding.id).where(Embedding.cfg_fp == cfg_fp).limit(1)
        )
    ).first() is not None
    has_raw_emb = False
    if not has_cached_emb:
        has_raw_emb = (
            await db.execute(
                select(JobRaw.id)
                .where(JobRaw.active.is_(True), JobRaw.embedding.is_not(None))
                .limit(1)
            )
        ).first() is not None
        if not has_raw_emb:
            return None

    # Embed query off the event loop using the already-warm singleton engine
    try:
        q_vecs = await asyncio.to_thread(warm_engine.embed, [cleaned_q])
        if q_vecs is None or len(q_vecs) == 0:
            return None
        q_vec = np.asarray(q_vecs[0], dtype=np.float32)
        q_norm = float(np.linalg.norm(q_vec))
        if not math.isfinite(q_norm) or q_norm <= 1e-12:
            return None
        q_vec = q_vec / q_norm
    except Exception:
        return None

    # 1) Lexical retrieval + full exact lexical count (never capped at 200!)
    lex_ranks: dict[str, int] = {}
    lex_total = 0
    use_exact_stem = cutoff is not None

    if dialect == "sqlite":
        fts_and = _build_fts5_query(cleaned_q, prefix=(not use_exact_stem), operator="AND")
        if fts_and:
            try:
                if use_exact_stem:
                    # Audit #42 pitfall #2 fix: exact-stem rowid IN lets date_posted index filter first
                    fts_in = text(
                        "jobs_raw.rowid IN (SELECT rowid FROM jobs_raw_fts WHERE jobs_raw_fts MATCH :fts_q)"
                    ).bindparams(fts_q=fts_and)
                    cnt_stmt = select(func.count()).select_from(JobRaw)
                    if run is not None:
                        cnt_stmt = cnt_stmt.outerjoin(
                            JobResult,
                            and_(
                                JobResult.job_id == JobRaw.id,
                                JobResult.run_id == run.id,
                                JobResult.user_id == user_id,
                            ),
                        )
                    else:
                        cnt_stmt = cnt_stmt.outerjoin(JobResult, literal(False))
                    lex_total = int(
                        (await db.execute(cnt_stmt.where(*base_filters, fts_in))).scalar()
                        or 0
                    )
                    lex_stmt = select(JobRaw.id).select_from(JobRaw)
                    if run is not None:
                        lex_stmt = lex_stmt.outerjoin(
                            JobResult,
                            and_(
                                JobResult.job_id == JobRaw.id,
                                JobResult.run_id == run.id,
                                JobResult.user_id == user_id,
                            ),
                        )
                    else:
                        lex_stmt = lex_stmt.outerjoin(JobResult, literal(False))
                    lex_ids = [
                        str(r[0])
                        for r in (
                            await db.execute(
                                lex_stmt.where(*base_filters, fts_in)
                                .order_by(JobRaw.date_posted.desc().nullslast())
                                .limit(_RRF_LEXICAL_CANDIDATES)
                            )
                        ).all()
                    ]
                else:
                    fts_cte = (
                        select(
                            literal_column("rowid").label("fts_rowid"),
                            literal_column(
                                "bm25(jobs_raw_fts, 4.0, 3.0, 1.5, 1.0)"
                            ).label("bm25_score"),
                        )
                        .select_from(text("jobs_raw_fts"))
                        .where(text("jobs_raw_fts MATCH :fts_q").bindparams(fts_q=fts_and))
                        .cte("rrf_fts")
                    )
                    cnt_stmt = (
                        select(func.count())
                        .select_from(JobRaw)
                        .join(fts_cte, text("jobs_raw.rowid = rrf_fts.fts_rowid"))
                    )
                    lex_stmt = (
                        select(JobRaw.id)
                        .select_from(JobRaw)
                        .join(fts_cte, text("jobs_raw.rowid = rrf_fts.fts_rowid"))
                    )
                    if run is not None:
                        join_cond = and_(
                            JobResult.job_id == JobRaw.id,
                            JobResult.run_id == run.id,
                            JobResult.user_id == user_id,
                        )
                        cnt_stmt = cnt_stmt.outerjoin(JobResult, join_cond)
                        lex_stmt = lex_stmt.outerjoin(JobResult, join_cond)
                    else:
                        cnt_stmt = cnt_stmt.outerjoin(JobResult, literal(False))
                        lex_stmt = lex_stmt.outerjoin(JobResult, literal(False))
                    lex_total = int(
                        (await db.execute(cnt_stmt.where(*base_filters))).scalar() or 0
                    )
                    lex_ids = [
                        str(r[0])
                        for r in (
                            await db.execute(
                                lex_stmt.where(*base_filters)
                                .order_by(fts_cte.c.bm25_score.asc())
                                .limit(_RRF_LEXICAL_CANDIDATES)
                            )
                        ).all()
                    ]

                for rank_pos, jid in enumerate(lex_ids, start=1):
                    lex_ranks[jid] = rank_pos

                # Relax to OR if strict AND returned sparse hits (< 20)
                if len(lex_ranks) < 20:
                    fts_or = _build_fts5_query(
                        cleaned_q, prefix=(not use_exact_stem), operator="OR"
                    )
                    if fts_or and fts_or != fts_and:
                        or_in = text(
                            "jobs_raw.rowid IN (SELECT rowid FROM jobs_raw_fts WHERE jobs_raw_fts MATCH :fts_or)"
                        ).bindparams(fts_or=fts_or)
                        or_stmt = select(JobRaw.id).select_from(JobRaw)
                        if run is not None:
                            or_stmt = or_stmt.outerjoin(
                                JobResult,
                                and_(
                                    JobResult.job_id == JobRaw.id,
                                    JobResult.run_id == run.id,
                                    JobResult.user_id == user_id,
                                ),
                            )
                        else:
                            or_stmt = or_stmt.outerjoin(JobResult, literal(False))
                        or_ids = [
                            str(r[0])
                            for r in (
                                await db.execute(
                                    or_stmt.where(*base_filters, or_in).limit(
                                        _RRF_LEXICAL_CANDIDATES
                                    )
                                )
                            ).all()
                        ]
                        next_rank = len(lex_ranks) + 1
                        for jid in or_ids:
                            if jid not in lex_ranks:
                                lex_ranks[jid] = next_rank
                                next_rank += 1
                                if len(lex_ranks) >= _RRF_LEXICAL_CANDIDATES:
                                    break
            except Exception:
                return None
    elif dialect == "postgresql":
        pg_fts_filter, pg_fts_rank = _build_pg_weighted_fts_exprs(cleaned_q)
        try:
            cnt_stmt = select(func.count()).select_from(JobRaw)
            lex_stmt = select(JobRaw.id).select_from(JobRaw)
            if run is not None:
                join_cond = and_(
                    JobResult.job_id == JobRaw.id,
                    JobResult.run_id == run.id,
                    JobResult.user_id == user_id,
                )
                cnt_stmt = cnt_stmt.outerjoin(JobResult, join_cond)
                lex_stmt = lex_stmt.outerjoin(JobResult, join_cond)
            else:
                cnt_stmt = cnt_stmt.outerjoin(JobResult, literal(False))
                lex_stmt = lex_stmt.outerjoin(JobResult, literal(False))
            lex_total = int(
                (await db.execute(cnt_stmt.where(*base_filters, pg_fts_filter))).scalar()
                or 0
            )
            lex_ids = [
                str(r[0])
                for r in (
                    await db.execute(
                        lex_stmt.where(*base_filters, pg_fts_filter)
                        .order_by(pg_fts_rank.desc())
                        .limit(_RRF_LEXICAL_CANDIDATES)
                    )
                ).all()
            ]
            for rank_pos, jid in enumerate(lex_ids, start=1):
                lex_ranks[jid] = rank_pos
        except Exception:
            await db.rollback()
            return None
    else:
        return None

    # 2) Load pre-computed vectors for active filtered catalog jobs
    cand_stmt = select(
        JobRaw.id,
        JobRaw.title,
        JobRaw.description,
        JobRaw.company,
        JobRaw.embedding,
        JobResult.final_score,
    ).select_from(JobRaw)
    if run is not None:
        cand_stmt = cand_stmt.outerjoin(
            JobResult,
            and_(
                JobResult.job_id == JobRaw.id,
                JobResult.run_id == run.id,
                JobResult.user_id == user_id,
            ),
        )
    else:
        cand_stmt = cand_stmt.outerjoin(JobResult, literal(False))

    cand_rows = (await db.execute(cand_stmt.where(*base_filters))).all()
    if not cand_rows:
        return 0, []

    emb_by_fp: dict[str, list[float]] = {}
    if has_cached_emb:
        emb_rows = (
            await db.execute(
                select(Embedding.text_fp, Embedding.vector).where(
                    Embedding.cfg_fp == cfg_fp
                )
            )
        ).all()
        emb_by_fp = {fp: vec for fp, vec in emb_rows if vec is not None}

    vec_job_ids: list[str] = []
    vec_list: list[list[float]] = []
    company_by_id: dict[str, str | None] = {}
    final_score_by_id: dict[str, float | None] = {}

    for jid_val, title, desc, comp, raw_vec, f_score in cand_rows:
        jid_str = str(jid_val)
        company_by_id[jid_str] = comp
        final_score_by_id[jid_str] = (
            float(f_score) if f_score is not None and math.isfinite(float(f_score)) else None
        )
        vec = None
        if emb_by_fp:
            fp = fingerprint_text(
                build_job_embedding_text(
                    title=title or "", description=desc or "", cfg=cfg
                )
            )
            vec = emb_by_fp.get(fp)
        if vec is None and raw_vec is not None:
            vec = raw_vec
        if vec is not None and len(vec) == q_vec.shape[0]:
            vec_job_ids.append(jid_str)
            vec_list.append(vec)

    if not vec_list:
        return None

    mat = np.asarray(vec_list, dtype=np.float32)
    norms = np.linalg.norm(mat, axis=1, keepdims=True)
    mat = mat / np.maximum(norms, 1e-12)
    sims = mat @ q_vec

    sem_indices = np.flatnonzero(sims >= _RRF_SEMANTIC_FLOOR)
    sem_hit_ids = {vec_job_ids[int(i)] for i in sem_indices.tolist()}

    if sem_indices.size > _RRF_SEMANTIC_CANDIDATES:
        part = np.argpartition(sims[sem_indices], -_RRF_SEMANTIC_CANDIDATES)[
            -_RRF_SEMANTIC_CANDIDATES :
        ]
        top_sem = sem_indices[part]
        top_sem = top_sem[np.argsort(-sims[top_sem])]
    else:
        top_sem = sem_indices[np.argsort(-sims[sem_indices])]

    sem_ranks = {
        vec_job_ids[int(idx)]: rank for rank, idx in enumerate(top_sem.tolist(), start=1)
    }

    fused_ids = set(lex_ranks.keys()) | set(sem_ranks.keys())
    if not fused_ids:
        return 0, []

    # Audit #42 pitfall #1 fix: never under-report total by capping at 200 lexical hits
    # and never double-count hits outside the top-200 lexical slice.
    total = min(len(cand_rows), max(lex_total, len(sem_hit_ids | set(lex_ranks.keys()))))

    scored: list[tuple[int, float, float, str]] = []
    for jid_str in fused_ids:
        rrf = 0.0
        if jid_str in lex_ranks:
            rrf += 0.55 / (_RRF_K + lex_ranks[jid_str])
        if jid_str in sem_ranks:
            rrf += 0.45 / (_RRF_K + sem_ranks[jid_str])
        comp = company_by_id.get(jid_str)
        comp_score = float(
            (resolved_by_company.get(comp) or {}).get(
                "company_score", DEFAULT_COMPANY_SCORE
            )
            if comp
            else DEFAULT_COMPANY_SCORE
        )
        tier_boost = 0.0025 * ((comp_score - DEFAULT_COMPANY_SCORE) / 60.0)
        f_score = final_score_by_id.get(jid_str)
        has_score = 1 if f_score is not None else 0
        scored.append((has_score, f_score or 0.0, rrf + tier_boost, jid_str))

    scored.sort(key=lambda item: (item[0], item[1], item[2]), reverse=True)
    page_ids = [item[3] for item in scored[offset : offset + limit]]
    if not page_ids:
        return total, []

    # Hydrate full rows preserving exact RRF ordering
    hydrate_stmt = select(
        JobResult,
        JobRaw,
        JobFeedback.value,
        JobFeedback.reason,
        literal(total).label("total_count"),
    ).select_from(JobRaw)
    if run is not None:
        hydrate_stmt = hydrate_stmt.outerjoin(
            JobResult,
            and_(
                JobResult.job_id == JobRaw.id,
                JobResult.run_id == run.id,
                JobResult.user_id == user_id,
            ),
        )
    else:
        hydrate_stmt = hydrate_stmt.outerjoin(JobResult, literal(False))
    hydrate_stmt = (
        hydrate_stmt.outerjoin(
            JobFeedback,
            and_(
                JobFeedback.job_id == JobRaw.id,
                JobFeedback.user_id == user_id,
            ),
        )
        .options(job_result_cols, job_raw_cols)
        .where(JobRaw.id.in_(page_ids))
    )
    fetched = (await db.execute(hydrate_stmt)).all()
    by_id = {str(row[1].id): row for row in fetched}
    ordered_rows = [by_id[jid] for jid in page_ids if jid in by_id]
    return total, ordered_rows


@router.get("")
async def list_jobs(
    page: int = Query(1, ge=1),
    limit: int = Query(50, ge=1, le=200),
    q: str | None = Query(None, max_length=200),
    min_score: float | None = Query(None, ge=0, le=100),
    source: str | None = Query(None, max_length=100),
    location: str | None = Query(None, max_length=200),
    tiers: str | None = Query(None, max_length=200),
    date_range: Literal["24h", "7d", "15d", "30d", "any"] = Query("any"),
    sort: Literal["match", "top_companies", "newest", "company"] = Query("match"),
    scope: Literal["matches", "catalog"] = Query("matches"),
    run_id: str | None = Query(None, max_length=64),
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    bind = db.get_bind()
    dialect = bind.dialect.name if bind is not None else ""

    run = await _latest_completed_run(db, current_user.id, run_id=run_id)
    catalog_total = int(
        (
            await db.execute(
                select(func.count()).select_from(JobRaw).where(JobRaw.active.is_(True))
            )
        ).scalar()
        or 0
    )

    if run is not None:
        matches_total = int(
            (
                await db.execute(
                    select(func.count())
                    .select_from(JobResult)
                    .where(
                        JobResult.run_id == run.id,
                        JobResult.user_id == current_user.id,
                    )
                )
            ).scalar()
            or 0
        )
    else:
        matches_total = 0

    cleaned_q = q.strip() if q and q.strip() else None
    selected_tiers = _parse_tiers_param(tiers)
    cutoff = _date_range_cutoff(date_range)
    has_catalog_filter = bool(
        cleaned_q
        or (selected_tiers is not None)
        or (source and source.strip())
        or (location and location.strip())
        or (cutoff is not None)
    )

    scorer, aliases = _get_company_scorer_and_aliases()
    reputation_by_canonical = await _load_active_company_reputations(db)

    if scope == "matches" and not run:
        catalog_filtered_total = catalog_total
        if has_catalog_filter:
            cat_resolved = None
            if selected_tiers is not None:
                cat_resolved, _ = await _resolve_catalog_companies(
                    db, reputation_by_canonical, scorer, aliases
                )
            catalog_filtered_total = await _count_filtered_catalog(
                db,
                dialect=dialect,
                q=cleaned_q,
                source=source,
                location=location,
                cutoff=cutoff,
                selected_tiers=selected_tiers,
                catalog_resolved_by_company=cat_resolved,
            )
        return _sanitize_json_value(
            {
                "jobs": [],
                "total": 0,
                "page": page,
                "limit": limit,
                "scope": scope,
                "run_id": None,
                "completed_at": None,
                "strong_count": 0,
                "matches_total": 0,
                "catalog_total": catalog_total,
                "catalog_filtered_total": catalog_filtered_total,
                "search_mode": None,
                "tier_counts": _empty_tier_counts(),
                "source_counts": {},
            }
        )

    # Resolve distinct companies and facets for the requested scope
    tier_counts = _empty_tier_counts()
    resolved_by_company: dict[str, dict[str, Any]] = {}
    catalog_resolved_by_company: dict[str, dict[str, Any]] | None = None

    if scope == "catalog":
        resolved_by_company, tier_counts = await _resolve_catalog_companies(
            db, reputation_by_canonical, scorer, aliases
        )
        catalog_resolved_by_company = resolved_by_company

        sources_rows = (
            await db.execute(
                select(JobRaw.site, func.count())
                .where(JobRaw.active.is_(True))
                .group_by(JobRaw.site)
            )
        ).all()
        source_counts = {
            str(site or "unknown"): int(cnt) for site, cnt in sources_rows
        }
    else:
        assert run is not None
        company_groups = (
            await db.execute(
                select(
                    JobResult.company_tier,
                    JobRaw.company,
                    JobRaw.canonical_company,
                    func.count(),
                )
                .select_from(JobResult)
                .join(JobRaw, JobResult.job_id == JobRaw.id)
                .where(
                    JobResult.run_id == run.id,
                    JobResult.user_id == current_user.id,
                )
                .group_by(
                    JobResult.company_tier, JobRaw.company, JobRaw.canonical_company
                )
            )
        ).all()

        for stored_tier, raw_company, canon_company, cnt in company_groups:
            ai_rep = _lookup_ai_reputation(
                raw_company, canon_company, reputation_by_canonical, scorer, aliases
            )
            resolved = _resolve_effective_company_reputation(
                raw_company or "", ai_rep, scorer
            )
            if raw_company is not None:
                existing = resolved_by_company.get(raw_company)
                if existing is None or (
                    existing.get("company_tier") == "default"
                    and resolved.get("company_tier") in _NON_DEFAULT_TIERS
                ):
                    resolved_by_company[raw_company] = resolved

            resolved_tier = _normalize_tier_label(resolved.get("company_tier"))
            resolved_source = resolved.get("source")
            if resolved_source == "manual_override" or (
                resolved_tier in _NON_DEFAULT_TIERS
                and resolved_source in ("curated_baseline", "ai_assessed")
            ):
                eff_tier = resolved_tier
            elif stored_tier and stored_tier != "default":
                eff_tier = _normalize_tier_label(stored_tier)
            else:
                eff_tier = resolved_tier
            tier_counts[eff_tier] = tier_counts.get(eff_tier, 0) + int(cnt)

        source_counts = getattr(run, "source_counts_json", None)
        if source_counts is None:
            sources_result = await db.execute(
                select(JobRaw.site, func.count())
                .select_from(JobResult)
                .join(JobRaw, JobResult.job_id == JobRaw.id)
                .where(JobResult.run_id == run.id, JobResult.user_id == current_user.id)
                .group_by(JobRaw.site)
            )
            source_counts = {
                str(site or "unknown"): int(count)
                for site, count in sources_result.all()
            }

    strong_count = 0
    if run is not None:
        cached_strong = getattr(run, "strong_count", None)
        if cached_strong is None:
            strong_result = await db.execute(
                select(func.count()).where(
                    JobResult.run_id == run.id,
                    JobResult.user_id == current_user.id,
                    JobResult.final_score >= 70,
                )
            )
            strong_count = int(strong_result.scalar() or 0)
        else:
            strong_count = int(cached_strong)

    # Build filters
    base_filters: list[Any] = []
    if scope == "catalog":
        base_filters.append(JobRaw.active.is_(True))
    else:
        assert run is not None
        base_filters.extend(
            [
                JobResult.run_id == run.id,
                JobResult.user_id == current_user.id,
            ]
        )

    if min_score is not None:
        base_filters.append(JobResult.final_score >= min_score)
    if source and source.strip():
        base_filters.append(func.lower(JobRaw.site) == source.strip().lower())
    if location and location.strip():
        base_filters.append(JobRaw.location.ilike(f"%{location.strip()}%"))
    if cutoff is not None:
        base_filters.append(JobRaw.date_posted.is_not(None))
        base_filters.append(JobRaw.date_posted >= cutoff)

    if selected_tiers is not None:
        resolved_company_filter = _build_tier_company_filter(
            selected_tiers, resolved_by_company
        )
        if scope == "catalog":
            base_filters.append(resolved_company_filter)
        else:
            auth_matching: list[str] = []
            auth_all: list[str] = []
            for comp, rep in resolved_by_company.items():
                r_tier = _normalize_tier_label(rep.get("company_tier"))
                r_src = rep.get("source")
                is_auth = r_src == "manual_override" or (
                    r_tier in _NON_DEFAULT_TIERS
                    and r_src in ("curated_baseline", "ai_assessed")
                )
                if is_auth:
                    auth_all.append(comp)
                    if r_tier in selected_tiers:
                        auth_matching.append(comp)

            tier_conds: list[Any] = []
            if auth_matching:
                tier_conds.append(JobRaw.company.in_(auth_matching))

            non_auth_guard = (
                or_(JobRaw.company.is_(None), JobRaw.company.notin_(auth_all))
                if auth_all
                else literal(True)
            )
            explicit_non_default = sorted(selected_tiers & _NON_DEFAULT_TIERS)
            fallback_conds: list[Any] = []
            if explicit_non_default:
                fallback_conds.append(JobResult.company_tier.in_(explicit_non_default))
            if "default" in selected_tiers:
                fallback_conds.append(
                    or_(
                        JobResult.company_tier.is_(None),
                        JobResult.company_tier == "default",
                    )
                )
            if fallback_conds:
                tier_conds.append(and_(non_auth_guard, or_(*fallback_conds)))

            base_filters.append(or_(*tier_conds) if tier_conds else literal(False))

    # Build effective company score SQL expression for sorting
    non_default_whens = _build_non_default_score_whens(resolved_by_company)
    if scope == "catalog":
        default_else = case(
            (
                func.nullif(func.trim(JobRaw.company), "").is_(None),
                None,
            ),
            else_=func.coalesce(
                JobResult.company_score,
                literal(DEFAULT_COMPANY_SCORE),
            ),
        )
        effective_company_score_expr = (
            case(*non_default_whens, else_=default_else)
            if non_default_whens
            else default_else
        )
    else:
        stored_explicit_when = (
            and_(
                JobResult.company_tier.is_not(None),
                JobResult.company_tier != "default",
                JobResult.company_score.is_not(None),
            ),
            JobResult.company_score,
        )
        effective_company_score_expr = case(
            *non_default_whens,
            stored_explicit_when,
            else_=JobResult.company_score,
        )

    def _ordering_for(*, bm25_col: Any = None, pg_rank_expr: Any = None):
        if sort == "top_companies":
            return (
                effective_company_score_expr.desc().nullslast(),
                JobResult.final_score.desc().nullslast(),
                JobRaw.date_posted.desc().nullslast(),
                JobRaw.id.asc(),
            )
        if sort == "newest":
            return (
                JobRaw.date_posted.desc().nullslast(),
                JobResult.final_score.desc().nullslast(),
                effective_company_score_expr.desc().nullslast(),
                JobRaw.id.asc(),
            )
        if sort == "company":
            return (
                func.nullif(func.trim(JobRaw.company), "").asc().nullslast(),
                JobResult.final_score.desc().nullslast(),
                effective_company_score_expr.desc().nullslast(),
                JobRaw.id.asc(),
            )
        # sort == "match"
        if bm25_col is not None and scope == "catalog":
            # BM25 is negative in SQLite FTS5 (lower is better); apply bounded company tier boost
            tier_adjusted_bm25 = bm25_col - (
                0.15
                * (
                    func.coalesce(
                        effective_company_score_expr, literal(DEFAULT_COMPANY_SCORE)
                    )
                    - literal(DEFAULT_COMPANY_SCORE)
                )
                / literal(60.0)
            )
            return (
                JobResult.final_score.desc().nullslast(),
                tier_adjusted_bm25.asc(),
                effective_company_score_expr.desc().nullslast(),
                JobRaw.date_posted.desc().nullslast(),
                JobRaw.id.asc(),
            )
        if pg_rank_expr is not None and scope == "catalog":
            return (
                JobResult.final_score.desc().nullslast(),
                pg_rank_expr.desc(),
                effective_company_score_expr.desc().nullslast(),
                JobRaw.date_posted.desc().nullslast(),
                JobRaw.id.asc(),
            )
        return (
            JobResult.final_score.desc().nullslast(),
            effective_company_score_expr.desc().nullslast(),
            JobRaw.date_posted.desc().nullslast(),
            JobRaw.id.asc(),
        )

    job_raw_cols = load_only(
        JobRaw.id,
        JobRaw.job_url,
        JobRaw.title,
        JobRaw.company,
        JobRaw.canonical_company,
        JobRaw.location,
        JobRaw.site,
        JobRaw.date_posted,
    )
    job_result_cols = load_only(
        JobResult.final_score,
        JobResult.semantic_score,
        JobResult.skills_score,
        JobResult.company_score,
        JobResult.seniority_score,
        JobResult.location_score,
        JobResult.recency_score,
        JobResult.company_tier,
        JobResult.company_reputation_confidence,
        JobResult.company_reputation_rationale,
        JobResult.explanation,
        JobResult.is_contract,
    )

    def _build_query(
        text_filter: Any = None,
        *,
        fts_cte: Any = None,
        pg_rank_expr: Any = None,
    ):
        filters = (
            [*base_filters, text_filter] if text_filter is not None else base_filters
        )
        if scope == "catalog":
            stmt = select(
                JobResult,
                JobRaw,
                JobFeedback.value,
                JobFeedback.reason,
                func.count().over().label("total_count"),
            ).select_from(JobRaw)
            if fts_cte is not None:
                stmt = stmt.join(fts_cte, text("jobs_raw.rowid = fts_matched.fts_rowid"))
            if run is not None:
                stmt = stmt.outerjoin(
                    JobResult,
                    and_(
                        JobResult.job_id == JobRaw.id,
                        JobResult.run_id == run.id,
                        JobResult.user_id == current_user.id,
                    ),
                )
            else:
                stmt = stmt.outerjoin(JobResult, literal(False))
            stmt = stmt.outerjoin(
                JobFeedback,
                and_(
                    JobFeedback.job_id == JobRaw.id,
                    JobFeedback.user_id == current_user.id,
                ),
            )
        else:
            stmt = (
                select(
                    JobResult,
                    JobRaw,
                    JobFeedback.value,
                    JobFeedback.reason,
                    func.count().over().label("total_count"),
                )
                .select_from(JobResult)
                .join(JobRaw, JobResult.job_id == JobRaw.id)
            )
            if fts_cte is not None:
                stmt = stmt.join(fts_cte, text("jobs_raw.rowid = fts_matched.fts_rowid"))
            stmt = stmt.outerjoin(
                JobFeedback,
                and_(
                    JobFeedback.job_id == JobRaw.id,
                    JobFeedback.user_id == current_user.id,
                ),
            )
        bm25_col = fts_cte.c.bm25_score if fts_cte is not None else None
        return (
            stmt.options(job_result_cols, job_raw_cols)
            .where(*filters)
            .order_by(*_ordering_for(bm25_col=bm25_col, pg_rank_expr=pg_rank_expr))
            .offset((page - 1) * limit)
            .limit(limit)
        )

    def _build_count_query(text_filter: Any = None, *, fts_cte: Any = None):
        filters = (
            [*base_filters, text_filter] if text_filter is not None else base_filters
        )
        if scope == "catalog":
            stmt = select(func.count()).select_from(JobRaw)
            if fts_cte is not None:
                stmt = stmt.join(fts_cte, text("jobs_raw.rowid = fts_matched.fts_rowid"))
            if run is not None:
                stmt = stmt.outerjoin(
                    JobResult,
                    and_(
                        JobResult.job_id == JobRaw.id,
                        JobResult.run_id == run.id,
                        JobResult.user_id == current_user.id,
                    ),
                )
            else:
                stmt = stmt.outerjoin(JobResult, literal(False))
            return stmt.where(*filters)
        stmt = (
            select(func.count())
            .select_from(JobResult)
            .join(JobRaw, JobResult.job_id == JobRaw.id)
        )
        if fts_cte is not None:
            stmt = stmt.join(fts_cte, text("jobs_raw.rowid = fts_matched.fts_rowid"))
        return stmt.where(*filters)

    rows: list[Any] = []
    total = 0
    search_mode: str | None = None
    ilike_filter = _build_ilike_filter(cleaned_q)

    # P1 Opportunistic S4 Hybrid FTS5 + MiniLM Vector RRF
    # Bypassed completely when Low Memory Mode is active so catalog search stays pure FTS5 (<2ms, ~0 MB).
    hybrid_result = None
    if scope == "catalog" and cleaned_q and sort == "match":
        profile_overrides = (
            await db.execute(
                select(Profile.config_overrides)
                .where(Profile.user_id == current_user.id)
                .limit(1)
            )
        ).scalar_one_or_none()
        user_low_memory_mode = extract_low_memory_mode(profile_overrides)
        if not settings.is_low_memory_mode(user_low_memory_mode):
            hybrid_result = await _try_hybrid_rrf_catalog_search(
                db,
                dialect=dialect,
                cleaned_q=cleaned_q,
                base_filters=base_filters,
                cutoff=cutoff,
                run=run,
                user_id=current_user.id,
                resolved_by_company=resolved_by_company,
                page=page,
                limit=limit,
                job_result_cols=job_result_cols,
                job_raw_cols=job_raw_cols,
            )

    if hybrid_result is not None:
        total, rows = hybrid_result
        search_mode = "hybrid_rrf"
    elif cleaned_q is None:
        results = await db.execute(_build_query())
        rows = results.all()
        if rows:
            total = int(rows[0][4])
        elif page > 1:
            total = int((await db.execute(_build_count_query())).scalar() or 0)
        else:
            total = 0
    elif dialect == "sqlite":
        # S3 SQLite FTS5 (`porter unicode61`):
        # - For sort != "match" OR selective date_range, use exact-stem `rowid IN`
        #   (avoids 683ms-2167ms wildcard bm25() spike; holds latency to ~2ms).
        # - For sort == "match" and date_range == "any", isolate bm25() strictly inside a CTE.
        use_exact_stem_in = (sort != "match") or (cutoff is not None)
        fts_q = _build_fts5_query(cleaned_q, prefix=(not use_exact_stem_in))
        used_fts = False
        if fts_q:
            try:
                if use_exact_stem_in:
                    fts_in_filter = text(
                        "jobs_raw.rowid IN (SELECT rowid FROM jobs_raw_fts WHERE jobs_raw_fts MATCH :fts_q)"
                    ).bindparams(fts_q=fts_q)
                    results = await db.execute(_build_query(fts_in_filter))
                    rows = results.all()
                    if rows or page > 1:
                        used_fts = True
                        search_mode = "fts5"
                        total = (
                            int(rows[0][4])
                            if rows
                            else int(
                                (
                                    await db.execute(_build_count_query(fts_in_filter))
                                ).scalar()
                                or 0
                            )
                        )
                else:
                    fts_cte = (
                        select(
                            literal_column("rowid").label("fts_rowid"),
                            literal_column(
                                "bm25(jobs_raw_fts, 4.0, 3.0, 1.5, 1.0)"
                            ).label("bm25_score"),
                        )
                        .select_from(text("jobs_raw_fts"))
                        .where(text("jobs_raw_fts MATCH :fts_q").bindparams(fts_q=fts_q))
                        .cte("fts_matched")
                    )
                    results = await db.execute(_build_query(fts_cte=fts_cte))
                    rows = results.all()
                    if rows or page > 1:
                        used_fts = True
                        search_mode = "fts5"
                        total = (
                            int(rows[0][4])
                            if rows
                            else int(
                                (
                                    await db.execute(_build_count_query(fts_cte=fts_cte))
                                ).scalar()
                                or 0
                            )
                        )
            except Exception:
                used_fts = False

        if not used_fts:
            results = await db.execute(_build_query(ilike_filter))
            rows = results.all()
            search_mode = "like"
            if rows:
                total = int(rows[0][4])
            elif page > 1:
                total = int(
                    (await db.execute(_build_count_query(ilike_filter))).scalar() or 0
                )
            else:
                total = 0
    elif dialect == "postgresql":
        pg_fts_filter, pg_fts_rank = _build_pg_weighted_fts_exprs(cleaned_q)
        used_pg_fts = False
        try:
            results = await db.execute(
                _build_query(pg_fts_filter, pg_rank_expr=pg_fts_rank)
            )
            rows = results.all()
            if rows or page > 1:
                used_pg_fts = True
                search_mode = "pg_fts"
                total = (
                    int(rows[0][4])
                    if rows
                    else int(
                        (
                            await db.execute(_build_count_query(pg_fts_filter))
                        ).scalar()
                        or 0
                    )
                )
        except Exception:
            await db.rollback()
            used_pg_fts = False

        if not used_pg_fts:
            results = await db.execute(_build_query(ilike_filter))
            rows = results.all()
            search_mode = "like"
            if rows:
                total = int(rows[0][4])
            elif page > 1:
                total = int(
                    (await db.execute(_build_count_query(ilike_filter))).scalar() or 0
                )
            else:
                total = 0
    else:
        results = await db.execute(_build_query(ilike_filter))
        rows = results.all()
        search_mode = "like"
        if rows:
            total = int(rows[0][4])
        elif page > 1:
            total = int(
                (await db.execute(_build_count_query(ilike_filter))).scalar() or 0
            )
        else:
            total = 0

    # UX2: compute catalog_filtered_total cleanly with zero extra HTTP calls
    if scope == "catalog":
        catalog_filtered_total = total
    elif not has_catalog_filter:
        catalog_filtered_total = catalog_total
    else:
        if selected_tiers is not None and catalog_resolved_by_company is None:
            catalog_resolved_by_company, _ = await _resolve_catalog_companies(
                db, reputation_by_canonical, scorer, aliases
            )
        catalog_filtered_total = await _count_filtered_catalog(
            db,
            dialect=dialect,
            q=cleaned_q,
            source=source,
            location=location,
            cutoff=cutoff,
            selected_tiers=selected_tiers,
            catalog_resolved_by_company=catalog_resolved_by_company,
        )

    jobs = []
    for result, job, fb_value, fb_reason, _ in rows:
        resolved = (
            resolved_by_company.get(job.company) if job.company is not None else None
        )
        if resolved is None:
            ai_rep = _lookup_ai_reputation(
                job.company,
                job.canonical_company,
                reputation_by_canonical,
                scorer,
                aliases,
            )
            resolved = _resolve_effective_company_reputation(
                job.company or "", ai_rep, scorer
            )
        jobs.append(
            _job_payload(
                result,
                job,
                {"value": fb_value, "reason": fb_reason}
                if fb_value is not None
                else None,
                company_reputation=resolved,
            )
        )

    return _sanitize_json_value(
        {
            "jobs": jobs,
            "total": total,
            "page": page,
            "limit": limit,
            "scope": scope,
            "run_id": run.id if run else None,
            "completed_at": (
                str(run.finished_at) if (run and run.finished_at) else None
            ),
            "strong_count": strong_count,
            "matches_total": matches_total,
            "catalog_total": catalog_total,
            "catalog_filtered_total": catalog_filtered_total,
            "search_mode": search_mode,
            "tier_counts": tier_counts,
            "source_counts": source_counts,
        }
    )


@router.get("/export.csv")
async def export_jobs_csv(
    scope: Literal["matches", "catalog"] = Query("matches"),
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    run = await _latest_completed_run(db, current_user.id)

    async def rows():
        yield _csv_line(CSV_COLUMNS, bom=True)
        if scope == "matches" and not run:
            return

        if scope == "catalog":
            stmt = select(JobResult, JobRaw).select_from(JobRaw)
            if run is not None:
                stmt = stmt.outerjoin(
                    JobResult,
                    and_(
                        JobResult.job_id == JobRaw.id,
                        JobResult.run_id == run.id,
                        JobResult.user_id == current_user.id,
                    ),
                )
            else:
                stmt = stmt.outerjoin(JobResult, literal(False))
            results = await db.stream(
                stmt.where(JobRaw.active.is_(True))
                .order_by(
                    JobResult.final_score.desc().nullslast(),
                    JobRaw.date_posted.desc().nullslast(),
                )
                .execution_options(yield_per=100)
            )
        else:
            assert run is not None
            results = await db.stream(
                select(JobResult, JobRaw)
                .join(JobRaw, JobResult.job_id == JobRaw.id)
                .where(
                    JobResult.run_id == run.id,
                    JobResult.user_id == current_user.id,
                )
                .order_by(
                    JobResult.final_score.desc().nullslast(),
                    JobRaw.date_posted.desc().nullslast(),
                )
                .execution_options(yield_per=100)
            )
        completed_at = run.finished_at.isoformat() if (run and run.finished_at) else ""
        async for result, job in results:
            yield _csv_line(
                (
                    run.id if (result is not None and run is not None) else "",
                    completed_at if result is not None else "",
                    job.id,
                    job.title,
                    job.company,
                    job.location,
                    job.site,
                    job.job_url,
                    job.date_posted.isoformat() if job.date_posted else "",
                    job.description,
                    _sanitize_json_value(result.final_score) if result else "",
                    _sanitize_json_value(result.semantic_score) if result else "",
                    _sanitize_json_value(result.skills_score) if result else "",
                    _sanitize_json_value(result.company_score) if result else "",
                    _sanitize_json_value(result.seniority_score) if result else "",
                    _sanitize_json_value(result.location_score) if result else "",
                    _sanitize_json_value(result.recency_score) if result else "",
                    result.company_tier if result else "",
                    (
                        _sanitize_json_value(result.company_reputation_confidence)
                        if result
                        else ""
                    ),
                    result.company_reputation_rationale if result else "",
                    (
                        json.dumps(
                            _sanitize_json_value(result.explanation),
                            ensure_ascii=False,
                            sort_keys=True,
                        )
                        if (result and result.explanation)
                        else ""
                    ),
                    result.is_contract if result else "",
                )
            )

    date_suffix = (
        run.finished_at.date().isoformat()
        if run and run.finished_at
        else ("catalog" if scope == "catalog" else "no-completed-run")
    )
    return StreamingResponse(
        rows(),
        media_type="text/csv; charset=utf-8",
        headers={
            "Content-Disposition": (
                f'attachment; filename="signalrank-jobs-{date_suffix}.csv"'
            )
        },
    )


@router.get("/{job_id}")
async def get_job(
    job_id: UUID,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    run = await _latest_completed_run(db, current_user.id)
    job_result: JobResult | None = None
    job: JobRaw | None = None

    if run is not None:
        row_result = await db.execute(
            select(JobResult, JobRaw)
            .join(JobRaw, JobResult.job_id == JobRaw.id)
            .where(
                JobResult.run_id == run.id,
                JobResult.user_id == current_user.id,
                JobResult.job_id == job_id,
            )
        )
        row = row_result.one_or_none()
        if row is not None:
            job_result, job = row

    if job is None:
        raw_res = await db.execute(
            select(JobRaw).where(JobRaw.id == job_id, JobRaw.active.is_(True))
        )
        job = raw_res.scalar_one_or_none()
        if job is None:
            raise HTTPException(status_code=404, detail="Job not found")

    scorer, aliases = _get_company_scorer_and_aliases()
    candidate_keys = set(
        _candidate_canonical_keys(job.company, job.canonical_company, scorer, aliases)
    )
    reputation_by_canonical = (
        await _load_active_company_reputations(db, candidate_keys)
        if candidate_keys
        else {}
    )
    ai_rep = _lookup_ai_reputation(
        job.company, job.canonical_company, reputation_by_canonical, scorer, aliases
    )
    resolved = _resolve_effective_company_reputation(job.company or "", ai_rep, scorer)

    feedback_result = await db.execute(
        select(JobFeedback.value, JobFeedback.reason).where(
            JobFeedback.user_id == current_user.id,
            JobFeedback.job_id == job.id,
        )
    )
    feedback = feedback_result.one_or_none()
    feedback_payload = (
        {"value": feedback.value, "reason": feedback.reason} if feedback else None
    )
    return _sanitize_json_value(
        _job_payload(
            job_result,
            job,
            feedback_payload,
            include_description=True,
            company_reputation=resolved,
        )
        | {
            "run_id": run.id if (job_result is not None and run is not None) else None,
            "completed_at": (
                str(run.finished_at)
                if (job_result is not None and run is not None and run.finished_at)
                else None
            ),
        }
    )
