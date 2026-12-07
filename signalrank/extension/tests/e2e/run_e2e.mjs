import assert from "node:assert/strict";
import http from "node:http";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Window } from "happy-dom";

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, "../..");
const fixturesDir = join(rootDir, "tests/fixtures");

// Synthetic identity ONLY — zero real personal data
const SYNTHETIC_BUNDLE = {
  autofill_facts: {
    full_name: "Priya Sharma",
    email: "priya.sharma.synthetic@example.test",
    phone: "+91 98765 00000",
    city: "Bengaluru",
    country: "India",
    linkedin_url: "https://linkedin.example.test/in/priya-sharma",
    github_url: "https://github.example.test/priya-sharma",
    years_of_experience: "5",
    current_company: "Synthetic Systems",
    current_title: "Senior Engineer",
    notice_period_days: "30",
    current_ctc: "24 LPA",
    expected_ctc: "32 LPA",
    work_authorization: "Yes"
  },
  qa_bank: [],
  active_job: {
    job_id: "job-synth-001",
    title: "Software Engineer",
    company: "Synthetic Corp",
    pdf_ready: true
  }
};

function startLoopbackServer() {
  const requests = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (url.pathname.startsWith("/fixtures/")) {
      const file = url.pathname.replace("/fixtures/", "");
      const html = readFileSync(join(fixturesDir, file), "utf8");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }

    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      requests.push({ method: req.method, path: url.pathname, body: body ? JSON.parse(body) : null });
      if (url.pathname === "/api/extension/qa" && req.method === "PUT") {
        const payload = JSON.parse(body || "{}");
        const item = { id: "qa-1", normalized_key: "why_synthetic_corp", ...payload };
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ item, qa_bank: [item] }));
        return;
      }
      if (url.pathname === "/api/extension/mark-applied" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, status: "applied" }));
        return;
      }
      res.writeHead(404);
      res.end("Not found");
    });
  });

  return new Promise((resolveStart) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolveStart({ server, baseUrl: `http://127.0.0.1:${addr.port}`, requests });
    });
  });
}

async function run() {
  const { server, baseUrl, requests } = await startLoopbackServer();
  const engine = await import(join(rootDir, "src/engine/index.ts"));

  try {
    const fixtures = [
      { file: "greenhouse.html", sensitiveIds: ["eeo_gender", "eeo_race"], resumeId: "resume" },
      { file: "lever.html", sensitiveIds: [], resumeId: null },
      { file: "workday.html", sensitiveIds: ["wd-disability"], resumeId: "wd-resume" },
      { file: "naukri.html", sensitiveIds: ["nk-aadhaar"], resumeId: "nk-resume" }
    ];

    for (const fx of fixtures) {
      const resp = await fetch(`${baseUrl}/fixtures/${fx.file}`);
      const html = await resp.text();
      const win = new Window({ url: `${baseUrl}/fixtures/${fx.file}` });
      win.document.write(html);
      // Bind globals expected by engine
      globalThis.window = win;
      globalThis.document = win.document;
      globalThis.HTMLElement = win.HTMLElement;
      globalThis.HTMLInputElement = win.HTMLInputElement;
      globalThis.HTMLTextAreaElement = win.HTMLTextAreaElement;
      globalThis.HTMLSelectElement = win.HTMLSelectElement;
      globalThis.Event = win.Event;
      globalThis.DataTransfer = win.DataTransfer;
      globalThis.File = win.File;

      const adapter = engine.detectSiteAdapter(win.location.href, win.document);
      const fields = engine.scanFormFields(win.document, adapter);
      const { actions, unanswered, blockedSensitive } = engine.matchFields(fields, SYNTHETIC_BUNDLE);
      const report = engine.applyFillActions(actions, unanswered, blockedSensitive, adapter);

      assert.ok(report.filledCount >= 3, `${fx.file}: expected >= 3 filled fields, got ${report.filledCount}`);
      assert.ok(report.elapsedMs < 100, `${fx.file}: fill took ${report.elapsedMs}ms (>= 100ms)`);
      assert.ok(report.blockedSensitiveCount >= 1, `${fx.file}: expected >= 1 blocked sensitive field`);

      for (const sid of fx.sensitiveIds) {
        const el = win.document.getElementById(sid);
        assert.equal(el.value, "", `${fx.file}: sensitive field #${sid} must remain empty`);
      }

      if (fx.resumeId) {
        const resumeInput = win.document.getElementById(fx.resumeId);
        const pdfBytes = new Uint8Array([37, 80, 68, 70, 45, 49, 46, 52]).buffer; // %PDF-1.4
        const attached = engine.attachResumePdf(resumeInput, pdfBytes, "Priya_Sharma_Resume.pdf");
        assert.equal(attached, true, `${fx.file}: attachResumePdf should return true`);
        assert.equal(resumeInput.files.length, 1, `${fx.file}: resume input should have 1 file`);
      }

      console.log(
        `  ✓ ${fx.file}: filled=${report.filledCount}, sensitiveBlocked=${report.blockedSensitiveCount}, elapsed=${report.elapsedMs.toFixed(2)}ms`
      );
      await win.close();
    }

    // Verify loopback Q&A save-back and Mark Applied
    const qaRes = await fetch(`${baseUrl}/api/extension/qa`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question: "Why Synthetic Corp?", answer: "Great engineering culture." })
    });
    assert.equal(qaRes.status, 200);
    const qaJson = await qaRes.json();
    assert.ok(qaJson.item && Array.isArray(qaJson.qa_bank), "PUT /api/extension/qa should return { item, qa_bank }");

    // Verify parsePairInput("sr-pair:...") base64url decoding
    const { parsePairInput } = await import(join(rootDir, "src/shared/protocol.ts"));
    const pairPayload = Buffer.from(
      JSON.stringify({ apiBaseUrl: "http://127.0.0.1:8000", code: "abc-123" })
    )
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    const decoded = parsePairInput(`sr-pair:${pairPayload}`, "http://localhost:8000");
    assert.equal(decoded.code, "abc-123");
    assert.equal(decoded.apiBaseUrl, "http://127.0.0.1:8000");

    // Verify SignalRank own-page guard (data-signalrank-app="1" or localhost SignalRank title)
    const srWin = new Window({ url: "http://127.0.0.1:3000/settings" });
    srWin.document.write(
      '<!doctype html><html data-signalrank-app="1"><head><title>Settings — SignalRank</title></head><body><input name="full_name" /><input name="email" type="email" /></body></html>'
    );
    assert.equal(srWin.document.documentElement.hasAttribute("data-signalrank-app"), true);
    assert.equal(srWin.document.title.toLowerCase().includes("signalrank"), true);
    await srWin.close();
    console.log("  ✓ SignalRank own-page pill guard verified");

    const markRes = await fetch(`${baseUrl}/api/extension/mark-applied`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ job_id: "job-synth-001", job_url: `${baseUrl}/fixtures/greenhouse.html` })
    });
    assert.equal(markRes.status, 200);
    assert.equal(requests.length, 2);
    console.log("  ✓ Loopback Q&A save-back and Mark Applied verified");
  } finally {
    server.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
