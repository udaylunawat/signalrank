"""Helpers for normalizing and validating external job URLs."""

from __future__ import annotations

from urllib.parse import urlparse


def normalize_job_url(raw_url: str | None) -> str:
    """Normalize a scraped job URL to a safe ``https://`` URL, or ``""`` if invalid.

    - Trims whitespace and rejects empty / ``nan`` / ``none`` / ``null`` values.
    - Upgrades ``http://`` URLs (e.g., ``http://in.indeed.com/...``) to ``https://``.
    - Rejects non-web schemes such as ``javascript:``, ``data:``, and ``file:``.
    """
    if not raw_url:
        return ""
    cleaned = raw_url.strip()
    if not cleaned or cleaned.lower() in {"nan", "none", "null"}:
        return ""

    parsed = urlparse(cleaned)
    scheme = parsed.scheme.lower()
    if scheme not in {"http", "https"} or not parsed.netloc:
        return ""

    if scheme == "http":
        return parsed._replace(scheme="https").geturl()
    return cleaned
