import hashlib
import json
import sqlite3
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
from dataclasses import asdict, replace
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from autoapply.ledger import Conflict, Ledger, Package


def h(value):
    return hashlib.sha256(value).hexdigest()


@contextmanager
def receipts():
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            self.server.reads += 1
            if self.path == "/redirect":
                self.send_response(302)
                self.send_header("Location", "http://example.invalid/receipt")
                self.end_headers()
                return
            data = json.dumps(self.server.payload).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def log_message(self, *_args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.payload, server.reads = {}, 0
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield server, f"http://127.0.0.1:{server.server_port}"
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


class LedgerTests(unittest.TestCase):
    @contextmanager
    def _open_db(self):
        with closing(sqlite3.connect(self.db)) as db:
            with db:
                yield db

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.db = Path(self.tmp.name) / "legacy.sqlite"
        self.url = "http://127.0.0.1:9999/job/1"
        self.pdf = b"synthetic artifact bytes; not a reviewed PDF"
        with self._open_db() as db:
            db.execute(
                "CREATE TABLE jobs(id TEXT PRIMARY KEY,description TEXT,url TEXT,status TEXT)"
            )
            db.execute(
                "INSERT INTO jobs VALUES ('j1','fixture JD',?,'Ready')", (self.url,)
            )
        self.ledger = Ledger(self.db)
        self.ledger.migrate()
        self.ledger.record_candidate_revision("synthetic", 1, h(b"facts"))
        self.package = Package(
            "synthetic",
            "j1",
            1,
            h(b"facts"),
            h(b"fixture JD"),
            h(self.pdf),
            h(b"review placeholder"),
            h(b"answers"),
            self.url,
        )

    def test_migration_idempotent_and_legacy_unchanged(self):
        self.ledger.migrate()
        with self._open_db() as db:
            self.assertEqual(
                db.execute("SELECT * FROM jobs").fetchall(),
                [("j1", "fixture JD", self.url, "Ready")],
            )

    def test_two_claims_only_one_wins(self):
        def claim(owner):
            try:
                return self.ledger.claim(self.package, owner)
            except Conflict:
                return None

        with ThreadPoolExecutor(max_workers=2) as pool:
            result = list(pool.map(claim, ["a", "b"]))
        self.assertEqual(sum(x is not None for x in result), 1)

    def test_stale_revision_and_document_rejected(self):
        attempt = self.ledger.claim(self.package, "a")
        with self.assertRaises(Conflict):
            self.ledger.persist_fixture_intent(
                attempt, "a", self.package, b"changed", authorized=True
            )
        self.ledger.record_candidate_revision("synthetic", 2, h(b"new facts"))
        with self.assertRaises(Conflict):
            self.ledger.persist_fixture_intent(
                attempt, "a", self.package, self.pdf, authorized=True
            )

    def test_unauthorized_and_wrong_owner_rejected(self):
        attempt = self.ledger.claim(self.package, "a")
        for owner, auth in [("b", True), ("a", False)]:
            with self.assertRaises(Conflict):
                self.ledger.persist_fixture_intent(
                    attempt, owner, self.package, self.pdf, authorized=auth
                )

    def test_intent_prevents_replay_after_reopen(self):
        attempt = self.ledger.claim(self.package, "a")
        self.ledger.persist_fixture_intent(
            attempt, "a", self.package, self.pdf, authorized=True
        )
        reopened = Ledger(self.db)
        reopened.mark_unconfirmed(attempt, "a")
        with self.assertRaises(Conflict):
            reopened.claim(self.package, "b")
        with self.assertRaises(Conflict):
            reopened.abandon_before_intent(attempt, "a")
        with self.assertRaises(Conflict):
            reopened.persist_fixture_intent(
                attempt, "a", self.package, self.pdf, authorized=True
            )

    def test_external_destination_rejected(self):
        external = replace(self.package, destination="https://example.invalid/apply")
        with self._open_db() as db:
            db.execute("UPDATE jobs SET url=?", (external.destination,))
        attempt = self.ledger.claim(external, "a")
        with self.assertRaises(Conflict):
            self.ledger.persist_fixture_intent(
                attempt, "a", external, self.pdf, authorized=True
            )

    def test_pre_intent_abandon_allows_new_claim(self):
        attempt = self.ledger.claim(self.package, "a")
        self.ledger.abandon_before_intent(attempt, "a")
        self.assertNotEqual(attempt, self.ledger.claim(self.package, "b"))

    def receipt_intent(self, server, origin):
        self.package = replace(self.package, destination=origin + "/job/1")
        with self._open_db() as db:
            db.execute("UPDATE jobs SET url=?", (self.package.destination,))
        attempt = self.ledger.claim(self.package, "owner")
        self.ledger.persist_fixture_intent(
            attempt, "owner", self.package, self.pdf, authorized=True
        )
        server.payload = {
            "status": "submitted",
            "receipt_id": "fixture-receipt-1",
            "attempt_id": attempt,
            "package_sha256": self.package.digest(),
            "package": asdict(self.package),
        }
        return attempt

    def test_independent_receipt_reconciles_unknown_outcome_and_is_idempotent(self):
        with receipts() as (server, origin):
            attempt = self.receipt_intent(server, origin)
            self.ledger.mark_unconfirmed(attempt, "owner")
            result = self.ledger.verify_fixture_receipt(
                attempt, "owner", self.package, origin + "/receipt"
            )
            reopened = Ledger(self.db)
            self.assertEqual(
                result,
                reopened.verify_fixture_receipt(
                    attempt, "owner", self.package, origin + "/receipt"
                ),
            )
            self.assertIsNotNone(datetime.fromisoformat(result["observed_at"]).tzinfo)
            self.assertEqual(
                h(result["evidence_json"].encode()), result["evidence_sha256"]
            )
            with self._open_db() as db:
                self.assertEqual(
                    db.execute("SELECT state FROM aa_attempts").fetchone()[0],
                    "verified",
                )
                self.assertEqual(
                    db.execute("SELECT count(*) FROM aa_receipts").fetchone()[0], 1
                )
            with self.assertRaises(Conflict):
                reopened.claim(self.package, "another-owner")
            server.payload["receipt_id"] = "contradictory"
            with self.assertRaises(Conflict):
                reopened.verify_fixture_receipt(
                    attempt, "owner", self.package, origin + "/receipt"
                )

    def test_unknown_mismatched_and_empty_receipts_preserve_unconfirmed(self):
        with receipts() as (server, origin):
            attempt = self.receipt_intent(server, origin)
            self.ledger.mark_unconfirmed(attempt, "owner")
            valid = dict(server.payload)
            for key, value in [
                ("status", "unknown"),
                ("receipt_id", " "),
                ("attempt_id", "other"),
                ("package_sha256", h(b"wrong")),
                ("package", {**asdict(self.package), "pdf_sha256": h(b"wrong")}),
            ]:
                server.payload = {**valid, key: value}
                with self.assertRaises(Conflict):
                    self.ledger.verify_fixture_receipt(
                        attempt, "owner", self.package, origin + "/receipt"
                    )
            with self._open_db() as db:
                self.assertEqual(
                    db.execute("SELECT state FROM aa_attempts").fetchone()[0],
                    "unconfirmed",
                )
                self.assertEqual(
                    db.execute("SELECT count(*) FROM aa_receipts").fetchone()[0], 0
                )

    def test_receipt_origin_owner_package_and_redirect_are_guarded(self):
        with receipts() as (server, origin):
            attempt = self.receipt_intent(server, origin)
            for url in [
                "https://www.naukri.com/receipt",
                "http://127.0.0.1:1/receipt",
                origin.replace("127.0.0.1", "user@127.0.0.1") + "/receipt",
                origin + "/receipt#fragment",
            ]:
                with self.assertRaises(Conflict):
                    self.ledger.verify_fixture_receipt(
                        attempt, "owner", self.package, url
                    )
            for owner, package in [
                ("wrong", self.package),
                ("owner", replace(self.package, answers_sha256=h(b"wrong"))),
            ]:
                with self.assertRaises(Conflict):
                    self.ledger.verify_fixture_receipt(
                        attempt, owner, package, origin + "/receipt"
                    )
            self.assertEqual(server.reads, 0)
            with self.assertRaises(Conflict):
                self.ledger.verify_fixture_receipt(
                    attempt, "owner", self.package, origin + "/redirect"
                )
            self.assertEqual(server.reads, 1)

    def test_concurrent_receipt_verifiers_record_one_immutable_outcome(self):
        with receipts() as (server, origin):
            attempt = self.receipt_intent(server, origin)
            with ThreadPoolExecutor(max_workers=2) as pool:
                results = list(
                    pool.map(
                        lambda _: Ledger(self.db).verify_fixture_receipt(
                            attempt, "owner", self.package, origin + "/receipt"
                        ),
                        range(2),
                    )
                )
            self.assertEqual(results[0], results[1])
            with self._open_db() as db:
                self.assertEqual(
                    db.execute("SELECT count(*) FROM aa_receipts").fetchone()[0], 1
                )

    def test_receipt_identity_is_unique_across_attempts(self):
        with receipts() as (server, origin):
            first = self.receipt_intent(server, origin)
            self.ledger.verify_fixture_receipt(
                first, "owner", self.package, origin + "/receipt"
            )
            second_package = replace(self.package, job_id="j2")
            with self._open_db() as db:
                db.execute(
                    "INSERT INTO jobs VALUES ('j2','fixture JD',?,'Ready')",
                    (second_package.destination,),
                )
            second = self.ledger.claim(second_package, "owner")
            self.ledger.persist_fixture_intent(
                second, "owner", second_package, self.pdf, authorized=True
            )
            server.payload.update(
                attempt_id=second,
                package_sha256=second_package.digest(),
                package=asdict(second_package),
            )
            with self.assertRaises(Conflict):
                self.ledger.verify_fixture_receipt(
                    second, "owner", second_package, origin + "/receipt"
                )
            with self._open_db() as db:
                self.assertEqual(
                    db.execute(
                        "SELECT state FROM aa_attempts WHERE id=?", (second,)
                    ).fetchone()[0],
                    "submit_intent",
                )

    def test_receipt_package_does_not_coerce_boolean_revision_to_integer(self):
        with receipts() as (server, origin):
            attempt = self.receipt_intent(server, origin)
            server.payload["package"]["facts_revision"] = True
            with self.assertRaises(Conflict):
                self.ledger.verify_fixture_receipt(
                    attempt, "owner", self.package, origin + "/receipt"
                )
