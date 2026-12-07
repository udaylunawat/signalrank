from copy import deepcopy
from datetime import datetime, timezone
import hashlib

from fastapi import Depends, HTTPException, Request, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from api.auth import decode_token
from api.database import get_db
from api.models import Profile, User

bearer = HTTPBearer()


def is_extension_accessible_path(path: str) -> bool:
    return (
        path.startswith("/api/extension/")
        or path.startswith("/api/resume/tailor")
        or path == "/api/applications"
        or path.startswith("/api/applications/")
    )


def hash_extension_token(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


async def _resolve_extension_user(token: str, db: AsyncSession) -> User:
    token_hash = hash_extension_token(token)
    result = await db.execute(select(Profile))
    profiles = result.scalars().all()
    matched_profile: Profile | None = None
    matched_index: int = -1

    for profile in profiles:
        overrides = profile.config_overrides or {}
        tokens = overrides.get("extension_tokens")
        if not isinstance(tokens, list):
            continue
        for idx, entry in enumerate(tokens):
            if not isinstance(entry, dict):
                continue
            if entry.get("token_hash") == token_hash and not entry.get("revoked_at"):
                matched_profile = profile
                matched_index = idx
                break
        if matched_profile is not None:
            break

    if matched_profile is None:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid or revoked extension token",
        )

    overrides = deepcopy(matched_profile.config_overrides or {})
    overrides["extension_tokens"][matched_index]["last_used_at"] = datetime.now(
        timezone.utc
    ).isoformat()
    matched_profile.config_overrides = overrides
    await db.commit()

    user_result = await db.execute(
        select(User).where(User.id == matched_profile.user_id)
    )
    user = user_result.scalar_one_or_none()
    if not user:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED, detail="User not found"
        )
    return user


async def get_current_user(
    request: Request,
    credentials: HTTPAuthorizationCredentials = Depends(bearer),
    db: AsyncSession = Depends(get_db),
) -> User:
    raw_token = credentials.credentials
    if raw_token.startswith("sr_ext_"):
        if not is_extension_accessible_path(request.url.path):
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Extension token not allowed on this route",
            )
        return await _resolve_extension_user(raw_token, db)

    payload = decode_token(raw_token)
    user_id = payload.get("sub")
    if not user_id:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid token"
        )
    result = await db.execute(select(User).where(User.id == user_id))
    user = result.scalar_one_or_none()
    if not user:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED, detail="User not found"
        )
    return user


async def get_session_user(
    request: Request,
    credentials: HTTPAuthorizationCredentials = Depends(bearer),
    db: AsyncSession = Depends(get_db),
) -> User:
    if credentials.credentials.startswith("sr_ext_"):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="User session required",
        )
    return await get_current_user(request=request, credentials=credentials, db=db)
