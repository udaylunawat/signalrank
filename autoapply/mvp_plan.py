"""Strict deterministic plan for MVP scanner output. No guesses or implicit consent.

Not a browser executor. The destination adapter must verify actual current
controls, upload bytes and receipt separately before being allowed to submit.
"""
from collections import Counter
import hashlib
import json
from pathlib import Path


def key(field):
    return json.dumps([field.get("label", "").strip(), field.get("type"),
                       field.get("options") or []], sort_keys=True, separators=(",", ":"))


def build_plan(scan, approved, resume, resume_sha256):
    """approved maps exact observed question fingerprints to explicit values."""
    resume = Path(resume)
    if not resume.is_file() or hashlib.sha256(resume.read_bytes()).hexdigest() != resume_sha256:
        raise ValueError("Approved résumé is missing or changed")
    fields = scan.get("fields", [])
    counts = Counter(key(f) for f in fields)
    fills, blockers = [], []
    uploads = 0
    for field in fields:
        label, kind = field.get("label", "").strip(), field.get("type")
        fingerprint = key(field)
        required = field.get("required") is True
        if not label or counts[fingerprint] != 1:
            blockers.append({"label":label, "reason":"ambiguous or unlabeled control"})
            continue
        if kind == "file":
            if label.casefold() in ("resume", "résumé", "cv", "resume/cv"):
                uploads += 1
                fills.append({**field,"value":str(resume.resolve())})
            elif required:
                blockers.append({"label":label,"reason":"unknown required upload"})
            continue
        if fingerprint not in approved:
            if required or kind in ("checkbox", "radio", "yes-no-button"):
                blockers.append({"label":label,"reason":"no exact approved answer"})
            continue
        value = approved[fingerprint]
        if kind == "checkbox":
            valid = type(value) is bool and (value or not required)
        elif kind in ("select", "select-one", "radio", "dropdown", "custom-select", "yes-no-button"):
            options = field.get("options") or []
            matches = [opt for opt in options if value in ([opt.get("text"), opt.get("value")] if isinstance(opt,dict) else [opt])]
            valid = len(matches) == 1 and isinstance(value,str) and bool(value.strip())
        elif kind in ("text","email","tel","textarea","number","url","date"):
            valid = isinstance(value,str) and bool(value.strip())
        else:
            valid = False
        if not valid:
            blockers.append({"label":label,"reason":"unsupported or invalid approved value"})
        else:
            fills.append({**field,"value":value})
    if uploads != 1:
        blockers.append({"label":"resume","reason":"exactly one identified resume upload required"})
    return {"fills":fills,"blockers":blockers,"ready_for_review":not blockers,
            "submission_authorized":False,"resume_sha256":resume_sha256}
