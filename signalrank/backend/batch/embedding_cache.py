from __future__ import annotations

import json
import threading
from collections.abc import Sequence
from typing import Any
from weakref import WeakKeyDictionary

import numpy as np
from sqlalchemy import literal_column, select
from sqlalchemy.dialects.postgresql import insert as postgresql_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.ext.asyncio import AsyncSession

from api.db_types import gen_uuid
from api.models import Embedding
from domain.embeddings import (
    DEFAULT_EMBEDDING_DIM,
    build_job_embedding_text,
    embed_texts_async,
    embedding_model_cache_key,
    fingerprint_text,
)

_MAX_SLAB_ENTRIES = 32_768
LOW_MEMORY_MAX_SLAB_ENTRIES = 4_096
_INITIAL_SLAB_CAPACITY = 4_096


def _effective_max_slab_entries(low_memory: bool | None = None) -> int:
    if low_memory is None:
        try:
            from api.config import settings

            low_memory = settings.is_low_memory_mode()
        except Exception:
            low_memory = False
    return LOW_MEMORY_MAX_SLAB_ENTRIES if low_memory else _MAX_SLAB_ENTRIES


class _VectorSlab:
    """Contiguous float32 in-memory vector cache with C-speed batch gather."""

    def __init__(self, dim: int, max_entries: int = _MAX_SLAB_ENTRIES):
        self.dim = dim
        self.max_entries = max_entries
        self._lock = threading.Lock()
        initial_cap = max(1, min(_INITIAL_SLAB_CAPACITY, max_entries))
        self._buf = np.empty((initial_cap, dim), dtype=np.float32)
        self._index: dict[tuple[str, str], int] = {}
        self._size = 0

    def _ensure_capacity(self, needed: int) -> None:
        if needed <= self._buf.shape[0]:
            return
        if needed > self.max_entries and self._size > 0:
            # Evict oldest entries while preserving contiguous layout and max_entries bound
            keep_from = max(self._size // 2, min(self._size, needed - self.max_entries))
            kept = self._size - keep_from
            if kept > 0:
                self._buf[:kept] = self._buf[keep_from : self._size]
            self._index = {
                key: idx - keep_from
                for key, idx in self._index.items()
                if idx >= keep_from
            }
            self._size = kept
            needed -= keep_from
            if needed <= self._buf.shape[0]:
                return
        new_cap = self._buf.shape[0]
        while new_cap < needed:
            new_cap = min(max(new_cap * 2, needed), max(self.max_entries, needed))
            if new_cap >= needed:
                break
        grown = np.empty((new_cap, self.dim), dtype=np.float32)
        if self._size > 0:
            grown[: self._size] = self._buf[: self._size]
        self._buf = grown

    def get_into(
        self, namespace: str, fps: Sequence[str], out: np.ndarray
    ) -> list[int]:
        hit_dst: list[int] = []
        hit_src: list[int] = []
        misses: list[int] = []
        with self._lock:
            index = self._index
            for pos, fp in enumerate(fps):
                row = index.get((namespace, fp))
                if row is None:
                    misses.append(pos)
                else:
                    hit_dst.append(pos)
                    hit_src.append(row)
            if hit_dst:
                out[hit_dst] = self._buf[hit_src]
        return misses

    def get_dict(self, namespace: str, fps: Sequence[str]) -> tuple[dict[str, np.ndarray], list[str]]:
        hits: dict[str, np.ndarray] = {}
        misses: list[str] = []
        with self._lock:
            index = self._index
            buf = self._buf
            for fp in fps:
                row = index.get((namespace, fp))
                if row is None:
                    misses.append(fp)
                else:
                    hits[fp] = buf[row].copy()
        return hits, misses

    def put_many(
        self,
        namespace: str,
        fps: Sequence[str],
        vectors: Sequence[np.ndarray],
        *,
        overwrite: bool = False,
    ) -> None:
        if not fps:
            return
        with self._lock:
            to_append_keys: list[tuple[str, str]] = []
            to_append_vecs: list[np.ndarray] = []
            for fp, vec in zip(fps, vectors):
                if vec.shape != (self.dim,):
                    continue
                key = (namespace, fp)
                existing = self._index.get(key)
                if existing is not None:
                    if overwrite:
                        self._buf[existing] = vec
                    continue
                to_append_keys.append(key)
                to_append_vecs.append(vec)
            if not to_append_keys:
                return
            self._ensure_capacity(self._size + len(to_append_keys))
            start = self._size
            end = start + len(to_append_keys)
            self._buf[start:end] = np.asarray(to_append_vecs, dtype=np.float32)
            for offset, key in enumerate(to_append_keys):
                self._index[key] = start + offset
            self._size = end

    def clear(self) -> None:
        with self._lock:
            self._index.clear()
            self._size = 0
            initial_cap = max(1, min(_INITIAL_SLAB_CAPACITY, self.max_entries))
            self._buf = np.empty((initial_cap, self.dim), dtype=np.float32)

    def set_max_entries(self, max_entries: int) -> None:
        target = max(1, int(max_entries))
        with self._lock:
            self.max_entries = target
            if self._size > target:
                keep_from = self._size - target
                kept_buf = np.empty((target, self.dim), dtype=np.float32)
                kept_buf[:] = self._buf[keep_from : self._size]
                self._buf = kept_buf
                self._index = {
                    key: idx - keep_from
                    for key, idx in self._index.items()
                    if idx >= keep_from
                }
                self._size = target
            elif self._buf.shape[0] > target:
                shrunk = np.empty((target, self.dim), dtype=np.float32)
                if self._size > 0:
                    shrunk[: self._size] = self._buf[: self._size]
                self._buf = shrunk


_SLABS_LOCK = threading.Lock()
_SLABS_BY_ENGINE: WeakKeyDictionary[Any, dict[int, _VectorSlab]] = WeakKeyDictionary()
_FALLBACK_SLABS: dict[int, dict[int, _VectorSlab]] = {}


def _slab_for_session(
    db: AsyncSession, dim: int, *, low_memory: bool | None = None
) -> _VectorSlab:
    bind = db.get_bind()
    scope = getattr(bind, "engine", bind)
    target_max = _effective_max_slab_entries(low_memory)
    with _SLABS_LOCK:
        try:
            by_dim = _SLABS_BY_ENGINE.get(scope)
            if by_dim is None:
                by_dim = {}
                _SLABS_BY_ENGINE[scope] = by_dim
        except TypeError:
            scope_id = id(scope)
            by_dim = _FALLBACK_SLABS.setdefault(scope_id, {})
        slab = by_dim.get(dim)
        if slab is None:
            slab = _VectorSlab(dim, max_entries=target_max)
            by_dim[dim] = slab
        elif slab.max_entries != target_max:
            slab.set_max_entries(target_max)
        return slab


def clear_memory_cache() -> None:
    """Clear all in-memory vector cache slabs (intended for tests and benchmarks)."""
    with _SLABS_LOCK:
        for by_dim in list(_SLABS_BY_ENGINE.values()):
            for slab in by_dim.values():
                slab.clear()
        _SLABS_BY_ENGINE.clear()
        for by_dim in _FALLBACK_SLABS.values():
            for slab in by_dim.values():
                slab.clear()
        _FALLBACK_SLABS.clear()


def _decode_raw_vector(raw: Any) -> np.ndarray:
    if isinstance(raw, (bytes, bytearray, memoryview)):
        return np.frombuffer(raw, dtype="<f2").astype(np.float32)
    if isinstance(raw, str):
        return np.asarray(json.loads(raw), dtype=np.float32)
    return np.asarray(raw, dtype=np.float32)


class PgEmbeddingCache:
    def __init__(
        self,
        db: AsyncSession,
        cfg_fp: str | None = None,
        *,
        model_name: str | None = None,
        dim: int = DEFAULT_EMBEDDING_DIM,
        normalize: bool = True,
        low_memory: bool | None = None,
    ):
        self.db = db
        self.dim = int(dim)
        self.normalize = bool(normalize)
        self.low_memory = low_memory
        if cfg_fp is not None:
            self.cfg_fp = cfg_fp
        else:
            self.cfg_fp = embedding_model_cache_key(
                model_name=model_name, normalize=self.normalize, dim=self.dim
            )

    @classmethod
    def for_config(cls, db: AsyncSession, cfg: dict[str, Any]) -> PgEmbeddingCache:
        """Create a candidate-independent embedding cache keyed solely by model config."""
        emb_cfg = cfg.get("embeddings", {})
        dim = int(emb_cfg.get("embedding_dim", DEFAULT_EMBEDDING_DIM))
        normalize = bool(emb_cfg.get("text", {}).get("normalize_embeddings", True))
        low_mem = emb_cfg.get("low_memory") if isinstance(emb_cfg, dict) else None
        return cls(
            db,
            cfg_fp=embedding_model_cache_key(cfg),
            dim=dim,
            normalize=normalize,
            low_memory=bool(low_mem) if low_mem is not None else None,
        )

    def _is_sqlite(self) -> bool:
        return self.db.get_bind().dialect.name == "sqlite"

    async def _query_db_vectors(
        self, fingerprints: Sequence[str]
    ) -> dict[str, np.ndarray]:
        if not fingerprints:
            return {}
        sqlite = self._is_sqlite()
        vec_col = (
            literal_column("embeddings.vector").label("raw_vector")
            if sqlite
            else Embedding.vector.label("raw_vector")
        )
        found: dict[str, np.ndarray] = {}
        for start in range(0, len(fingerprints), 500):
            chunk = fingerprints[start : start + 500]
            result = await self.db.execute(
                select(Embedding.text_fp, vec_col).where(
                    Embedding.text_fp.in_(chunk),
                    Embedding.cfg_fp == self.cfg_fp,
                )
            )
            for fp, raw_vec in result.all():
                if raw_vec is None:
                    continue
                found[fp] = _decode_raw_vector(raw_vec)
        return found

    async def fetch(self, text_fps: Sequence[str]) -> dict[str, list[float]]:
        if not text_fps:
            return {}
        fingerprints = list(dict.fromkeys(text_fps))
        slab = _slab_for_session(self.db, self.dim, low_memory=self.low_memory)
        mem_hits, db_lookup = slab.get_dict(self.cfg_fp, fingerprints)

        vectors: dict[str, list[float]] = {
            fp: vec.tolist() for fp, vec in mem_hits.items()
        }
        if db_lookup:
            db_hits = await self._query_db_vectors(db_lookup)
            if db_hits:
                slab.put_many(
                    self.cfg_fp,
                    list(db_hits.keys()),
                    list(db_hits.values()),
                    overwrite=False,
                )
                for fp, vec in db_hits.items():
                    vectors[fp] = vec.tolist()
        return vectors

    async def fetch_matrix(
        self, text_fps: Sequence[str]
    ) -> tuple[np.ndarray, list[int]]:
        """Fetch cached vectors directly into a contiguous float32 matrix.

        Returns ``(matrix, miss_indices)`` where ``matrix`` has shape
        ``(len(text_fps), self.dim)`` and ``miss_indices`` lists positions absent
        from both the in-memory slab and the database.
        """
        n = len(text_fps)
        if n == 0:
            return np.zeros((0, self.dim), dtype=np.float32), []

        matrix = np.zeros((n, self.dim), dtype=np.float32)
        slab = _slab_for_session(self.db, self.dim, low_memory=self.low_memory)
        mem_misses = slab.get_into(self.cfg_fp, text_fps, matrix)
        if not mem_misses:
            return matrix, []

        unique_miss_fps = list(dict.fromkeys(text_fps[idx] for idx in mem_misses))
        db_hits = await self._query_db_vectors(unique_miss_fps)
        if db_hits:
            slab.put_many(
                self.cfg_fp,
                list(db_hits.keys()),
                list(db_hits.values()),
                overwrite=False,
            )

        still_missing: list[int] = []
        for idx in mem_misses:
            vec = db_hits.get(text_fps[idx])
            if vec is None or vec.shape != (self.dim,):
                still_missing.append(idx)
            else:
                matrix[idx] = vec
        return matrix, still_missing

    async def store_vectors(
        self, rows: Sequence[tuple[str, Sequence[float] | np.ndarray]]
    ) -> None:
        if not rows:
            return

        # Preserve first occurrence per text_fp to match ON CONFLICT DO NOTHING semantics
        deduped_fps: list[str] = []
        deduped_vecs: list[np.ndarray] = []
        seen: set[str] = set()
        for text_fp, vector in rows:
            if text_fp in seen:
                continue
            seen.add(text_fp)
            deduped_fps.append(text_fp)
            deduped_vecs.append(np.asarray(vector, dtype=np.float32))

        sqlite = self._is_sqlite()
        insert_fn = sqlite_insert if sqlite else postgresql_insert
        inserted_fps: set[str] = set()

        for start in range(0, len(deduped_fps), 128):
            chunk_fps = deduped_fps[start : start + 128]
            chunk_vecs = deduped_vecs[start : start + 128]
            values = [
                {
                    "id": gen_uuid(),
                    "text_fp": text_fp,
                    "cfg_fp": self.cfg_fp,
                    "vector": (
                        vec.astype("<f2", copy=False).tobytes()
                        if sqlite
                        else vec.tolist()
                    ),
                }
                for text_fp, vec in zip(chunk_fps, chunk_vecs)
            ]
            statement = (
                insert_fn(Embedding)
                .values(values)
                .on_conflict_do_nothing(
                    index_elements=[Embedding.text_fp, Embedding.cfg_fp]
                )
                .returning(Embedding.text_fp)
            )
            result = await self.db.execute(statement)
            inserted_fps.update(row[0] for row in result.all())

        await self.db.flush()

        if inserted_fps:
            slab = _slab_for_session(self.db, self.dim, low_memory=self.low_memory)
            slab_fps: list[str] = []
            slab_vecs: list[np.ndarray] = []
            for fp, vec in zip(deduped_fps, deduped_vecs):
                if fp in inserted_fps and vec.shape == (self.dim,):
                    # Store float16-roundtripped values on SQLite for bit-exact parity with DB reads
                    if sqlite:
                        vec = vec.astype("<f2").astype(np.float32)
                    slab_fps.append(fp)
                    slab_vecs.append(vec)
            if slab_fps:
                slab.put_many(self.cfg_fp, slab_fps, slab_vecs, overwrite=False)

    async def get_or_compute_matrix(
        self,
        texts: Sequence[str],
        cfg: dict[str, Any],
        *,
        fps: Sequence[str] | None = None,
    ) -> tuple[np.ndarray, list[str], int]:
        """Return ``(matrix, fps, cold_computed_count)`` for ``texts`` off the event loop."""
        fp_list = list(fps) if fps is not None else [fingerprint_text(t) for t in texts]
        if not fp_list:
            return np.zeros((0, self.dim), dtype=np.float32), [], 0

        matrix, miss_indices = await self.fetch_matrix(fp_list)
        if not miss_indices:
            return matrix, fp_list, 0

        unique_fps: list[str] = []
        unique_texts: list[str] = []
        seen: set[str] = set()
        for idx in miss_indices:
            fp = fp_list[idx]
            if fp not in seen:
                seen.add(fp)
                unique_fps.append(fp)
                unique_texts.append(texts[idx])

        new_vecs = await embed_texts_async(unique_texts, cfg)
        await self.store_vectors(list(zip(unique_fps, new_vecs)))

        by_fp = dict(zip(unique_fps, new_vecs))
        for idx in miss_indices:
            matrix[idx] = by_fp[fp_list[idx]]

        return matrix, fp_list, len(unique_fps)

    async def score_texts_against_query(
        self,
        query_text: str,
        texts: Sequence[str],
        cfg: dict[str, Any],
        *,
        text_fps: Sequence[str] | None = None,
    ) -> np.ndarray:
        """Compute L2-normalized cosine similarities via a single BLAS float32 gemv."""
        if not texts:
            return np.zeros(0, dtype=np.float32)

        q_mat, _, _ = await self.get_or_compute_matrix([query_text], cfg)
        q = q_mat[0]
        q_norm = float(np.linalg.norm(q))
        if q_norm <= 1e-12:
            return np.zeros(len(texts), dtype=np.float32)
        q_unit = (q / q_norm).astype(np.float32, copy=False)

        job_matrix, _, _ = await self.get_or_compute_matrix(texts, cfg, fps=text_fps)
        dots = job_matrix @ q_unit
        m_norms = np.linalg.norm(job_matrix, axis=1)
        scores = np.where(
            m_norms > 1e-12,
            dots / np.maximum(m_norms, 1e-12),
            0.0,
        )
        return np.asarray(scores, dtype=np.float32)

    async def preembed_jobs(
        self,
        jobs: Sequence[dict[str, Any] | Any],
        cfg: dict[str, Any],
    ) -> int:
        """Pre-embed candidate-independent job texts at ingest time, returning cold miss count."""
        if not jobs:
            return 0
        texts: list[str] = []
        for job in jobs:
            if isinstance(job, dict):
                title = job.get("title") or ""
                description = job.get("description") or ""
            else:
                title = getattr(job, "title", None) or ""
                description = getattr(job, "description", None) or ""
            texts.append(
                build_job_embedding_text(
                    title=str(title),
                    description=str(description),
                    cfg=cfg,
                )
            )
        _, _, computed = await self.get_or_compute_matrix(texts, cfg)
        return computed


async def preembed_jobs(
    db: AsyncSession,
    jobs: Sequence[dict[str, Any] | Any],
    cfg: dict[str, Any] | None = None,
) -> int:
    """Convenience entrypoint for ingest pipelines to pre-embed net-new jobs."""
    if not jobs:
        return 0
    if cfg is None:
        from batch.context import load_base_config

        cfg = load_base_config()
    cache = PgEmbeddingCache.for_config(db, cfg)
    return await cache.preembed_jobs(jobs, cfg)
