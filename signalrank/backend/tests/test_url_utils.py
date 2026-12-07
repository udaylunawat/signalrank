"""Unit tests for external job URL normalization and security filtering."""

import pytest

from api.url_utils import normalize_job_url


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        (
            "https://www.linkedin.com/jobs/view/12345",
            "https://www.linkedin.com/jobs/view/12345",
        ),
        (
            "http://in.indeed.com/job/senior-sdet-qa-engineer-123",
            "https://in.indeed.com/job/senior-sdet-qa-engineer-123",
        ),
        (
            "  HTTP://in.indeed.com/job/senior-qa-456  ",
            "https://in.indeed.com/job/senior-qa-456",
        ),
        ("  https://boards.greenhouse.io/acme/jobs/1  ", "https://boards.greenhouse.io/acme/jobs/1"),
    ],
)
def test_normalize_job_url_accepts_and_upgrades_web_urls(raw: str, expected: str) -> None:
    assert normalize_job_url(raw) == expected


@pytest.mark.parametrize(
    "raw",
    [
        None,
        "",
        "   ",
        "nan",
        "NaN",
        "none",
        "null",
        "javascript:alert(1)",
        "JAVASCRIPT:alert(document.cookie)",
        "data:text/html,<script>alert(1)</script>",
        "file:///etc/passwd",
        "vbscript:msgbox(1)",
        "/relative/path/only",
    ],
)
def test_normalize_job_url_rejects_unsafe_and_empty_urls(raw: str | None) -> None:
    assert normalize_job_url(raw) == ""
