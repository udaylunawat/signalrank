import ctypes
import json
import os
import secrets
import sys
from pathlib import Path
from typing import Annotated, Any

from pydantic import field_validator
from pydantic_settings import BaseSettings, NoDecode, SettingsConfigDict

APP_ID = "app.signalrank.desktop"
LOW_MEMORY_RAM_THRESHOLD_GB = 8.0


def detect_total_ram_bytes() -> int | None:
    """Detect total physical RAM in bytes without external dependencies."""
    if sys.platform.startswith("win"):
        try:
            class _MemoryStatusEx(ctypes.Structure):
                _fields_ = [
                    ("dwLength", ctypes.c_ulong),
                    ("dwMemoryLoad", ctypes.c_ulong),
                    ("ullTotalPhys", ctypes.c_ulonglong),
                    ("ullAvailPhys", ctypes.c_ulonglong),
                    ("ullTotalPageFile", ctypes.c_ulonglong),
                    ("ullAvailPageFile", ctypes.c_ulonglong),
                    ("ullTotalVirtual", ctypes.c_ulonglong),
                    ("ullAvailVirtual", ctypes.c_ulonglong),
                    ("sullAvailExtendedVirtual", ctypes.c_ulonglong),
                ]

            status = _MemoryStatusEx()
            status.dwLength = ctypes.sizeof(_MemoryStatusEx)
            if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
                total = int(status.ullTotalPhys)
                return total if total > 0 else None
        except Exception:
            return None
        return None

    try:
        pages = os.sysconf("SC_PHYS_PAGES")
        page_size = os.sysconf("SC_PAGE_SIZE")
        if isinstance(pages, int) and isinstance(page_size, int) and pages > 0 and page_size > 0:
            return pages * page_size
    except Exception:
        pass
    return None


def detect_total_ram_gb() -> float | None:
    """Detect total physical RAM in GiB rounded to 1 decimal place."""
    total_bytes = detect_total_ram_bytes()
    if total_bytes is None or total_bytes <= 0:
        return None
    return round(total_bytes / (1024**3), 1)


def normalize_low_memory_mode(value: Any) -> str:
    """Normalize low-memory preference to 'auto', 'on', or 'off'."""
    if isinstance(value, bool):
        return "on" if value else "off"
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        if value == 1:
            return "on"
        if value == 0:
            return "off"
        return "auto"
    if isinstance(value, str):
        cleaned = value.strip().lower()
        if cleaned in {"on", "true", "1", "yes"}:
            return "on"
        if cleaned in {"off", "false", "0", "no"}:
            return "off"
    return "auto"


def resolve_effective_low_memory_mode(
    user_mode: str | None = None,
    env_mode: str | None = None,
    total_ram_gb: float | None = None,
) -> bool:
    """Resolve effective low-memory mode with 3-tier precedence:
    user_mode ('on'/'off') > env_mode ('on'/'off') > hardware RAM <= 8.0 GiB.
    """
    norm_user = normalize_low_memory_mode(user_mode)
    if norm_user == "on":
        return True
    if norm_user == "off":
        return False

    norm_env = normalize_low_memory_mode(env_mode)
    if norm_env == "on":
        return True
    if norm_env == "off":
        return False

    ram_gb = detect_total_ram_gb() if total_ram_gb is None else total_ram_gb
    if ram_gb is None:
        return False
    return float(ram_gb) <= LOW_MEMORY_RAM_THRESHOLD_GB


def desktop_data_dir(configured: str | None = None) -> Path:
    value = (
        configured
        if configured is not None
        else os.getenv("SIGNALRANK_APP_DATA_DIR", "")
    )
    if value:
        root = Path(value).expanduser()
    elif sys.platform == "darwin":
        root = Path.home() / "Library" / "Application Support" / APP_ID
    elif sys.platform.startswith("win"):
        root = Path(os.getenv("APPDATA", str(Path.home()))) / APP_ID
    else:
        data_home = Path(
            os.getenv("XDG_DATA_HOME", str(Path.home() / ".local" / "share"))
        )
        root = data_home / APP_ID
    root.mkdir(parents=True, exist_ok=True)
    return root


def _is_desktop_environment() -> bool:
    return os.getenv("SIGNALRANK_MODE", "").strip().lower() == "desktop"


def _default_database_url() -> str:
    if _is_desktop_environment():
        return f"sqlite+aiosqlite:///{desktop_data_dir() / 'signalrank.db'}"
    return "postgresql+asyncpg://postgres:postgres@localhost:5432/signalrank"


def load_or_create_desktop_install_secret(
    configured_data_dir: str | None = None,
    *,
    require_desktop_env: bool = False,
) -> str:
    if require_desktop_env and not _is_desktop_environment():
        return ""
    path = desktop_data_dir(configured_data_dir) / "install-secret"
    try:
        existing = path.read_text(encoding="utf-8").strip()
    except FileNotFoundError:
        existing = ""
    if len(existing) >= 32:
        return existing

    secret = secrets.token_urlsafe(48)
    try:
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        existing = path.read_text(encoding="utf-8").strip()
        if len(existing) >= 32:
            return existing
        path.unlink(missing_ok=True)
        return load_or_create_desktop_install_secret(configured_data_dir)
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        handle.write(secret)
    return secret


_BACKEND_ENV_FILE = Path(__file__).resolve().parent.parent / ".env"


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=(".env", str(_BACKEND_ENV_FILE)),
        extra="ignore",
    )

    signalrank_mode: str = "server"
    signalrank_app_data_dir: str = ""
    signalrank_desktop_bootstrap_token: str = ""
    signalrank_low_memory_mode: str = "auto"
    low_memory_mode: str = "auto"
    database_url: str = _default_database_url()
    nextauth_secret: str = load_or_create_desktop_install_secret(
        require_desktop_env=True
    )
    environment: str = "development"
    allowed_origins: Annotated[list[str], NoDecode] = ["http://localhost:3000"]
    openrouter_api_key: str = ""
    desktop_busy_timeout_ms: int = 10_000
    company_enrichment_timeout_seconds: float = 30.0
    desktop_company_enrichment_limit: int = 15
    desktop_company_enrichment_timeout_seconds: float = 45.0
    job_enrichment_limit: int = 24
    job_enrichment_timeout_seconds: float = 30.0
    desktop_job_enrichment_limit: int = 12
    desktop_job_enrichment_timeout_seconds: float = 35.0

    @field_validator("signalrank_low_memory_mode", "low_memory_mode", mode="before")
    @classmethod
    def parse_low_memory_mode(cls, value):
        return normalize_low_memory_mode(value)

    def is_low_memory_mode(self, user_mode: str | None = None) -> bool:
        env_raw = os.getenv("SIGNALRANK_LOW_MEMORY_MODE")
        if env_raw is not None and env_raw.strip() != "":
            env_mode = normalize_low_memory_mode(env_raw)
        else:
            env_mode = normalize_low_memory_mode(
                self.signalrank_low_memory_mode
                if normalize_low_memory_mode(self.signalrank_low_memory_mode) != "auto"
                else self.low_memory_mode
            )
        return resolve_effective_low_memory_mode(
            user_mode=user_mode,
            env_mode=env_mode,
        )

    @field_validator("allowed_origins", mode="before")
    @classmethod
    def parse_origins(cls, value):
        if not isinstance(value, str):
            return value
        text = value.strip()
        if text.startswith("["):
            try:
                parsed = json.loads(text)
            except json.JSONDecodeError:
                parsed = None
            if isinstance(parsed, list):
                return [str(item).strip() for item in parsed if str(item).strip()]
        return [item.strip() for item in text.split(",") if item.strip()]


settings = Settings()
if settings.signalrank_mode.strip().lower() == "desktop":
    settings.database_url = (
        f"sqlite+aiosqlite:///"
        f"{desktop_data_dir(settings.signalrank_app_data_dir) / 'signalrank.db'}"
    )
    settings.nextauth_secret = load_or_create_desktop_install_secret(
        settings.signalrank_app_data_dir
    )
    settings.openrouter_api_key = ""


def is_desktop_mode() -> bool:
    return settings.signalrank_mode.strip().lower() == "desktop"


def configured_desktop_data_dir() -> Path:
    return desktop_data_dir(settings.signalrank_app_data_dir)
