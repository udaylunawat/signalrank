import asyncio
import logging
from contextlib import asynccontextmanager
import re

from batch.ingest import shutdown_jobspy_pools
from batch.worker import worker_loop
from fastapi import FastAPI, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from api.config import is_desktop_mode, settings
from api.database import AsyncSessionLocal, initialize_database
from api.deps import is_extension_accessible_path
from api.routes import (
    applications,
    auth,
    desktop,
    extension,
    feedback,
    jobs,
    onboarding,
    profile,
    resume,
    runs,
)

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)


async def _prewarm_embeddings() -> None:
    try:
        from domain.embeddings import prewarm_engine

        await prewarm_engine()
        logger.info("Embedding engine pre-warmed during startup")
    except asyncio.CancelledError:
        raise
    except Exception:
        logger.warning("Embedding engine pre-warm skipped", exc_info=True)


@asynccontextmanager
async def lifespan(app: FastAPI):
    await initialize_database()
    prewarm_task = asyncio.create_task(
        _prewarm_embeddings(), name="signalrank-embedding-prewarm"
    )
    worker_task = asyncio.create_task(
        worker_loop(AsyncSessionLocal), name="signalrank-durable-worker"
    )
    app.state.prewarm_task = prewarm_task
    app.state.worker_task = worker_task
    try:
        yield
    finally:
        prewarm_task.cancel()
        worker_task.cancel()
        for task in (prewarm_task, worker_task):
            try:
                await task
            except asyncio.CancelledError:
                pass
        shutdown_jobspy_pools()


app = FastAPI(title="SignalRank API", version="0.1.0", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.allowed_origins,
    allow_origin_regex=(
        r"^http://(?:localhost|127\.0\.0\.1):\d+$" if is_desktop_mode() else None
    ),
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.middleware("http")
async def enforce_desktop_loopback(request: Request, call_next):
    if not is_desktop_mode():
        return await call_next(request)

    if request.url.path.startswith("/api/auth/"):
        return JSONResponse(
            status_code=404, content={"detail": "Cloud authentication is disabled"}
        )

    client_host = request.client.host if request.client else ""
    if client_host not in {"127.0.0.1", "::1", "localhost", "testclient"}:
        return JSONResponse(status_code=403, content={"detail": "Loopback only"})

    host = request.headers.get("host", "").split(":", 1)[0].strip("[]").lower()
    if host not in {"127.0.0.1", "::1", "localhost"}:
        return JSONResponse(status_code=400, content={"detail": "Invalid host"})

    origin = request.headers.get("origin")
    if origin:
        from urllib.parse import urlparse

        if re.fullmatch(
            r"chrome-extension://[a-z0-9]{16,64}", origin
        ) and is_extension_accessible_path(request.url.path):
            pass
        else:
            origin_host = (urlparse(origin).hostname or "").lower()
            if origin_host not in {"127.0.0.1", "::1", "localhost"}:
                return JSONResponse(status_code=403, content={"detail": "Invalid origin"})
    return await call_next(request)


@app.middleware("http")
async def extension_cors_middleware(request: Request, call_next):
    origin = request.headers.get("origin")
    is_ext_origin = bool(
        origin and re.fullmatch(r"chrome-extension://[a-z0-9]{16,64}", origin)
    )
    if is_ext_origin and is_extension_accessible_path(request.url.path):
        if request.method == "OPTIONS":
            return Response(
                status_code=204,
                headers={
                    "Access-Control-Allow-Origin": origin,
                    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
                    "Access-Control-Allow-Headers": "Authorization, Content-Type",
                    "Vary": "Origin",
                },
            )
        response = await call_next(request)
        response.headers["Access-Control-Allow-Origin"] = origin
        response.headers["Vary"] = "Origin"
        return response
    return await call_next(request)


app.include_router(desktop.router)
app.include_router(auth.router)
app.include_router(profile.router)
app.include_router(runs.router)
app.include_router(jobs.router)
app.include_router(feedback.router)
app.include_router(applications.router)
app.include_router(onboarding.router)
app.include_router(resume.router)
app.include_router(extension.router)


@app.get("/health")
async def health():
    return {"status": "ok"}
