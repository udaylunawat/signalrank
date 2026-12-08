import base64
from copy import deepcopy
from datetime import datetime, timedelta, timezone
import json
import os
import re
import secrets
import uuid

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from api.config import is_desktop_mode
from api.database import get_db
from api.deps import get_current_user, get_session_user, hash_extension_token
from api.models import Application, JobRaw, Profile, TailoredResume, User
from api.routes.profile import build_low_memory_status
from api.url_utils import normalize_job_url

router = APIRouter(prefix="/api/extension", tags=["extension"])

EXTENSION_SCOPES = [
    "profile:read",
    "qa:read_write",
    "resume:read",
    "applications:write",
]

ALLOWED_FACT_KEYS = {
    "full_name",
    "email",
    "phone",
    "city",
    "country",
    "linkedin_url",
    "github_url",
    "portfolio_url",
    "years_of_experience",
    "current_company",
    "current_title",
    "notice_period_days",
    "current_ctc",
    "expected_ctc",
    "work_authorization",
}

SENSITIVE_QA_PATTERN = re.compile(
    r"\b("
    r"eeo|equal employment|gender|sex|sexual orientation|pronouns|hispanic|latino|"
    r"race|ethnicity|caste|religion|disability|disabled|veteran|military|marital status|"
    r"dob|date of birth|birth\s*date|"
    r"ssn|social security|aadhaar|aadhar|pan\s*(card|number)?|passport|driver'?s?\s*licen[cs]e|"
    r"bank\s*(account|number)?|ifsc|routing\s*number|"
    r"password|passcode|otp|pin\b|captcha|"
    r"background check|criminal|"
    r"legal consent|consent|terms and conditions|privacy policy|i certify|i agree|"
    r"signature|acknowledg(e|ment)"
    r")\b",
    re.IGNORECASE,
)


def _server_mode() -> str:
    return "desktop" if is_desktop_mode() else "web"


def _now_utc() -> datetime:
    return datetime.now(timezone.utc)


def _now_iso() -> str:
    return _now_utc().isoformat()


def _normalize_qa_key(question: str) -> str:
    return re.sub(r"[^a-z0-9]+", "_", question.strip().lower()).strip("_")


async def _get_or_create_profile(user_id: str, db: AsyncSession) -> Profile:
    result = await db.execute(select(Profile).where(Profile.user_id == user_id))
    profile = result.scalar_one_or_none()
    if not profile:
        profile = Profile(user_id=user_id, config_overrides={})
        db.add(profile)
        await db.flush()
    return profile


def _prune_expired_pair_codes(codes: list) -> list[dict]:
    now = _now_utc()
    valid: list[dict] = []
    for entry in codes:
        if not isinstance(entry, dict):
            continue
        if entry.get("used_at"):
            continue
        expires_at_raw = entry.get("expires_at")
        if not expires_at_raw:
            continue
        try:
            expires_at = datetime.fromisoformat(expires_at_raw)
            if expires_at.tzinfo is None:
                expires_at = expires_at.replace(tzinfo=timezone.utc)
        except ValueError:
            continue
        if expires_at > now:
            valid.append(entry)
    return valid


def _resolve_api_base_url(request: Request) -> str:
    public_url = os.environ.get("SIGNALRANK_PUBLIC_API_URL", "").strip()
    if public_url:
        return public_url.rstrip("/")
    base = str(request.base_url).rstrip("/")
    return base or "http://127.0.0.1:8000"


def _issue_token_entry() -> tuple[str, dict]:
    raw_token = f"sr_ext_{secrets.token_urlsafe(32)}"
    token_id = f"tok_{secrets.token_hex(8)}"
    created_at = _now_iso()
    entry = {
        "token_id": token_id,
        "token_hash": hash_extension_token(raw_token),
        "token_prefix": raw_token[:14],
        "created_at": created_at,
        "last_used_at": None,
        "revoked_at": None,
    }
    return raw_token, entry


class PairExchangeRequest(BaseModel):
    code: str = Field(..., min_length=1)


class FactsUpdateRequest(BaseModel):
    autofill_facts: dict[str, object]


class QaUpsertRequest(BaseModel):
    id: str | None = None
    question: str = Field(..., min_length=1)
    answer: str = Field(..., min_length=1)
    tags: list[str] = Field(default_factory=list)


class ActiveJobRequest(BaseModel):
    job_id: str = Field(..., min_length=1)
    title: str | None = None
    company: str | None = None
    job_url: str | None = None
    template: str = "classic"


class MarkAppliedRequest(BaseModel):
    job_id: str | None = None
    job_url: str | None = None
    company: str | None = None
    title: str | None = None
    notes: str | None = None


@router.get("/status")
async def get_extension_status(
    current_user: User = Depends(get_session_user),
    db: AsyncSession = Depends(get_db),
):
    result = await db.execute(
        select(Profile).where(Profile.user_id == current_user.id)
    )
    profile = result.scalar_one_or_none()
    overrides = (profile.config_overrides or {}) if profile else {}
    tokens = [
        {
            "token_id": item.get("token_id"),
            "token_prefix": item.get("token_prefix"),
            "created_at": item.get("created_at"),
            "last_used_at": item.get("last_used_at"),
        }
        for item in overrides.get("extension_tokens", [])
        if isinstance(item, dict) and not item.get("revoked_at")
    ]
    return {
        "connected": len(tokens) > 0,
        "token_count": len(tokens),
        "tokens": tokens,
        "server_mode": _server_mode(),
        **build_low_memory_status(overrides),
    }


@router.post("/token")
async def create_extension_token(
    current_user: User = Depends(get_session_user),
    db: AsyncSession = Depends(get_db),
):
    profile = await _get_or_create_profile(current_user.id, db)
    raw_token, entry = _issue_token_entry()
    overrides = deepcopy(profile.config_overrides or {})
    tokens = overrides.setdefault("extension_tokens", [])
    if not isinstance(tokens, list):
        tokens = []
        overrides["extension_tokens"] = tokens
    tokens.append(entry)
    profile.config_overrides = overrides
    await db.commit()
    return {
        "token": raw_token,
        "token_id": entry["token_id"],
        "token_prefix": entry["token_prefix"],
        "created_at": entry["created_at"],
        "scopes": EXTENSION_SCOPES,
        "server_mode": _server_mode(),
    }


@router.delete("/token")
async def revoke_extension_token(
    token_id: str | None = Query(default=None),
    current_user: User = Depends(get_session_user),
    db: AsyncSession = Depends(get_db),
):
    result = await db.execute(
        select(Profile).where(Profile.user_id == current_user.id)
    )
    profile = result.scalar_one_or_none()
    if not profile:
        return {"revoked": 0}

    overrides = deepcopy(profile.config_overrides or {})
    tokens = overrides.get("extension_tokens", [])
    if not isinstance(tokens, list):
        return {"revoked": 0}

    revoked_count = 0
    now_iso = _now_iso()
    for item in tokens:
        if not isinstance(item, dict) or item.get("revoked_at"):
            continue
        if token_id is None or item.get("token_id") == token_id:
            item["revoked_at"] = now_iso
            revoked_count += 1

    profile.config_overrides = overrides
    await db.commit()
    return {"revoked": revoked_count}


@router.post("/pair/code")
async def create_pair_code(
    request: Request,
    current_user: User = Depends(get_session_user),
    db: AsyncSession = Depends(get_db),
):
    profile = await _get_or_create_profile(current_user.id, db)
    code = secrets.token_urlsafe(12)
    expires_at = (_now_utc() + timedelta(seconds=60)).isoformat()

    overrides = deepcopy(profile.config_overrides or {})
    existing_codes = _prune_expired_pair_codes(
        overrides.get("extension_pair_codes", [])
        if isinstance(overrides.get("extension_pair_codes"), list)
        else []
    )
    existing_codes.append(
        {
            "code_hash": hash_extension_token(code),
            "expires_at": expires_at,
            "used_at": None,
        }
    )
    overrides["extension_pair_codes"] = existing_codes
    profile.config_overrides = overrides
    await db.commit()

    api_base_url = _resolve_api_base_url(request)
    payload_bytes = json.dumps(
        {"apiBaseUrl": api_base_url, "code": code}, separators=(",", ":")
    ).encode("utf-8")
    pair_payload = (
        "sr-pair:" + base64.urlsafe_b64encode(payload_bytes).decode("ascii").rstrip("=")
    )
    return {
        "code": code,
        "expires_in": 60,
        "expires_at": expires_at,
        "api_base_url": api_base_url,
        "pair_payload": pair_payload,
        "server_mode": _server_mode(),
    }


@router.post("/pair/exchange")
async def exchange_pair_code(
    body: PairExchangeRequest,
    db: AsyncSession = Depends(get_db),
):
    code_hash = hash_extension_token(body.code.strip())
    result = await db.execute(select(Profile))
    profiles = result.scalars().all()

    for profile in profiles:
        overrides = deepcopy(profile.config_overrides or {})
        raw_codes = overrides.get("extension_pair_codes")
        if not isinstance(raw_codes, list):
            continue
        valid_codes = _prune_expired_pair_codes(raw_codes)
        matched = False
        remaining_codes: list[dict] = []
        for entry in valid_codes:
            if not matched and entry.get("code_hash") == code_hash:
                matched = True
                continue
            remaining_codes.append(entry)

        if matched:
            raw_token, token_entry = _issue_token_entry()
            overrides["extension_pair_codes"] = remaining_codes
            tokens = overrides.setdefault("extension_tokens", [])
            if not isinstance(tokens, list):
                tokens = []
                overrides["extension_tokens"] = tokens
            tokens.append(token_entry)
            profile.config_overrides = overrides
            await db.commit()
            return {
                "token": raw_token,
                "token_id": token_entry["token_id"],
                "token_prefix": token_entry["token_prefix"],
                "scopes": EXTENSION_SCOPES,
                "server_mode": _server_mode(),
            }

    raise HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="Invalid, expired, or already used pair code",
    )


@router.get("/bundle")
async def get_extension_bundle(
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    result = await db.execute(
        select(Profile).where(Profile.user_id == current_user.id)
    )
    profile = result.scalar_one_or_none()
    overrides = (profile.config_overrides or {}) if profile else {}
    stored_facts = overrides.get("autofill_facts")
    facts: dict[str, object] = (
        deepcopy(stored_facts) if isinstance(stored_facts, dict) else {}
    )

    if not facts.get("email") and current_user.email:
        facts["email"] = current_user.email

    draft = (profile.onboarding_draft or {}) if profile else {}
    if isinstance(draft, dict):
        for key in ("full_name", "phone", "city", "linkedin_url", "github_url"):
            if not facts.get(key):
                val = draft.get(key)
                if isinstance(val, str) and val.strip():
                    facts[key] = val.strip()

    for key in ALLOWED_FACT_KEYS:
        facts.setdefault(key, None)

    qa_bank = overrides.get("qa_bank")
    if not isinstance(qa_bank, list):
        qa_bank = []

    active_job = overrides.get("active_job")
    if isinstance(active_job, dict):
        active_job = deepcopy(active_job)
        active_job_id = active_job.get("job_id")
        if active_job_id:
            tailored_res = await db.execute(
                select(TailoredResume).where(
                    TailoredResume.user_id == current_user.id,
                    TailoredResume.job_id == active_job_id,
                )
            )
            if tailored_res.scalar_one_or_none() is not None:
                active_job["pdf_ready"] = True
                active_job["pdf_url"] = f"/api/resume/tailor/{active_job_id}"
            elif isinstance(active_job.get("pdf_url"), str) and active_job[
                "pdf_url"
            ].endswith("/pdf"):
                active_job["pdf_url"] = f"/api/resume/tailor/{active_job_id}"
    else:
        active_job = None

    return {
        "autofill_facts": facts,
        "qa_bank": qa_bank,
        "active_job": active_job,
        "server_mode": _server_mode(),
        "updated_at": _now_iso(),
    }


@router.put("/facts")
async def update_extension_facts(
    body: FactsUpdateRequest,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    invalid_keys = sorted(set(body.autofill_facts.keys()) - ALLOWED_FACT_KEYS)
    if invalid_keys:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=f"Disallowed fact keys: {', '.join(invalid_keys)}",
        )

    cleaned: dict[str, object] = {}
    for key, value in body.autofill_facts.items():
        if isinstance(value, str):
            stripped = value.strip()
            cleaned[key] = stripped if stripped else None
        else:
            cleaned[key] = value

    profile = await _get_or_create_profile(current_user.id, db)
    overrides = deepcopy(profile.config_overrides or {})
    existing = overrides.get("autofill_facts")
    merged = deepcopy(existing) if isinstance(existing, dict) else {}
    merged.update(cleaned)
    overrides["autofill_facts"] = merged
    profile.config_overrides = overrides
    await db.commit()
    return {"autofill_facts": merged, "updated_at": _now_iso()}


@router.put("/qa")
async def upsert_extension_qa(
    body: QaUpsertRequest,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    question = body.question.strip()
    answer = body.answer.strip()
    if not question or not answer:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Question and answer must be non-empty",
        )
    if SENSITIVE_QA_PATTERN.search(question):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Sensitive EEO, government ID, credential, or legal consent questions cannot be stored",
        )

    profile = await _get_or_create_profile(current_user.id, db)
    overrides = deepcopy(profile.config_overrides or {})
    qa_bank = overrides.get("qa_bank")
    if not isinstance(qa_bank, list):
        qa_bank = []

    now_iso = _now_iso()
    normalized_key = _normalize_qa_key(question)
    tags = [t.strip() for t in body.tags if isinstance(t, str) and t.strip()]

    item_id = body.id or f"qa_{uuid.uuid4().hex[:12]}"
    new_item = {
        "id": item_id,
        "question": question,
        "normalized_key": normalized_key,
        "answer": answer,
        "tags": tags,
        "updated_at": now_iso,
    }

    replaced = False
    for idx, existing in enumerate(qa_bank):
        if not isinstance(existing, dict):
            continue
        if existing.get("id") == item_id or (
            body.id is None and existing.get("normalized_key") == normalized_key
        ):
            if body.id is None and existing.get("id"):
                new_item["id"] = existing["id"]
            qa_bank[idx] = new_item
            replaced = True
            break
    if not replaced:
        qa_bank.append(new_item)

    overrides["qa_bank"] = qa_bank
    profile.config_overrides = overrides
    await db.commit()
    return {"item": new_item, "qa_bank": qa_bank}


@router.delete("/qa/{qa_id}")
async def delete_extension_qa(
    qa_id: str,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    result = await db.execute(
        select(Profile).where(Profile.user_id == current_user.id)
    )
    profile = result.scalar_one_or_none()
    if not profile:
        raise HTTPException(status_code=404, detail="Q&A item not found")

    overrides = deepcopy(profile.config_overrides or {})
    qa_bank = overrides.get("qa_bank")
    if not isinstance(qa_bank, list):
        raise HTTPException(status_code=404, detail="Q&A item not found")

    filtered = [
        item for item in qa_bank if not (isinstance(item, dict) and item.get("id") == qa_id)
    ]
    if len(filtered) == len(qa_bank):
        raise HTTPException(status_code=404, detail="Q&A item not found")

    overrides["qa_bank"] = filtered
    profile.config_overrides = overrides
    await db.commit()
    return {"deleted": True, "qa_id": qa_id}


@router.post("/active-job")
async def set_active_job(
    body: ActiveJobRequest,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    profile = await _get_or_create_profile(current_user.id, db)
    job_res = await db.execute(select(JobRaw).where(JobRaw.id == body.job_id))
    job = job_res.scalar_one_or_none()

    title = body.title or (job.title if job else None)
    company = body.company or (job.company if job else None)
    job_url = body.job_url or (job.job_url if job else None)
    template = body.template or "classic"

    pdf_ready = False
    if profile.resume_text and job is not None:
        try:
            from llm.resume_tailor import compile_pdf, tailor_resume

            content = await tailor_resume(
                resume_text=profile.resume_text,
                job_title=title or "",
                job_description=job.description or "",
                llm=None,
                use_llm=False,
            )
            content_dict = {
                "name": content.name,
                "headline": content.headline,
                "position": content.position,
                "email": content.email,
                "phone": content.phone,
                "homepage": content.homepage,
                "linkedin": content.linkedin,
                "github": content.github,
                "links": content.links,
                "location": content.location,
                "summary": content.summary,
                "skill_groups": content.skill_groups,
                "skills": content.skills,
                "experiences": content.experiences,
                "leadership": content.leadership,
                "certifications": content.certifications,
                "education": content.education,
                "projects": content.projects,
            }
            tailored_res = await db.execute(
                select(TailoredResume).where(
                    TailoredResume.user_id == current_user.id,
                    TailoredResume.job_id == job.id,
                )
            )
            tailored = tailored_res.scalar_one_or_none()
            if tailored:
                tailored.content_json = content_dict
                tailored.template = template
            else:
                db.add(
                    TailoredResume(
                        user_id=current_user.id,
                        job_id=job.id,
                        content_json=content_dict,
                        template=template,
                    )
                )
            pdf_bytes = compile_pdf(content, template)
            pdf_ready = bool(pdf_bytes and pdf_bytes.startswith(b"%PDF-"))
        except Exception:
            pdf_ready = False

    active_job = {
        "job_id": body.job_id,
        "title": title,
        "company": company,
        "job_url": job_url,
        "template": template,
        "pdf_ready": pdf_ready,
        "pdf_url": f"/api/resume/tailor/{body.job_id}" if pdf_ready else None,
        "updated_at": _now_iso(),
    }

    overrides = deepcopy(profile.config_overrides or {})
    overrides["active_job"] = active_job
    profile.config_overrides = overrides
    await db.commit()
    return {"active_job": active_job, "pdf_ready": pdf_ready}


@router.post("/mark-applied")
async def mark_job_applied(
    body: MarkAppliedRequest,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    job: JobRaw | None = None
    if body.job_id:
        res = await db.execute(select(JobRaw).where(JobRaw.id == body.job_id))
        job = res.scalar_one_or_none()
    if job is None and body.job_url:
        norm = normalize_job_url(body.job_url)
        res = await db.execute(select(JobRaw).where(JobRaw.job_url == body.job_url).limit(1))
        job = res.scalar_one_or_none()
        if job is None and norm:
            all_jobs_res = await db.execute(select(JobRaw))
            for candidate in all_jobs_res.scalars().all():
                if normalize_job_url(candidate.job_url) == norm:
                    job = candidate
                    break

    resolved_job_id = job.id if job else body.job_id
    resolved_company = body.company or (job.company if job else None)
    resolved_title = body.title or (job.title if job else None)
    now = _now_utc()

    existing_app: Application | None = None
    if resolved_job_id:
        app_res = await db.execute(
            select(Application).where(
                Application.user_id == current_user.id,
                Application.job_id == resolved_job_id,
            )
        )
        existing_app = app_res.scalar_one_or_none()

    created = False
    if existing_app:
        existing_app.status = "applied"
        existing_app.applied_at = now
        if body.notes is not None:
            existing_app.notes = body.notes
        app_row = existing_app
    else:
        created = True
        app_row = Application(
            user_id=current_user.id,
            job_id=resolved_job_id,
            company=resolved_company,
            title=resolved_title,
            status="applied",
            applied_at=now,
            notes=body.notes,
        )
        db.add(app_row)

    await db.commit()
    await db.refresh(app_row)
    return {
        "id": app_row.id,
        "job_id": app_row.job_id,
        "company": app_row.company,
        "title": app_row.title,
        "status": app_row.status,
        "applied_at": app_row.applied_at.isoformat() if app_row.applied_at else None,
        "created": created,
    }
