import json
import math
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest

from api import deps_llm
from api.config import settings
from api.routes import desktop
from api.routes.jobs import _job_payload, _sanitize_json_value
from batch.ranker import _build_explanation
from llm.resume_parser import _clean_role_title, _clean_skill_token


def test_sanitize_json_value_handles_non_finite_floats():
    payload = {
        "final_score": float("nan"),
        "nested": [1.5, float("inf"), float("-inf"), {"ok": 42.0}],
    }
    sanitized = _sanitize_json_value(payload)
    assert sanitized["final_score"] is None
    assert sanitized["nested"] == [1.5, None, None, {"ok": 42.0}]
    # Must serialize with allow_nan=False without raising ValueError
    dumped = json.dumps(sanitized, allow_nan=False)
    assert "null" in dumped


def test_job_payload_with_sanitize_json_value_for_get_job():
    job_result = SimpleNamespace(
        final_score=float("nan"),
        semantic_score=0.8,
        skills_score=float("inf"),
        company_score=70.0,
        seniority_score=80.0,
        location_score=90.0,
        recency_score=100.0,
        is_contract=False,
        company_tier="tier_2",
        company_reputation_confidence=float("nan"),
        company_reputation_rationale=None,
        explanation={"scores": {"semantic": float("nan")}},
    )
    job = SimpleNamespace(
        id="270795f5-41b5-4eb6-a160-29868e03e51e",
        title="QA Engineer",
        company="Acme",
        location="Remote",
        site="linkedin",
        job_url="https://example.com/job/1",
        date_posted=None,
        description="Test",
    )
    payload = _sanitize_json_value(
        _job_payload(job_result, job, None, include_description=True)
    )
    assert payload["final_score"] is None
    assert payload["skills_score"] is None
    assert payload["company_reputation_confidence"] is None
    assert payload["explanation"]["scores"]["semantic"] is None
    json.dumps(payload, allow_nan=False)


def test_build_explanation_guards_non_finite_floats():
    row = {
        "match_lane": "primary",
        "target_role_score": float("nan"),
        "semantic_score": float("inf"),
        "skills_score": float("-inf"),
        "company_score": 50.0,
        "seniority_score_dim": 60.0,
        "location_score": 70.0,
        "recency_score": 80.0,
        "coherence_confidence": float("nan"),
        "listing_quality_multiplier": float("inf"),
        "required_skill_coverage": float("nan"),
    }
    explanation = _build_explanation(row)
    assert math.isfinite(explanation["role_fit"]["title_similarity"])
    for val in explanation["scores"].values():
        assert math.isfinite(val)
    assert math.isfinite(explanation["listing_quality"]["confidence"])
    assert math.isfinite(explanation["listing_quality"]["score_multiplier"])
    json.dumps(explanation, allow_nan=False)


def test_clean_role_title_and_skill_token():
    assert _clean_role_title("Senior QA Engineer | Acme Corp (FinTech)") == "Senior QA Engineer"
    assert _clean_role_title("Staff SDET | Example Inc") == "Staff SDET"
    assert _clean_role_title("Backend Engineer") == "Backend Engineer"

    assert _clean_skill_token("client-facing delivery.,") == "client-facing delivery"
    assert _clean_skill_token("Test Automation:") == "Test Automation"
    assert _clean_skill_token("Python.") == "Python"
    assert _clean_skill_token("Next.js") == "Next.js"


@pytest.mark.asyncio
async def test_openrouter_key_consistency_between_desktop_status_and_llm_client(monkeypatch):
    monkeypatch.setattr(settings, "openrouter_api_key", "")
    monkeypatch.setattr(settings, "signalrank_mode", "desktop")
    monkeypatch.setattr(desktop, "_session_openrouter_key", "")
    monkeypatch.setattr(deps_llm, "_client", None)

    # Case 1: No key anywhere -> desktop_status=False AND get_llm_client().api_key == ""
    with patch.object(desktop, "load_openrouter_key_async", new=AsyncMock(return_value="")), \
         patch.object(desktop, "load_openrouter_key", return_value=""):
        client = deps_llm.get_llm_client()
        assert client.api_key == ""

    # Case 2: Key exists in keyring -> get_llm_client() loads it consistently
    with patch.object(desktop, "load_openrouter_key", return_value="sk-or-test-key"):
        client = deps_llm.get_llm_client()
        assert client.api_key == "sk-or-test-key"
