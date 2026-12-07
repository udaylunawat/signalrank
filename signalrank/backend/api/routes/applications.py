from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from api.database import get_db
from api.deps import get_current_user
from api.models import Application, JobRaw, User
from api.url_utils import normalize_job_url

router = APIRouter(prefix="/api/applications", tags=["applications"])

VALID_STATUSES = {
    "interested",
    "applied",
    "phone_screen",
    "interview",
    "offer",
    "rejected",
    "archived",
}


class ApplicationCreate(BaseModel):
    job_id: str | None = None
    company: str | None = None
    title: str | None = None
    status: str = "interested"
    notes: str | None = None


class ApplicationUpdate(BaseModel):
    status: str | None = None
    notes: str | None = None
    applied_at: str | None = None


@router.get("")
async def list_applications(
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    result = await db.execute(
        select(Application, JobRaw)
        .outerjoin(JobRaw, Application.job_id == JobRaw.id)
        .where(Application.user_id == current_user.id)
        .order_by(Application.applied_at.desc().nullslast())
    )
    return [
        {
            "id": a.id,
            "job_id": a.job_id,
            "company": a.company,
            "title": a.title,
            "status": a.status,
            "applied_at": str(a.applied_at) if a.applied_at else None,
            "notes": a.notes,
            "job_url": normalize_job_url(job.job_url) if job else None,
            "source": job.site if job else None,
            "date_posted": str(job.date_posted) if job and job.date_posted else None,
        }
        for a, job in result.all()
    ]


@router.post("", status_code=201)
async def create_application(
    body: ApplicationCreate,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    if body.status not in VALID_STATUSES:
        raise HTTPException(status_code=422, detail=f"Invalid status: {body.status}")
    if body.job_id:
        existing_result = await db.execute(
            select(Application).where(
                Application.user_id == current_user.id,
                Application.job_id == body.job_id,
            )
        )
        existing = existing_result.scalar_one_or_none()
        if existing:
            existing.company = body.company or existing.company
            existing.title = body.title or existing.title
            existing.status = body.status
            if body.notes is not None:
                existing.notes = body.notes
            await db.commit()
            return {"id": existing.id, "status": existing.status, "created": False}
    app = Application(
        user_id=current_user.id,
        job_id=body.job_id,
        company=body.company,
        title=body.title,
        status=body.status,
        notes=body.notes,
    )
    db.add(app)
    await db.commit()
    await db.refresh(app)
    return {"id": app.id, "status": app.status, "created": True}


@router.patch("/{app_id}", status_code=200)
async def update_application(
    app_id: str,
    body: ApplicationUpdate,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    result = await db.execute(
        select(Application).where(
            Application.id == app_id, Application.user_id == current_user.id
        )
    )
    app = result.scalar_one_or_none()
    if not app:
        raise HTTPException(status_code=404, detail="Application not found")
    parsed_applied_at = None
    if "applied_at" in body.model_fields_set and body.applied_at is not None:
        try:
            parsed_applied_at = datetime.fromisoformat(
                body.applied_at.replace("Z", "+00:00")
            )
        except ValueError as exc:
            raise HTTPException(status_code=422, detail="Invalid applied_at") from exc
        if parsed_applied_at.tzinfo is None:
            parsed_applied_at = parsed_applied_at.replace(tzinfo=timezone.utc)
        parsed_applied_at = parsed_applied_at.astimezone(timezone.utc)
    if body.status:
        if body.status not in VALID_STATUSES:
            raise HTTPException(
                status_code=422, detail=f"Invalid status: {body.status}"
            )
        app.status = body.status
        if body.status == "applied" and not app.applied_at:
            app.applied_at = datetime.now(timezone.utc)
    if "applied_at" in body.model_fields_set:
        app.applied_at = parsed_applied_at
    if body.notes is not None:
        app.notes = body.notes
    await db.commit()
    return {"status": "updated"}


@router.delete("/{app_id}", status_code=204)
async def delete_application(
    app_id: str,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    result = await db.execute(
        select(Application).where(
            Application.id == app_id, Application.user_id == current_user.id
        )
    )
    app = result.scalar_one_or_none()
    if not app:
        raise HTTPException(status_code=404, detail="Application not found")
    await db.delete(app)
    await db.commit()
