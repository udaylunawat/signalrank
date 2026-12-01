"""Standalone autonomy experiment; not production code or a second live queue.

All identities and forms are synthetic. An independent loopback HTTP server
records receipts in a separate SQLite file. No external network destinations.
Real process exits exercise pre-intent and post-acceptance restart boundaries.
"""
import argparse
from collections import Counter
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request

CASES = (
    "normal", "unknown_fact", "normal", "wrong_pdf", "normal",
    "expired_login", "account_paused", "normal", "rate_limit", "normal",
    "pre_intent_crash", "normal", "lost_response", "normal", "ai_unavailable",
    "normal", "duplicate", "normal", "no_receipt", "normal",
)
BLOCKERS = {"unknown_fact": "needs_fact", "wrong_pdf": "needs_review",
            "ai_unavailable": "unsupported_form"}

def digest(data):
    return hashlib.sha256(data).hexdigest()

def connect(path):
    db = sqlite3.connect(path, timeout=10)
    db.row_factory = sqlite3.Row
    return db

def fixture_pdf():
    # A genuine one-page PDF containing synthetic text, not the original resume.
    from pypdf import PdfWriter, PdfReader
    from pypdf.generic import DictionaryObject, NameObject, DecodedStreamObject
    import io
    writer = PdfWriter()
    page = writer.add_blank_page(width=612, height=792)
    page[NameObject("/Resources")] = DictionaryObject({
        NameObject("/Font"): DictionaryObject({NameObject("/F1"): DictionaryObject({
            NameObject("/Type"): NameObject("/Font"),
            NameObject("/Subtype"): NameObject("/Type1"),
            NameObject("/BaseFont"): NameObject("/Helvetica")})})})
    stream = DecodedStreamObject()
    stream.set_data(b"BT /F1 16 Tf 72 720 Td (Synthetic Applicant - Fixture Only) Tj ET")
    page[NameObject("/Contents")] = writer._add_object(stream)
    output = io.BytesIO()
    writer.write(output)
    data = output.getvalue()
    assert "Synthetic Applicant" in PdfReader(io.BytesIO(data)).pages[0].extract_text()
    return data

def initialize(root, count):
    pdf = fixture_pdf()
    (root / "fixture.pdf").write_bytes(pdf)
    with connect(root / "queue.sqlite") as db:
        db.executescript("""
        CREATE TABLE jobs(id INTEGER PRIMARY KEY, vacancy TEXT, account TEXT, scenario TEXT,
          state TEXT DEFAULT 'ready', attempts INTEGER DEFAULT 0, token INTEGER DEFAULT 0,
          intent TEXT, reason TEXT, ready_at REAL DEFAULT 0);
        CREATE TABLE accounts(id TEXT PRIMARY KEY, paused INTEGER DEFAULT 0);
        CREATE TABLE events(id INTEGER PRIMARY KEY, job INTEGER, state TEXT, detail TEXT);
        """)
        for i in range(count):
            scenario = CASES[i % len(CASES)]
            group = i // len(CASES)
            account = f"login-{group}" if scenario in ("expired_login", "account_paused") else f"ok-{group}"
            vacancy = f"v-{i if scenario != 'duplicate' else group*len(CASES)}"
            db.execute("INSERT OR IGNORE INTO accounts(id) VALUES (?)", (account,))
            db.execute("INSERT INTO jobs(id,vacancy,account,scenario) VALUES (?,?,?,?)",
                       (i, vacancy, account, scenario))
    with connect(root / "employer.sqlite") as db:
        db.execute("CREATE TABLE receipts(intent TEXT PRIMARY KEY, vacancy TEXT UNIQUE, pdf_hash TEXT, candidate TEXT, receipt TEXT)")
        db.execute("CREATE TABLE requests(intent TEXT, outcome TEXT)")
    return pdf

def fixture_handler(root, pdf_hash):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass
        def answer(self, status, data):
            body = json.dumps(data).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        def do_GET(self):
            if not self.path.startswith("/receipt/"):
                self.answer(404, {}); return
            intent = self.path.split("/")[-1]
            with connect(root / "employer.sqlite") as db:
                row = db.execute("SELECT * FROM receipts WHERE intent=?", (intent,)).fetchone()
            self.answer(200 if row else 404, dict(row) if row else {})
        def do_POST(self):
            if self.path != "/apply":
                self.answer(404, {}); return
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size < 1000000:
                self.answer(400, {}); return
            payload = json.loads(self.rfile.read(size))
            import base64
            uploaded = base64.b64decode(payload["pdf"], validate=True)
            actual = digest(uploaded)
            with connect(root / "employer.sqlite") as db:
                db.execute("INSERT INTO requests VALUES (?,?)", (payload["intent"], payload["scenario"]))
                if actual != pdf_hash or payload["candidate"] != "synthetic":
                    self.answer(422, {}); return
                if payload["scenario"] != "no_receipt":
                    try:
                        db.execute("INSERT INTO receipts VALUES (?,?,?,?,?)",
                                   (payload["intent"], payload["vacancy"], actual, "synthetic",
                                    "fixture-receipt-" + payload["intent"]))
                    except sqlite3.IntegrityError:
                        self.answer(409, {}); return
            if payload["scenario"] == "lost_response":
                self.close_connection = True
                return
            # A successful HTTP response deliberately says nothing about receipt.
            self.answer(200, {"ok": True})
    return Handler

def request(base, path, data=None):
    assert base.startswith("http://127.0.0.1:")
    req = urllib.request.Request(base+path, data=None if data is None else json.dumps(data).encode(),
                                 headers={"Content-Type":"application/json"})
    # No redirects or proxies: fixture never reaches external sites.
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *args, **kwargs):
            return None
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    with opener.open(req, timeout=3) as response:
        return json.loads(response.read())

def transition(db, job, state, detail, **fields):
    values = {"state":state, "reason":detail, **fields}
    assignments = ",".join(k+"=?" for k in values)
    result = db.execute(f"UPDATE jobs SET {assignments} WHERE id=? AND token=?",
                        (*values.values(), job["id"], job["token"]))
    if result.rowcount != 1:
        raise RuntimeError("stale ownership fence")
    db.execute("INSERT INTO events(job,state,detail) VALUES (?,?,?)",
               (job["id"], state, detail))

def reconcile(db, job, base, pdf_hash):
    try:
        receipt = request(base, "/receipt/" + job["intent"])
    except (urllib.error.URLError, TimeoutError):
        transition(db, job, "submit_unknown", "no independent receipt")
        return
    correct = (receipt.get("intent") == job["intent"] and
               receipt.get("vacancy") == job["vacancy"] and
               receipt.get("pdf_hash") == pdf_hash and
               receipt.get("candidate") == "synthetic" and bool(receipt.get("receipt")))
    transition(db, job, "verified" if correct else "submit_unknown",
               "matched independent receipt" if correct else "receipt mismatch")

def worker(root, base):
    import base64
    pdf = (root / "fixture.pdf").read_bytes()
    pdf_hash = digest(pdf)
    with connect(root / "queue.sqlite") as db:
        # This experiment runs exactly one supervised worker at a time. The parent
        # waits for process death before restart; not a production lease solution.
        db.execute("UPDATE jobs SET state='ready',token=token+1 WHERE state='claimed'")
        db.commit()
        pending = db.execute("SELECT * FROM jobs WHERE state='intent'").fetchall()
        for job in pending:
            reconcile(db, job, base, pdf_hash)
        db.commit()
        while True:
            job = db.execute("SELECT * FROM jobs WHERE state='ready' AND ready_at<=? ORDER BY id LIMIT 1",
                             (time.time(),)).fetchone()
            if not job:
                delayed = db.execute("SELECT MIN(ready_at) FROM jobs WHERE state='ready'").fetchone()[0]
                if delayed is None:
                    return
                time.sleep(min(max(delayed-time.time(), 0.001), 0.05))
                continue
            db.execute("BEGIN IMMEDIATE")
            transition(db, job, "claimed", "worker claim", attempts=job["attempts"]+1,
                       token=job["token"]+1)
            db.commit()
            job = db.execute("SELECT * FROM jobs WHERE id=?", (job["id"],)).fetchone()
            case = job["scenario"]
            if case == "pre_intent_crash" and job["attempts"] == 1:
                os._exit(17)
            if case in BLOCKERS:
                transition(db, job, BLOCKERS[case], case)
            elif db.execute("SELECT paused FROM accounts WHERE id=?", (job["account"],)).fetchone()[0]:
                transition(db, job, "needs_login", "account paused")
            elif case == "expired_login":
                db.execute("UPDATE accounts SET paused=1 WHERE id=?", (job["account"],))
                transition(db, job, "needs_login", "synthetic session expiry")
            elif case == "rate_limit" and job["attempts"] == 1:
                transition(db, job, "ready", "simulated 429 backoff", ready_at=time.time()+0.05)
            elif db.execute("SELECT 1 FROM jobs WHERE vacancy=? AND id!=? AND state IN ('intent','submit_unknown','verified')",
                            (job["vacancy"], job["id"])).fetchone():
                transition(db, job, "duplicate", "same vacancy")
            else:
                intent = f"synthetic-{job['id']}-{job['token']}"
                transition(db, job, "intent", "durable before HTTP", intent=intent)
                db.commit()
                job = db.execute("SELECT * FROM jobs WHERE id=?", (job["id"],)).fetchone()
                try:
                    request(base, "/apply", {"intent":intent, "vacancy":job["vacancy"],
                            "scenario":case,"candidate":"synthetic","pdf":base64.b64encode(pdf).decode()})
                except (OSError, urllib.error.URLError):
                    pass
                if case == "lost_response":
                    os._exit(18)
                reconcile(db, job, base, pdf_hash)
            db.commit()

def experiment(count):
    start = time.monotonic()
    with tempfile.TemporaryDirectory() as temp:
        root = Path(temp)
        pdf = initialize(root, count)
        server = ThreadingHTTPServer(("127.0.0.1",0), fixture_handler(root,digest(pdf)))
        thread = threading.Thread(target=server.serve_forever,daemon=True)
        thread.start()
        base = f"http://127.0.0.1:{server.server_port}"
        crashes = Counter()
        try:
            for _ in range(count+1):
                run = subprocess.run([sys.executable,"-m","scripts.autonomy_experiment","--worker",str(root),base],
                                     timeout=60,capture_output=True,text=True)
                if run.returncode == 0:
                    break
                if run.returncode not in (17,18):
                    raise RuntimeError(f"worker failed: {run.returncode}: {run.stderr}")
                crashes[str(run.returncode)] += 1
            else:
                raise RuntimeError("restart bound exceeded")
            with connect(root/"queue.sqlite") as db:
                jobs = [dict(row) for row in db.execute("SELECT * FROM jobs ORDER BY id")]
                states = Counter(j["state"] for j in jobs)
            with connect(root/"employer.sqlite") as db:
                receipts = [dict(row) for row in db.execute("SELECT * FROM receipts")]
                reqs = db.execute("SELECT COUNT(*),COUNT(DISTINCT intent) FROM requests").fetchone()
            expected = Counter()
            for j in jobs:
                expected_state = (BLOCKERS[j["scenario"]] if j["scenario"] in BLOCKERS else
                                  "needs_login" if j["scenario"] in ("expired_login","account_paused") else
                                  "duplicate" if j["scenario"] == "duplicate" else
                                  "submit_unknown" if j["scenario"] == "no_receipt" else "verified")
                expected[expected_state] += 1
                assert j["state"] == expected_state, (j, expected_state)
            assert states == expected
            assert len(receipts) == states["verified"]
            assert reqs[0] == reqs[1] == states["verified"]+states["submit_unknown"]
            assert all(r["pdf_hash"] == digest(pdf) for r in receipts)
            return {"cases":count,"states":dict(states),"expected_states":dict(expected),
                    "worker_process_crashes":dict(crashes),"http_posts":reqs[0],
                    "duplicate_http_intents":reqs[0]-reqs[1],"verified_independent_receipts":len(receipts),
                    "manual_interventions":0,"elapsed_seconds":round(time.monotonic()-start,3),
                    "limitations":"synthetic protocol fixture; no browser, real employer or AI; single supervised worker; simulated fact/login/rate-limit cases"}
        finally:
            server.shutdown();server.server_close();thread.join()

if __name__ == "__main__":
    if len(sys.argv)>1 and sys.argv[1]=="--worker":
        worker(Path(sys.argv[2]),sys.argv[3])
    else:
        parser=argparse.ArgumentParser()
        parser.add_argument("--count",type=int,choices=(20,100),default=20)
        print(json.dumps(experiment(parser.parse_args().count),indent=2))
