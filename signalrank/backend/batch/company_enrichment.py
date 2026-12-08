import logging
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from api.models import CompanyReputation as CompanyReputationModel, JobRaw
from batch.context import load_base_config
from llm.company_reputation import (
    CompanyCandidate,
    CompanyReputationAssessor,
    canonicalize_company_name,
)
from llm.openrouter import OpenRouterClient

logger = logging.getLogger(__name__)

DEFAULT_RETRY_TTL_HOURS = 2
_RETRYABLE_STATUSES = frozenset({"invalid_response", "unavailable", "not_returned"})
_UNKNOWN_CACHE_CONFIDENCE_THRESHOLD = 0.5


@dataclass(frozen=True)
class EnrichmentResult:
    assessed: int = 0
    unknown: int = 0
    cached: int = 0
    status: str = "complete"


def _as_utc(value: datetime | None) -> datetime | None:
    if value is None:
        return None
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value


def _expired(expires_at: datetime | None, now: datetime) -> bool:
    expires_utc = _as_utc(expires_at)
    if expires_utc is None:
        return True
    return expires_utc <= now


def _needs_refresh(
    row: CompanyReputationModel,
    now: datetime,
    *,
    retry_ttl_hours: int = DEFAULT_RETRY_TTL_HOURS,
) -> bool:
    if row.manual_override:
        return False
    if _expired(row.expires_at, now):
        return True
    # Treat pre-existing long-TTL invalid_response rows (e.g. old 60-day failure cache)
    # as immediately retryable so poisoned cache entries self-heal.
    if row.assessment_status == "invalid_response":
        expires_utc = _as_utc(row.expires_at)
        if expires_utc is None or (expires_utc - now) > timedelta(
            hours=retry_ttl_hours
        ):
            return True
    return False


def _configured_aliases() -> dict[str, str]:
    try:
        base = load_base_config()
    except Exception:
        return {}
    aliases = (base.get("company_scoring", {}) or {}).get("aliases", {}) or {}
    return {
        str(k): str(v)
        for k, v in aliases.items()
        if isinstance(k, str) and isinstance(v, str)
    }


async def enrich_company_reputations(
    db: AsyncSession,
    llm: OpenRouterClient | None,
    *,
    ttl_days: int = 60,
    retry_ttl_hours: int = DEFAULT_RETRY_TTL_HOURS,
    max_companies: int | None = None,
    companies: Iterable[str] | None = None,
    aliases: Mapping[str, str] | None = None,
) -> EnrichmentResult:
    effective_aliases = (
        dict(aliases) if aliases is not None else _configured_aliases()
    )
    display_names: dict[str, str] = {}
    if companies is not None:
        for company in companies:
            canonical = canonicalize_company_name(
                str(company or ""), effective_aliases
            )
            if canonical:
                display_names.setdefault(canonical, str(company).strip())
                if max_companies is not None and len(display_names) >= max(
                    0, max_companies
                ):
                    break
    else:
        company_count = func.count(JobRaw.id)
        statement = (
            select(JobRaw.company, company_count)
            .where(JobRaw.active.is_(True), JobRaw.company.is_not(None))
            .group_by(JobRaw.company)
            .order_by(company_count.desc(), JobRaw.company)
        )
        if max_companies is not None:
            statement = statement.limit(max(0, max_companies))
        rows = await db.execute(statement)
        for company, _ in rows:
            canonical = canonicalize_company_name(
                str(company or ""), effective_aliases
            )
            if canonical:
                display_names.setdefault(canonical, str(company).strip())
    if not display_names:
        return EnrichmentResult()

    existing_rows = await db.execute(
        select(CompanyReputationModel).where(
            CompanyReputationModel.canonical_name.in_(display_names)
        )
    )
    existing = {row.canonical_name: row for row in existing_rows.scalars()}
    now = datetime.now(timezone.utc)
    pending = [
        name
        for name in display_names
        if name not in existing
        or _needs_refresh(existing[name], now, retry_ttl_hours=retry_ttl_hours)
    ]
    if not pending:
        return EnrichmentResult(cached=len(display_names))

    if llm is None:
        return EnrichmentResult(
            cached=len(display_names) - len(pending),
            status="unavailable",
        )

    preflight = await llm.preflight()
    if not preflight.authenticated:
        logger.warning("Skipping company enrichment: %s", preflight.status)
        return EnrichmentResult(
            cached=len(display_names) - len(pending),
            status=preflight.status,
        )

    assessor = CompanyReputationAssessor(llm, aliases=effective_aliases)
    assessments = await assessor.assess(
        [CompanyCandidate(display_names[name]) for name in pending]
    )
    assessed_count = 0
    unknown_count = 0
    for canonical, assessment in assessments.items():
        row = existing.get(canonical)
        if row is None:
            row = CompanyReputationModel(
                canonical_name=canonical,
                display_name=assessment.display_name,
            )
            db.add(row)
        if row.manual_override:
            continue
        row.display_name = assessment.display_name
        row.reputation_score = assessment.score
        row.reputation_tier = assessment.tier
        row.confidence = assessment.confidence
        row.rationale = assessment.rationale
        row.assessment_status = assessment.assessment_status
        row.model_id = assessment.model_id
        row.prompt_hash = assessment.fingerprint
        row.rubric_version = assessment.rubric_version
        row.assessed_at = now
        if assessment.assessment_status == "assessed" or (
            assessment.assessment_status == "unknown"
            and assessment.confidence >= _UNKNOWN_CACHE_CONFIDENCE_THRESHOLD
        ):
            row.expires_at = now + timedelta(days=ttl_days)
        else:
            row.expires_at = now + timedelta(hours=retry_ttl_hours)
        if assessment.assessment_status == "assessed":
            assessed_count += 1
        else:
            unknown_count += 1
    await db.commit()
    return EnrichmentResult(
        assessed=assessed_count,
        unknown=unknown_count,
        cached=len(display_names) - len(pending),
    )
