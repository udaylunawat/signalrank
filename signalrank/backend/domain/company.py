# domain/company.py
import math
import re
from collections.abc import Mapping
from typing import Any, Dict

CURATED_TIER_SCORES: dict[str, float] = {
    "tier_s": 100.0,
    "tier_a": 80.0,
    "tier_b": 58.0,
    "tier_c": 38.0,
    "tier_d": 10.0,
    # Legacy compatibility
    "preferred": 100.0,
    "deprioritized": 10.0,
}

DEFAULT_COMPANY_SCORE = 28.0
CURATED_BASELINE_CONFIDENCE = 0.80
AI_REPUTATION_MIN_CONFIDENCE = 0.70

_CURATED_TIER_RATIONALES: dict[str, str] = {
    "tier_s": "Curated employer baseline: globally recognized product and engineering leader.",
    "tier_a": "Curated employer baseline: established high-bar product or technology company.",
    "tier_b": "Curated employer baseline: established enterprise or domain technology employer.",
    "tier_c": "Curated employer baseline: traditional enterprise or industrial employer.",
    "tier_d": "Curated employer baseline: IT services, consulting, or staffing employer.",
}

_TIER_NORMALIZATION: dict[str, str] = {
    "ss": "tier_s",
    "tier_ss": "tier_s",
    "s": "tier_s",
    "tier_s": "tier_s",
    "a": "tier_a",
    "tier_a": "tier_a",
    "b": "tier_b",
    "tier_b": "tier_b",
    "c": "tier_c",
    "tier_c": "tier_c",
    "d": "tier_d",
    "tier_d": "tier_d",
}


def _norm(s: str) -> str:
    if not isinstance(s, str):
        return ""
    return re.sub(r"\s+", " ", re.sub(r"[^a-z0-9 ]+", " ", s.lower())).strip()


_LEGAL_SUFFIXES = {
    "co",
    "company",
    "consulting",
    "corp",
    "corporation",
    "inc",
    "incorporated",
    "india",
    "global",
    "group",
    "labs",
    "limited",
    "llc",
    "llp",
    "ltd",
    "plc",
    "private",
    "pte",
    "pvt",
    "services",
    "solutions",
    "systems",
    "technologies",
    "technology",
}


def _strip_legal_suffixes(name: str) -> str:
    tokens = name.split()
    while len(tokens) > 1 and tokens[-1] in _LEGAL_SUFFIXES:
        tokens.pop()
    return " ".join(tokens)


def normalize_company_tier(value: Any) -> str:
    """Normalize a raw tier label ('S', 'tier_s', 'tier_ss', etc.) to canonical tier or 'default'."""
    if not isinstance(value, str):
        return "default"
    cleaned = value.strip().casefold()
    if not cleaned or cleaned in {"unknown", "default", "none"}:
        return "default"
    return _TIER_NORMALIZATION.get(cleaned, "default")


def _finite_number(value: Any) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        parsed = float(value)
    except (TypeError, ValueError):
        return None
    return parsed if math.isfinite(parsed) else None


def _read_attr(obj: Any, *names: str, default: Any = None) -> Any:
    if isinstance(obj, Mapping):
        for name in names:
            if name in obj and obj[name] is not None:
                return obj[name]
        return default
    for name in names:
        val = getattr(obj, name, None)
        if val is not None:
            return val
    return default


class CompanyScorer:
    """Normalize company identities and classify employer reputation tiers in O(1)."""

    # Ordered highest to lowest priority
    _TIERS = ["tier_ss", "tier_s", "tier_a", "tier_b", "tier_c", "tier_d"]

    def __init__(self, cfg: dict | None = None):
        c = (cfg or {}).get("company_scoring", {}) or {}

        raw_aliases = c.get("aliases", {}) or {}
        self.aliases: Dict[str, str] = {
            _norm(k): _norm(v)
            for k, v in raw_aliases.items()
            if isinstance(k, str) and isinstance(v, str) and _norm(k) and _norm(v)
        }

        # Precompute O(1) lookup keyed by fully canonicalized company identity.
        # Highest-priority tier wins if a company appears in multiple lists.
        self._tier_lookup: Dict[str, str] = {}
        for tier in self._TIERS:
            canonical_tier = "tier_s" if tier == "tier_ss" else tier
            for name in c.get(tier, []) or []:
                if not isinstance(name, str):
                    continue
                canonical_name = self._canonical(name)
                if canonical_name and canonical_name not in self._tier_lookup:
                    self._tier_lookup[canonical_name] = canonical_tier

    def _canonical(self, company: str) -> str:
        name = _norm(company)
        if not name:
            return ""
        seen: set[str] = set()
        current = name
        while current not in seen:
            seen.add(current)
            aliased = self.aliases.get(current, current)
            stripped = _strip_legal_suffixes(aliased)
            next_name = self.aliases.get(stripped, stripped)
            if next_name == current:
                break
            current = next_name
        return current

    def canonical(self, company: str) -> str:
        """Public canonical company identifier using aliases and legal-suffix stripping."""
        return self._canonical(company)

    def matches(self, company: str, candidates: list[str]) -> bool:
        company_name = self._canonical(company)
        return bool(company_name) and any(
            company_name == self._canonical(candidate) for candidate in candidates
        )

    def classify(self, company: str) -> str:
        """Return canonical tier ('tier_s'..'tier_d') or 'default' in O(1)."""
        name = self._canonical(company)
        if not name:
            return "default"
        return self._tier_lookup.get(name, "default")

    def tier_score(self, tier: str) -> float:
        return CURATED_TIER_SCORES.get(normalize_company_tier(tier), DEFAULT_COMPANY_SCORE)


def resolve_effective_company_reputation(
    company_name: str,
    ai_reputation: Any | None,
    scorer: CompanyScorer,
) -> dict[str, Any]:
    """Resolve effective company tier/score combining manual override, curated baseline, and AI assessment.

    Precedence:
    1. ``manual_override`` on ``ai_reputation`` (always wins)
    2. Deterministic curated baseline via ``scorer.classify(company_name)`` (prevents
       non-manual AI assessments from misclassifying curated employers)
    3. Validated AI assessment (``assessment_status == "assessed"``, ``confidence >= 0.7``,
       known tier) for uncovered long-tail companies
    4. Neutral ``default`` (score ``DEFAULT_COMPANY_SCORE``, confidence 0.0)
    """
    manual_override = False
    normalized_ai_tier = "default"
    ai_score: float | None = None
    ai_confidence: float | None = None
    ai_rationale: str | None = None
    assessment_status: Any = None

    if ai_reputation is not None:
        manual_override = bool(_read_attr(ai_reputation, "manual_override", default=False))
        raw_tier = _read_attr(
            ai_reputation, "reputation_tier", "tier", "ai_company_tier", default=None
        )
        normalized_ai_tier = normalize_company_tier(raw_tier)
        ai_score = _finite_number(
            _read_attr(
                ai_reputation,
                "reputation_score",
                "score",
                "ai_company_score",
                default=None,
            )
        )
        ai_confidence = _finite_number(
            _read_attr(
                ai_reputation,
                "confidence",
                "company_reputation_confidence",
                default=None,
            )
        )
        ai_rationale_raw = _read_attr(
            ai_reputation,
            "rationale",
            "company_reputation_rationale",
            default=None,
        )
        ai_rationale = (
            str(ai_rationale_raw).strip()
            if isinstance(ai_rationale_raw, str) and ai_rationale_raw.strip()
            else None
        )
        assessment_status = _read_attr(
            ai_reputation, "assessment_status", "ai_assessment_status", default=None
        )

        if manual_override:
            resolved_score = (
                ai_score
                if ai_score is not None
                else CURATED_TIER_SCORES.get(normalized_ai_tier, DEFAULT_COMPANY_SCORE)
            )
            resolved_conf = (
                ai_confidence if ai_confidence is not None and ai_confidence > 0 else 1.0
            )
            return {
                "company_tier": normalized_ai_tier,
                "company_score": float(resolved_score),
                "confidence": float(resolved_conf),
                "source": "manual_override",
                "rationale": ai_rationale,
            }

    static_tier = scorer.classify(company_name or "")
    if static_tier != "default":
        return {
            "company_tier": static_tier,
            "company_score": float(
                CURATED_TIER_SCORES.get(static_tier, DEFAULT_COMPANY_SCORE)
            ),
            "confidence": CURATED_BASELINE_CONFIDENCE,
            "source": "curated_baseline",
            "rationale": _CURATED_TIER_RATIONALES.get(static_tier),
        }

    if ai_reputation is not None:
        status_ok = assessment_status is None or assessment_status == "assessed"
        if (
            status_ok
            and normalized_ai_tier != "default"
            and ai_confidence is not None
            and ai_confidence >= AI_REPUTATION_MIN_CONFIDENCE
        ):
            resolved_score = (
                ai_score
                if ai_score is not None
                else CURATED_TIER_SCORES.get(normalized_ai_tier, DEFAULT_COMPANY_SCORE)
            )
            return {
                "company_tier": normalized_ai_tier,
                "company_score": float(resolved_score),
                "confidence": float(ai_confidence),
                "source": "ai_assessed",
                "rationale": ai_rationale,
            }

    return {
        "company_tier": "default",
        "company_score": float(DEFAULT_COMPANY_SCORE),
        "confidence": 0.0,
        "source": "default",
        "rationale": None,
    }
