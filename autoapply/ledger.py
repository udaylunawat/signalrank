"""Additive safety ledger for the original dashboard's existing SQLite DB.

No live submission path. This module establishes immutable input binding and
atomic claims for synthetic fixture development; it does not verify employers.
"""

import hashlib
import json
import sqlite3
import threading
import uuid
from contextlib import contextmanager
from dataclasses import asdict, dataclass
from datetime import UTC, datetime
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

SCHEMA = """
CREATE TABLE IF NOT EXISTS aa_candidate_revisions (
    candidate_id TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK(revision > 0),
    facts_sha256 TEXT NOT NULL,
    PRIMARY KEY(candidate_id, revision)
);
CREATE TABLE IF NOT EXISTS aa_attempts (
    id TEXT PRIMARY KEY,
    job_id TEXT NOT NULL REFERENCES jobs(id),
    candidate_id TEXT NOT NULL,
    facts_revision INTEGER NOT NULL,
    package_sha256 TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('claimed','submit_intent','unconfirmed','verified','abandoned')),
    owner TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(candidate_id,facts_revision) REFERENCES aa_candidate_revisions(candidate_id,revision)
);
CREATE UNIQUE INDEX IF NOT EXISTS aa_one_nonabandoned_attempt
ON aa_attempts(candidate_id,job_id) WHERE state != 'abandoned';
CREATE TABLE IF NOT EXISTS aa_submit_intents (
    attempt_id TEXT PRIMARY KEY REFERENCES aa_attempts(id),
    package_sha256 TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS aa_receipts (
    attempt_id TEXT PRIMARY KEY REFERENCES aa_attempts(id),
    receipt_id TEXT NOT NULL UNIQUE,
    receipt_url TEXT NOT NULL,
    package_sha256 TEXT NOT NULL,
    evidence_json TEXT NOT NULL,
    evidence_sha256 TEXT NOT NULL,
    observed_at TEXT NOT NULL
);
"""


@dataclass(frozen=True)
class Package:
    candidate_id: str
    job_id: str
    facts_revision: int
    facts_sha256: str
    jd_sha256: str
    pdf_sha256: str
    review_sha256: str
    answers_sha256: str
    destination: str

    def digest(self):
        return hashlib.sha256(
            json.dumps(asdict(self), sort_keys=True, separators=(",", ":")).encode()
        ).hexdigest()


class Conflict(RuntimeError):
    pass


class NoReceiptRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise Conflict("Receipt redirects are not permitted")


def fixture_origin(value):
    try:
        url = urlsplit(value)
        port = url.port or 80
    except (ValueError, TypeError) as exc:
        raise Conflict("Invalid fixture URL") from exc
    if (
        url.scheme != "http"
        or url.hostname not in {"127.0.0.1", "::1", "localhost"}
        or url.username
        or url.password
        or url.fragment
    ):
        raise Conflict("Only credential-free HTTP loopback fixtures are supported")
    return url.scheme, url.hostname, port


class Ledger:
    def __init__(self, path):
        self.path = path
        self._local = threading.local()
        self._conns_lock = threading.Lock()
        self._conns = []
        self._wal_configured = False

    def _get_connection(self):
        db = getattr(self._local, "db", None)
        if db is not None:
            return db
        db = sqlite3.connect(
            self.path, timeout=10, isolation_level=None, check_same_thread=False
        )
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys = ON")
        if not self._wal_configured:
            try:
                db.execute("PRAGMA journal_mode = WAL")
                db.execute("PRAGMA synchronous = NORMAL")
                self._wal_configured = True
            except sqlite3.OperationalError:
                pass
        self._local.db = db
        with self._conns_lock:
            self._conns.append(db)
        return db

    def close(self):
        with self._conns_lock:
            conns = self._conns[:]
            self._conns.clear()
        self._local = threading.local()
        for db in conns:
            try:
                db.close()
            except sqlite3.Error:
                pass

    def __enter__(self):
        return self

    def __exit__(self, *_exc):
        self.close()

    def __del__(self):
        try:
            self.close()
        except Exception:
            pass

    @contextmanager
    def transaction(self):
        db = self._get_connection()
        try:
            db.execute("BEGIN IMMEDIATE")
            yield db
            db.commit()
        except BaseException:
            if db.in_transaction:
                db.rollback()
            raise

    def migrate(self):
        # Existing database remains authoritative. No implicit creation of legacy tables.
        with self.transaction() as db:
            columns = {r["name"] for r in db.execute("PRAGMA table_info(jobs)")}
            if not {"id", "description", "url"}.issubset(columns):
                raise Conflict("Original dashboard jobs schema is required")
            for statement in SCHEMA.split(";"):
                if statement.strip():
                    db.execute(statement)

    def record_candidate_revision(self, candidate_id, revision, facts_sha256):
        with self.transaction() as db:
            db.execute(
                "INSERT INTO aa_candidate_revisions VALUES (?,?,?)",
                (candidate_id, revision, facts_sha256),
            )

    def _check_current(self, db, package):
        row = db.execute(
            "SELECT revision,facts_sha256 FROM aa_candidate_revisions "
            "WHERE candidate_id=? ORDER BY revision DESC LIMIT 1",
            (package.candidate_id,),
        ).fetchone()
        if not row or (row["revision"], row["facts_sha256"]) != (
            package.facts_revision,
            package.facts_sha256,
        ):
            raise Conflict("Candidate revision is stale or unknown")
        job = db.execute(
            "SELECT description,url FROM jobs WHERE id=?", (package.job_id,)
        ).fetchone()
        if (
            not job
            or job["url"] != package.destination
            or hashlib.sha256(job["description"].encode()).hexdigest()
            != package.jd_sha256
        ):
            raise Conflict("Posting revision or destination changed")

    def claim(self, package, owner):
        if not owner:
            raise ValueError("Owner is required")
        with self.transaction() as db:
            self._check_current(db, package)
            attempt = uuid.uuid4().hex
            try:
                db.execute(
                    "INSERT INTO aa_attempts(id,job_id,candidate_id,facts_revision,"
                    "package_sha256,state,owner) VALUES (?,?,?,?,?,'claimed',?)",
                    (
                        attempt,
                        package.job_id,
                        package.candidate_id,
                        package.facts_revision,
                        package.digest(),
                        owner,
                    ),
                )
            except sqlite3.IntegrityError as exc:
                raise Conflict(
                    "Candidate/job already has a non-abandoned attempt"
                ) from exc
            return attempt

    def abandon_before_intent(self, attempt, owner):
        with self.transaction() as db:
            result = db.execute(
                "UPDATE aa_attempts SET state='abandoned' "
                "WHERE id=? AND owner=? AND state='claimed'",
                (attempt, owner),
            )
            if result.rowcount != 1:
                raise Conflict("Only owner may abandon a pre-intent claim")

    def persist_fixture_intent(self, attempt, owner, package, pdf_bytes, *, authorized):
        # Explicit fixture authorization only; no general live authority mechanism.
        from urllib.parse import urlsplit

        url = urlsplit(package.destination)
        if (
            authorized is not True
            or url.scheme != "http"
            or url.hostname not in ("127.0.0.1", "::1", "localhost")
            or url.username
            or url.password
        ):
            raise Conflict("Only explicitly authorized loopback fixtures are supported")
        if hashlib.sha256(pdf_bytes).hexdigest() != package.pdf_sha256:
            raise Conflict("Artifact bytes changed")
        with self.transaction() as db:
            self._check_current(db, package)
            result = db.execute(
                "UPDATE aa_attempts SET state='submit_intent' "
                "WHERE id=? AND owner=? AND package_sha256=? AND state='claimed'",
                (attempt, owner, package.digest()),
            )
            if result.rowcount != 1:
                raise Conflict("Attempt ownership, state or input binding changed")
            db.execute(
                "INSERT INTO aa_submit_intents(attempt_id,package_sha256) VALUES (?,?)",
                (attempt, package.digest()),
            )

    def mark_unconfirmed(self, attempt, owner):
        with self.transaction() as db:
            result = db.execute(
                "UPDATE aa_attempts SET state='unconfirmed' "
                "WHERE id=? AND owner=? AND state='submit_intent'",
                (attempt, owner),
            )
            if result.rowcount != 1:
                raise Conflict("Only a persisted intent may become unconfirmed")

    def _receipt_attempt(self, db, attempt, owner, package):
        row = db.execute(
            "SELECT a.*, i.package_sha256 AS intent_hash FROM aa_attempts a "
            "JOIN aa_submit_intents i ON i.attempt_id=a.id WHERE a.id=?",
            (attempt,),
        ).fetchone()
        if (
            row is None
            or row["owner"] != owner
            or row["package_sha256"] != package.digest()
            or row["intent_hash"] != package.digest()
            or row["candidate_id"] != package.candidate_id
            or row["job_id"] != package.job_id
            or row["facts_revision"] != package.facts_revision
            or row["state"] not in {"submit_intent", "unconfirmed", "verified"}
        ):
            raise Conflict("Receipt does not bind to this owner and persisted intent")
        return row

    def verify_fixture_receipt(self, attempt, owner, package, receipt_url):
        if fixture_origin(receipt_url) != fixture_origin(package.destination):
            raise Conflict("Receipt endpoint must match the exact fixture origin")
        with self.transaction() as db:
            self._receipt_attempt(db, attempt, owner, package)
        opener = build_opener(ProxyHandler({}), NoReceiptRedirect())
        request = Request(receipt_url, headers={"Accept": "application/json"})
        with opener.open(request, timeout=5) as response:
            if response.status != 200:
                raise Conflict("Independent receipt response is not successful")
            body = response.read(65_537)
        if len(body) > 65_536:
            raise Conflict("Receipt evidence exceeds its size limit")
        try:
            evidence = json.loads(body)
        except (ValueError, UnicodeError) as exc:
            raise Conflict("Independent receipt is not valid JSON") from exc
        if (
            not isinstance(evidence, dict)
            or evidence.get("status") != "submitted"
            or evidence.get("attempt_id") != attempt
            or evidence.get("package_sha256") != package.digest()
            or json.dumps(
                evidence.get("package"), sort_keys=True, separators=(",", ":")
            )
            != json.dumps(asdict(package), sort_keys=True, separators=(",", ":"))
            or not isinstance(evidence.get("receipt_id"), str)
            or not evidence["receipt_id"].strip()
            or evidence["receipt_id"] != evidence["receipt_id"].strip()
        ):
            raise Conflict("Independent receipt does not confirm these exact inputs")
        serialized = json.dumps(evidence, sort_keys=True, separators=(",", ":"))
        digest = hashlib.sha256(serialized.encode()).hexdigest()
        observed_at = datetime.now(UTC).isoformat()
        with self.transaction() as db:
            self._receipt_attempt(db, attempt, owner, package)
            previous = db.execute(
                "SELECT * FROM aa_receipts WHERE attempt_id=?", (attempt,)
            ).fetchone()
            if previous:
                if (
                    previous["evidence_sha256"] != digest
                    or previous["receipt_url"] != receipt_url
                ):
                    raise Conflict("Previously verified receipt evidence differs")
                return dict(previous)
            try:
                db.execute(
                    "INSERT INTO aa_receipts VALUES (?,?,?,?,?,?,?)",
                    (
                        attempt,
                        evidence["receipt_id"],
                        receipt_url,
                        package.digest(),
                        serialized,
                        digest,
                        observed_at,
                    ),
                )
            except sqlite3.IntegrityError as exc:
                raise Conflict(
                    "Receipt identity already belongs to another attempt"
                ) from exc
            db.execute("UPDATE aa_attempts SET state='verified' WHERE id=?", (attempt,))
            return dict(
                db.execute(
                    "SELECT * FROM aa_receipts WHERE attempt_id=?", (attempt,)
                ).fetchone()
            )
