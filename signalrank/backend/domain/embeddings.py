# domain/embeddings.py
from __future__ import annotations

import asyncio
import gc
import hashlib
import importlib.util
import logging
import os
import sys
import threading
from collections.abc import Sequence
from pathlib import Path
from typing import Any

import numpy as np

logger = logging.getLogger(__name__)
_ENGINE: EmbeddingEngine | None = None
_ENGINE_LOCK = threading.Lock()

DEFAULT_MODEL_NAME = "sentence-transformers/all-MiniLM-L6-v2"
DEFAULT_EMBEDDING_DIM = 384
DEFAULT_MAX_CHARS = 1800
LOW_MEMORY_BATCH_SIZE = 32
LOW_MEMORY_TORCH_THREADS = 2


def _is_low_memory_for_embeddings(cfg: dict[str, Any] | None = None) -> bool:
    emb_cfg = (cfg or {}).get("embeddings", {}) if isinstance(cfg, dict) else {}
    if isinstance(emb_cfg, dict) and "low_memory" in emb_cfg and emb_cfg["low_memory"] is not None:
        return bool(emb_cfg["low_memory"])
    user_mode = (cfg or {}).get("low_memory_mode") if isinstance(cfg, dict) else None
    try:
        from api.config import settings

        return settings.is_low_memory_mode(user_mode)
    except Exception:
        return False


def _embedding_model_source(configured: str) -> str:
    explicit = os.getenv("SIGNALRANK_EMBEDDING_MODEL_PATH", "").strip()
    if explicit:
        return explicit
    bundle_root = getattr(sys, "_MEIPASS", "")
    if bundle_root:
        packaged = Path(bundle_root) / "models" / "all-MiniLM-L6-v2"
        if packaged.is_dir():
            return str(packaged)
    return configured


def fingerprint_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def embedding_model_cache_key(
    cfg: dict[str, Any] | None = None,
    *,
    model_name: str | None = None,
    normalize: bool = True,
    dim: int = DEFAULT_EMBEDDING_DIM,
) -> str:
    """Return a 32-char candidate-independent cache namespace keyed solely by model settings."""
    if cfg is not None:
        emb_cfg = cfg.get("embeddings", {})
        model_name = model_name or emb_cfg.get("model_name", DEFAULT_MODEL_NAME)
        dim = int(emb_cfg.get("embedding_dim", dim))
        normalize = bool(emb_cfg.get("text", {}).get("normalize_embeddings", normalize))
    else:
        model_name = model_name or DEFAULT_MODEL_NAME
    raw = f"{model_name}|dim={int(dim)}|norm={int(bool(normalize))}"
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:32]


def _module_available(name: str) -> bool:
    try:
        return importlib.util.find_spec(name) is not None
    except (ImportError, ValueError):
        return False


def _detect_torch_device() -> str:
    try:
        import torch

        if hasattr(torch.backends, "mps") and torch.backends.mps.is_available():
            return "mps"
        if torch.cuda.is_available():
            return "cuda"
    except Exception:
        pass
    return "cpu"


def _resolve_backend_and_device(
    configured_device: str, *, low_memory: bool = False
) -> tuple[str, str]:
    """Select the fastest available embedding backend and device."""
    env_requested = os.getenv("SIGNALRANK_EMBEDDING_DEVICE", "").strip().lower()
    requested = env_requested or (configured_device or "auto").strip().lower()
    if low_memory and not env_requested:
        # In Low Memory Mode, prefer lightweight CPU execution to avoid MPS/GPU
        # unified-memory allocator pool retention on <=8GB laptops.
        if _module_available("fastembed") and requested in {"auto", "fastembed"}:
            return "fastembed", "onnx"
        if requested in {"auto", "mps", "cuda", "cpu"}:
            return "torch", "cpu"
    if requested == "fastembed":
        if _module_available("fastembed"):
            return "fastembed", "onnx"
        return "torch", "cpu" if low_memory else _detect_torch_device()
    if requested == "onnx":
        if _module_available("onnxruntime") and _module_available("optimum"):
            return "onnx", "cpu"
        return "torch", "cpu" if low_memory else _detect_torch_device()
    if requested in {"cpu", "mps", "cuda"}:
        return "torch", requested

    # Auto-detection order: ONNX INT8 (fastembed / optimum-onnx) -> MPS -> CUDA -> CPU
    if _module_available("fastembed"):
        return "fastembed", "onnx"
    if _module_available("onnxruntime") and _module_available("optimum"):
        return "onnx", "cpu"
    return "torch", _detect_torch_device()


def _load_sentence_transformer(
    model_source: str,
    *,
    device: str,
    backend: str = "torch",
    use_fp16: bool = False,
):
    from sentence_transformers import SentenceTransformer

    kwargs: dict[str, Any] = {}
    if backend == "onnx":
        kwargs["backend"] = "onnx"
    else:
        kwargs["device"] = device
        if use_fp16:
            import torch

            kwargs["model_kwargs"] = {"dtype": torch.float16}

    is_local_path = Path(model_source).exists()
    if not is_local_path:
        try:
            return SentenceTransformer(model_source, local_files_only=True, **kwargs)
        except Exception:
            logger.debug(
                "[EMBED] Local cache miss for %s; falling back to Hub download",
                model_source,
            )

    try:
        return SentenceTransformer(model_source, **kwargs)
    except TypeError:
        # Older/mocked SentenceTransformer signatures may not accept model_kwargs/backend
        kwargs.pop("model_kwargs", None)
        kwargs.pop("backend", None)
        return SentenceTransformer(model_source, device=device)


def reset_embedding_engine() -> None:
    """Clear the singleton embedding engine (intended for tests)."""
    global _ENGINE
    with _ENGINE_LOCK:
        _ENGINE = None


def unload_embedding_engine() -> None:
    """Release the singleton embedding engine and reclaim accelerator/Python memory."""
    global _ENGINE
    with _ENGINE_LOCK:
        engine = _ENGINE
        _ENGINE = None
        if engine is not None:
            try:
                engine.model = None
                engine._fastembed_model = None
                engine._initialized = False
            except Exception:
                pass
    gc.collect()
    torch_mod = sys.modules.get("torch")
    if torch_mod is not None:
        try:
            mps_mod = getattr(torch_mod, "mps", None)
            backends_mps = getattr(getattr(torch_mod, "backends", None), "mps", None)
            if (
                mps_mod is not None
                and backends_mps is not None
                and backends_mps.is_available()
                and hasattr(mps_mod, "empty_cache")
            ):
                mps_mod.empty_cache()
        except Exception:
            pass


class EmbeddingEngine:
    def __new__(cls, cfg):
        global _ENGINE
        if _ENGINE is not None:
            return _ENGINE
        with _ENGINE_LOCK:
            if _ENGINE is None:
                _ENGINE = super().__new__(cls)
            return _ENGINE

    def __init__(self, cfg):
        if getattr(self, "_initialized", False):
            return
        with _ENGINE_LOCK:
            if getattr(self, "_initialized", False):
                return

            emb_cfg = cfg["embeddings"]
            low_memory = _is_low_memory_for_embeddings(cfg)
            self.low_memory = low_memory
            self.model_name = emb_cfg["model_name"]
            self.embedding_dim = int(emb_cfg.get("embedding_dim", DEFAULT_EMBEDDING_DIM))
            self.normalize = bool(emb_cfg["text"].get("normalize_embeddings", True))
            configured_batch_size = max(1, int(emb_cfg.get("batch_size", 128)))
            self.batch_size = (
                min(configured_batch_size, LOW_MEMORY_BATCH_SIZE)
                if low_memory
                else configured_batch_size
            )
            model_source = _embedding_model_source(self.model_name)
            configured_device = str(emb_cfg.get("device", "auto"))

            backend, device = _resolve_backend_and_device(
                configured_device, low_memory=low_memory
            )
            self.backend = backend
            self.device = device
            self._use_fp16 = backend == "torch" and device == "mps"
            self._fastembed_model = None
            self.model = None

            if low_memory and self.backend == "torch":
                try:
                    import torch

                    torch.set_num_threads(LOW_MEMORY_TORCH_THREADS)
                except Exception:
                    pass

            logger.info(
                "[EMBED] Loading model=%s backend=%s device=%s fp16=%s normalize=%s low_memory=%s batch_size=%d",
                self.model_name,
                self.backend,
                self.device,
                self._use_fp16,
                self.normalize,
                self.low_memory,
                self.batch_size,
            )

            if self.backend == "fastembed":
                try:
                    from fastembed import TextEmbedding

                    self._fastembed_model = TextEmbedding(model_name=self.model_name)
                    self._initialized = True
                    logger.info("[EMBED] FastEmbed ONNX model loaded successfully")
                    return
                except Exception as exc:
                    logger.warning(
                        "[EMBED] FastEmbed load failed (%s); falling back to torch",
                        exc,
                    )
                    self.backend = "torch"
                    self.device = _detect_torch_device()
                    self._use_fp16 = self.device == "mps"

            if self.backend == "onnx":
                try:
                    self.model = _load_sentence_transformer(
                        model_source,
                        device="cpu",
                        backend="onnx",
                        use_fp16=False,
                    )
                    self._initialized = True
                    logger.info("[EMBED] SentenceTransformer ONNX model loaded")
                    return
                except Exception as exc:
                    logger.warning(
                        "[EMBED] ONNX backend failed (%s); falling back to torch",
                        exc,
                    )
                    self.backend = "torch"
                    self.device = _detect_torch_device()
                    self._use_fp16 = self.device == "mps"

            try:
                self.model = _load_sentence_transformer(
                    model_source,
                    device=self.device,
                    backend="torch",
                    use_fp16=self._use_fp16,
                )
            except Exception as exc:
                if self.device != "cpu":
                    logger.warning(
                        "[EMBED] Load on %s failed (%s); falling back to cpu",
                        self.device,
                        exc,
                    )
                    self.device = "cpu"
                    self._use_fp16 = False
                    self.model = _load_sentence_transformer(
                        model_source,
                        device="cpu",
                        backend="torch",
                        use_fp16=False,
                    )
                else:
                    raise

            self._initialized = True
            logger.info("[EMBED] Model loaded successfully on %s", self.device)

    def embed(self, texts: Sequence[str]) -> np.ndarray:
        text_list = list(texts)
        if not text_list:
            return np.zeros((0, self.embedding_dim), dtype=np.float32)

        logger.info("[EMBED] Encoding %d texts (%s/%s)", len(text_list), self.backend, self.device)

        if self._fastembed_model is not None:
            raw_vecs = list(
                self._fastembed_model.embed(text_list, batch_size=self.batch_size)
            )
            arr = np.ascontiguousarray(raw_vecs, dtype=np.float32)
        else:
            batch_size = self.batch_size
            try:
                import torch

                with torch.inference_mode():
                    vecs = self.model.encode(
                        text_list,
                        batch_size=batch_size,
                        normalize_embeddings=self.normalize,
                        show_progress_bar=False,
                    )
            except ImportError:
                vecs = self.model.encode(
                    text_list,
                    batch_size=batch_size,
                    normalize_embeddings=self.normalize,
                    show_progress_bar=False,
                )
            arr = np.ascontiguousarray(vecs, dtype=np.float32)

        if arr.ndim == 1:
            arr = arr.reshape(1, -1)
        if self.normalize and arr.size > 0:
            # Always re-normalize in float32 to eliminate fp16/quantized norm drift
            norms = np.linalg.norm(arr, axis=1, keepdims=True)
            arr = arr / np.maximum(norms, 1e-12)
        return np.ascontiguousarray(arr, dtype=np.float32)


def _embed_sync(texts: list[str], cfg: dict[str, Any]) -> np.ndarray:
    return EmbeddingEngine(cfg).embed(texts)


async def embed_texts_async(
    texts: Sequence[str], cfg: dict[str, Any]
) -> np.ndarray:
    """Run model load + embedding off the asyncio event loop."""
    text_list = list(texts)
    dim = int(cfg.get("embeddings", {}).get("embedding_dim", DEFAULT_EMBEDDING_DIM))
    if not text_list:
        return np.zeros((0, dim), dtype=np.float32)
    return await asyncio.to_thread(_embed_sync, text_list, cfg)


def _prewarm_sync(cfg: dict[str, Any]) -> EmbeddingEngine:
    engine = EmbeddingEngine(cfg)
    engine.embed(["warmup"])
    return engine


async def prewarm_engine(cfg: dict[str, Any] | None = None) -> EmbeddingEngine:
    """Async FastAPI lifespan hook to load and warm up the embedding model off the event loop."""
    if cfg is None:
        from batch.context import load_base_config

        cfg = load_base_config()
    return await asyncio.to_thread(_prewarm_sync, cfg)


def build_job_embedding_text(
    *,
    title: str,
    description: str,
    cfg: dict[str, Any],
    enriched_skills: Sequence[str] | None = None,
    canonical_skills: Sequence[str] | None = None,  # Deprecated; ignored (candidate-independent)
) -> str:
    """Build candidate-independent text for job embedding.

    Note: ``canonical_skills`` is accepted only for backward signature compatibility
    and intentionally ignored so job embeddings are shared across all users/profiles.
    """
    _ = canonical_skills
    max_chars = int(
        cfg.get("embeddings", {}).get("text", {}).get("max_chars", DEFAULT_MAX_CHARS)
    )

    clean_title = (title or "").strip()
    raw_desc = (description or "").lstrip()[: max_chars * 2]
    clean_desc = " ".join(raw_desc.split())[:max_chars]

    if enriched_skills:
        clean_skills = sorted(
            {str(skill).strip() for skill in enriched_skills if str(skill).strip()}
        )
        if clean_skills:
            return (
                f"ROLE: {clean_title}\n"
                f"RESPONSIBILITIES: {clean_desc}\n"
                f"REQUIRED_SKILLS: {', '.join(clean_skills)}"
            )

    return f"ROLE: {clean_title}\nRESPONSIBILITIES: {clean_desc}"


def build_resume_embedding_text(*, resume_text, distilled):
    return distilled or resume_text
