"""Autonomy feasibility probes, not an implementation or live portal client.

Uses temporary synthetic databases and a loopback HTTP fixture only.
Results distinguish existing protections from missing production behavior.
"""
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from urllib.request import urlopen

from autoapply.ledger import Conflict, Ledger, Package

def h(b):
    return hashlib.sha256(b).hexdigest()

def record(name, expected, observed, ok, detail):
    return dict(hypothesis=name, expected=expected, observed=observed,
                status="pass" if ok else "fail", detail=detail)

def blocked(action):
    try:
        action()
    except Conflict:
        return True
    return False

def setup(root):
    db = root / "ledger.sqlite"
    with sqlite3.connect(db) as conn:
        conn.execute("CREATE TABLE jobs(id TEXT PRIMARY KEY,description TEXT,url TEXT,status TEXT)")
        for i in range(1, 8):
            conn.execute("INSERT INTO jobs VALUES (?,?,?,?)",
                         (str(i), "Synthetic JD", "http://127.0.0.1:9999/job/"+str(i), "Ready"))
    ledger = Ledger(db)
    ledger.migrate()
    ledger.record_candidate_revision("synthetic", 1, h(b"facts"))
    return db, ledger

def package(i):
    return Package("synthetic", str(i), 1, h(b"facts"), h(b"Synthetic JD"),
                   h(b"not a PDF"), h(b"unverified review"), h(b"unknown required answers"),
                   "http://127.0.0.1:9999/job/"+str(i))

def kill_after(db, job, mode):
    # Child process deliberately exits without clean application shutdown.
    ledger = Ledger(db)
    pkg = package(job)
    attempt = ledger.claim(pkg, "dead-worker")
    if mode == "intent":
        ledger.persist_fixture_intent(attempt, "dead-worker", pkg, b"not a PDF", authorized=True)
    print(attempt, flush=True)
    os._exit(17)

def child_crash(db, job, mode):
    run = subprocess.run([sys.executable, "-m", "scripts.audit_autonomy",
                          "--crash", str(db), str(job), mode],
                         capture_output=True, text=True, timeout=15)
    if run.returncode != 17:
        raise RuntimeError(f"Crash fixture failed: {run.returncode}: {run.stderr}")
    return run.stdout.strip()

def run():
    out = []
    with tempfile.TemporaryDirectory() as temp:
        root = Path(temp)
        db, ledger = setup(root)
        # No cleanup path for a claim owned by a process which no longer exists.
        child_crash(db, 1, "claim")
        stuck = blocked(lambda: Ledger(db).claim(package(1), "replacement"))
        out.append(record("Pre-intent worker death", "replacement safely reclaims expired lease",
                          "stuck claim" if stuck else "replacement claimed", not stuck,
                          "Real process exit and database reopen; no lease/expiry mechanism exists."))
        # A different job should remain claimable even if the first is stuck.
        attempt2 = Ledger(db).claim(package(2), "replacement")
        out.append(record("Per-job isolation", "next job remains claimable",
                          "claimed" if attempt2 else "failed", bool(attempt2),
                          "Manual next-job call; automatic queue progression not implemented."))
        child_crash(db, 3, "intent")
        no_repeat = blocked(lambda: Ledger(db).claim(package(3), "replacement"))
        out.append(record("Post-intent worker death", "no blind repeat",
                          "duplicate blocked" if no_repeat else "duplicate allowed", no_repeat,
                          "Durable submit intent survives process death; no independent reconciliation yet."))
        # Existing ledger binds hashes but does not check evidence that they represent valid facts or review.
        attempt4 = ledger.claim(package(4), "worker")
        rejected = blocked(lambda: ledger.persist_fixture_intent(
            attempt4, "worker", package(4), b"not a PDF", authorized=True))
        out.append(record("Missing answers and invalid PDF", "reject before intent",
                          "rejected" if rejected else "intent accepted", rejected,
                          "Placeholder review/answer hashes and non-PDF bytes are accepted by the current ledger. No actual browser action."))
        # Different job IDs with identical URLs and JDs.
        with sqlite3.connect(db) as conn:
            conn.execute("UPDATE jobs SET url=? WHERE id='6'", (package(5).destination,))
        from dataclasses import replace
        ledger.claim(package(5), "worker")
        duplicate = replace(package(6), destination=package(5).destination)
        rejected = blocked(lambda: ledger.claim(duplicate, "worker"))
        out.append(record("Duplicate posting across job records", "same vacancy blocked",
                          "blocked" if rejected else "second claim accepted", rejected,
                          "Current uniqueness is candidate + internal job ID, not portal vacancy identity."))
        # Verify loopback transport with a separate server.
        class Fixture(BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(200); self.end_headers(); self.wfile.write(b"synthetic")
            def log_message(self, *args):
                pass
        server = ThreadingHTTPServer(("127.0.0.1", 0), Fixture)
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with urlopen(f"http://127.0.0.1:{server.server_port}/", timeout=5) as response:
                ok = response.read() == b"synthetic"
            out.append(record("Loopback fixture transport", "local server reachable",
                              "reachable" if ok else "wrong body", ok,
                              "HTTP server only; no browser or employer receipt."))
        finally:
            server.shutdown(); server.server_close(); thread.join()
        out.append(record("Independent receipt reconciliation", "accepted or unknown result resolved without repeat",
                          "not implemented", False,
                          "No receipt lookup or verified state transition in existing ledger."))
        out.append(record("Autonomous worker", "claims next eligible job and persists blockers without prompts",
                          "not implemented", False,
                          "No durable queue worker, scheduler, account/session policy or question inbox."))
    print(json.dumps(out, indent=2))
    return out

if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "--crash":
        kill_after(Path(sys.argv[2]), int(sys.argv[3]), sys.argv[4])
    else:
        run()
