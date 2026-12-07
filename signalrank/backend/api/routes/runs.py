import asyncio
import json
from datetime import datetime
from typing import Any

from batch.worker import (
    build_run_event_payload,
    subscribe_run_events,
    wake_worker,
)
from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from api.database import get_db
from api.deps import get_current_user
from api.models import Run, User

router = APIRouter(prefix="/api/runs", tags=["runs"])

SSE_HEARTBEAT_SECONDS = 15.0
TERMINAL_RUN_STATUSES = {"success", "partial", "failed", "cancelled"}


class SourceTelemetryResponse(BaseModel):
    source: str
    query: str | None = None
    location: str | None = None
    status: str
    jobs_found: int
    jobs_persisted: int
    duration_ms: int | None = None
    error_summary: str | None = None
    started_at: datetime
    finished_at: datetime


class RunResponse(BaseModel):
    run_id: str
    status: str
    stage: str
    phase: str | None = None
    progress: int
    job_count: int | None = None
    strong_count: int | None = None
    source_counts: dict[str, int] | None = None
    force_refresh: bool = False
    error_summary: str | None = None
    started_at: str | None = None
    finished_at: str | None = None
    attempt_count: int = 0
    sources: list[SourceTelemetryResponse] = Field(default_factory=list)


def _response(run: Run) -> RunResponse:
    telemetry = sorted(
        run.source_telemetry,
        key=lambda item: (item.started_at, item.source, item.query or ""),
    )
    return RunResponse(
        run_id=run.id,
        status=run.status,
        stage=run.stage,
        phase=getattr(run, "phase", None),
        progress=run.progress,
        job_count=run.job_count,
        strong_count=getattr(run, "strong_count", None),
        source_counts=getattr(run, "source_counts_json", None),
        force_refresh=bool(getattr(run, "force_refresh", False)),
        error_summary=run.error_summary,
        started_at=str(run.started_at) if run.started_at else None,
        finished_at=str(run.finished_at) if run.finished_at else None,
        attempt_count=run.attempt_count,
        sources=[
            SourceTelemetryResponse(
                source=item.source,
                query=item.query,
                location=item.location,
                status=item.status,
                jobs_found=item.jobs_found,
                jobs_persisted=item.jobs_persisted,
                duration_ms=item.duration_ms,
                error_summary=item.error_summary,
                started_at=item.started_at,
                finished_at=item.finished_at,
            )
            for item in telemetry
        ],
    )


def _run_event_snapshot(run: Run) -> dict[str, Any]:
    phase = getattr(run, "phase", None)
    results_ready = (
        run.status in {"success", "partial"}
        or phase in {"phase1_ready", "phase2_enriching", "complete"}
    )
    results_version = 1 if results_ready else 0
    return build_run_event_payload(
        run_id=run.id,
        status=run.status,
        stage=run.stage,
        phase=phase,
        progress=run.progress,
        job_count=run.job_count,
        strong_count=getattr(run, "strong_count", None),
        source_counts=getattr(run, "source_counts_json", None),
        results_ready=results_ready,
        results_version=results_version,
        error_summary=run.error_summary,
        finished_at=run.finished_at,
    )


def _format_sse(event_name: str, payload: dict[str, Any]) -> str:
    return f"event: {event_name}\ndata: {json.dumps(payload, default=str)}\n\n"


async def _load_run(db: AsyncSession, run_id: str, user_id: str) -> Run | None:
    result = await db.execute(
        select(Run)
        .options(selectinload(Run.source_telemetry))
        .where(Run.id == run_id, Run.user_id == user_id)
    )
    return result.scalar_one_or_none()


@router.post("/trigger", status_code=202)
async def trigger_run(
    force_refresh: bool = Query(False),
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    await db.execute(
        select(User.id).where(User.id == current_user.id).with_for_update()
    )
    active_result = await db.execute(
        select(Run)
        .where(
            Run.user_id == current_user.id,
            Run.status.in_(("pending", "running")),
        )
        .order_by(Run.started_at.desc())
        .limit(1)
    )
    active_run = active_result.scalar_one_or_none()
    if active_run is not None:
        if (
            force_refresh
            and active_run.status == "pending"
            and hasattr(active_run, "force_refresh")
        ):
            active_run.force_refresh = True
        await db.commit()
        wake_worker()
        return {
            "run_id": active_run.id,
            "status": active_run.status,
            "stage": active_run.stage,
            "progress": active_run.progress,
            "coalesced": True,
        }

    run_kwargs: dict[str, Any] = {
        "user_id": current_user.id,
        "status": "pending",
        "stage": "queued",
        "progress": 0,
    }
    if hasattr(Run, "force_refresh"):
        run_kwargs["force_refresh"] = force_refresh
    run = Run(**run_kwargs)
    db.add(run)
    await db.commit()
    await db.refresh(run)
    wake_worker()

    return {
        "run_id": run.id,
        "status": run.status,
        "stage": run.stage,
        "progress": run.progress,
        "coalesced": False,
    }


@router.get("/latest", response_model=RunResponse)
async def get_latest_run(
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    result = await db.execute(
        select(Run)
        .options(selectinload(Run.source_telemetry))
        .where(Run.user_id == current_user.id)
        .order_by(Run.started_at.desc())
        .limit(1)
    )
    run = result.scalar_one_or_none()
    if not run:
        raise HTTPException(status_code=404, detail="No runs found")
    return _response(run)


@router.get("/{run_id}/status", response_model=RunResponse)
async def get_run_status(
    run_id: str,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    run = await _load_run(db, run_id, current_user.id)
    if not run:
        raise HTTPException(status_code=404, detail="Run not found")
    return _response(run)


@router.get("/{run_id}/events")
async def stream_run_events(
    run_id: str,
    request: Request,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    user_id = current_user.id
    run = (
        await db.execute(
            select(Run).where(Run.id == run_id, Run.user_id == user_id)
        )
    ).scalar_one_or_none()
    if not run:
        await db.rollback()
        raise HTTPException(status_code=404, detail="Run not found")

    initial_snapshot = _run_event_snapshot(run)
    await db.rollback()

    async def event_stream():
        try:
            async with subscribe_run_events(run_id) as queue:
                # Re-read once after subscribing so no transition between the
                # initial 404 check and queue registration can be missed.
                current = (
                    await db.execute(
                        select(Run).where(
                            Run.id == run_id, Run.user_id == user_id
                        )
                    )
                ).scalar_one_or_none()
                snapshot = (
                    _run_event_snapshot(current)
                    if current is not None
                    else initial_snapshot
                )
                await db.rollback()
                if snapshot["status"] in TERMINAL_RUN_STATUSES:
                    yield _format_sse("complete", snapshot)
                    return

                yield _format_sse("status", snapshot)

                while not await request.is_disconnected():
                    try:
                        event_name, payload = await asyncio.wait_for(
                            queue.get(),
                            timeout=SSE_HEARTBEAT_SECONDS,
                        )
                    except TimeoutError:
                        # Re-check DB in case a separate worker process finished the run
                        fresh = (
                            await db.execute(
                                select(Run).where(
                                    Run.id == run_id, Run.user_id == user_id
                                )
                            )
                        ).scalar_one_or_none()
                        fresh_snapshot = (
                            _run_event_snapshot(fresh) if fresh is not None else None
                        )
                        await db.rollback()
                        if fresh_snapshot is None:
                            return
                        if fresh_snapshot["status"] in TERMINAL_RUN_STATUSES:
                            yield _format_sse("complete", fresh_snapshot)
                            return
                        yield ": heartbeat\n\n"
                        continue

                    yield _format_sse(event_name, payload)
                    if (
                        event_name == "complete"
                        or payload.get("status") in TERMINAL_RUN_STATUSES
                    ):
                        return
        except asyncio.CancelledError:
            return

    return StreamingResponse(
        event_stream(),
        media_type="text/event-stream; charset=utf-8",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )
