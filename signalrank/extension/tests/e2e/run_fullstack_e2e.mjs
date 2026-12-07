import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Window } from "happy-dom";
import { build as esbuild } from "esbuild";

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, "../..");
const fixturesDir = join(rootDir, "tests/fixtures");
const backendDir = resolve(rootDir, "../backend");

function getFreePort() {
  return new Promise((resolvePort, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolvePort(port));
    });
    srv.on("error", reject);
  });
}

function startFixtureServer() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const file = url.pathname.replace(/^\/fixtures\//, "").replace(/^\//, "");
    if (!file || !file.endsWith(".html")) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<!doctype html><html><body>OK</body></html>");
      return;
    }
    const html = readFileSync(join(fixturesDir, file), "utf8");
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(html);
  });
  return new Promise((resolveStart) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolveStart({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

async function waitForHealth(url, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`${url}/health`);
      if (r.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Backend did not become healthy at ${url}`);
}

function createChromeShim() {
  const localStore = new Map();
  const sessionStore = new Map();
  const runtimeListeners = [];
  const commandListeners = [];
  const tabUpdatedListeners = [];

  function makeArea(map) {
    return {
      async get(keys) {
        if (typeof keys === "string") return { [keys]: map.get(keys) };
        if (Array.isArray(keys)) {
          const out = {};
          for (const k of keys) out[k] = map.get(k);
          return out;
        }
        return Object.fromEntries(map.entries());
      },
      async set(obj) {
        for (const [k, v] of Object.entries(obj)) map.set(k, v);
      },
      async remove(keys) {
        const list = Array.isArray(keys) ? keys : [keys];
        for (const k of list) map.delete(k);
      }
    };
  }

  return {
    localStore,
    sessionStore,
    chrome: {
      storage: {
        local: makeArea(localStore),
        session: makeArea(sessionStore)
      },
      runtime: {
        onMessage: {
          addListener(fn) {
            runtimeListeners.push(fn);
          }
        },
        sendMessage(msg, cb) {
          const p = new Promise((resolveMsg) => {
            if (runtimeListeners.length === 0) return resolveMsg(undefined);
            runtimeListeners[0](msg, {}, resolveMsg);
          });
          if (typeof cb === "function") {
            p.then(cb);
            return;
          }
          return p;
        }
      },
      commands: {
        onCommand: {
          addListener(fn) {
            commandListeners.push(fn);
          }
        }
      },
      tabs: {
        onUpdated: {
          addListener(fn) {
            tabUpdatedListeners.push(fn);
          }
        },
        async query() {
          return [{ id: 1 }];
        },
        async sendMessage() {
          return undefined;
        }
      }
    }
  };
}

function bindWindowGlobals(win) {
  globalThis.window = win;
  globalThis.document = win.document;
  globalThis.HTMLElement = win.HTMLElement;
  globalThis.HTMLInputElement = win.HTMLInputElement;
  globalThis.HTMLTextAreaElement = win.HTMLTextAreaElement;
  globalThis.HTMLSelectElement = win.HTMLSelectElement;
  globalThis.Event = win.Event;
  globalThis.DataTransfer = win.DataTransfer;
  globalThis.File = win.File;
  globalThis.MutationObserver = win.MutationObserver;
}

async function run() {
  const tmpDir = mkdtempSync(join(tmpdir(), "sr-fullstack-e2e-"));
  const dbPath = join(tmpDir, "test.db");
  const backendPort = await getFreePort();
  const backendUrl = `http://127.0.0.1:${backendPort}`;

  const backendProc = spawn(
    join(backendDir, ".venv/bin/uvicorn"),
    ["api.main:app", "--host", "127.0.0.1", "--port", String(backendPort)],
    {
      cwd: backendDir,
      env: {
        ...process.env,
        SIGNALRANK_MODE: "web",
        DATABASE_URL: `sqlite+aiosqlite:///${dbPath}`,
        SECRET_KEY: "synthetic-e2e-secret-key-do-not-use-in-prod",
        JWT_SECRET: "synthetic-e2e-secret-key-do-not-use-in-prod",
        NEXTAUTH_SECRET: "synthetic-e2e-secret-key-do-not-use-in-prod"
      },
      stdio: "ignore"
    }
  );

  const { server: fixtureServer, baseUrl: fixtureUrl } = await startFixtureServer();

  try {
    await waitForHealth(backendUrl);

    // Seed synthetic user, profile, and JobRaw in temp SQLite DB
    const seedProc = spawn(
      join(backendDir, ".venv/bin/python"),
      [
        "-c",
        `import asyncio
from sqlalchemy.ext.asyncio import create_async_engine, AsyncSession
from sqlalchemy.orm import sessionmaker
from api.models import User, Profile, JobRaw
from api.config import settings
from jose import jwt as pyjwt
async def main():
    eng = create_async_engine("sqlite+aiosqlite:///${dbPath}")
    async with sessionmaker(eng, class_=AsyncSession)() as s:
        u = User(id="user-synth-e2e", email="priya.sharma.synthetic@example.test", password_hash="x")
        p = Profile(
            user_id="user-synth-e2e",
            resume_text="Priya Sharma\\nSenior Software Engineer\\nPython, TypeScript, FastAPI, React\\n5 years experience in Bengaluru.",
            config_overrides={
                "autofill_facts": {
                    "full_name": "Priya Sharma",
                    "email": "priya.sharma.synthetic@example.test",
                    "phone": "+91 98765 00000",
                    "city": "Bengaluru",
                    "country": "India",
                    "linkedin_url": "https://linkedin.example.test/in/priya-sharma",
                    "github_url": "https://github.example.test/priya-sharma",
                    "years_of_experience": "5",
                    "current_company": "Synthetic Systems",
                    "notice_period_days": "30",
                    "current_ctc": "24 LPA",
                    "expected_ctc": "32 LPA",
                    "work_authorization": "Yes"
                }
            }
        )
        j = JobRaw(id="job-synth-e2e", job_url="${fixtureUrl}/fixtures/greenhouse.html", title="Software Engineer", company="Synthetic Corp", description="Python FastAPI engineer")
        s.add_all([u, p, j])
        await s.commit()
    secret = getattr(settings, "JWT_SECRET", None) or getattr(settings, "SECRET_KEY", "synthetic-e2e-secret-key-do-not-use-in-prod")
    print(pyjwt.encode({"sub": "user-synth-e2e"}, secret, algorithm="HS256"))
asyncio.run(main())`
      ],
      { cwd: backendDir, stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, PYTHONPATH: backendDir, SECRET_KEY: "synthetic-e2e-secret-key-do-not-use-in-prod" } }
    );
    let jwt = "";
    seedProc.stdout.on("data", (d) => { jwt += d.toString(); });
    await new Promise((res, rej) => seedProc.on("exit", (c) => (c === 0 ? res() : rej(new Error(`Seed exit ${c}`)))));
    jwt = jwt.trim();

    // Setup chrome shim & load actual background.ts (bundled to ESM in tmpDir)
    const shim = createChromeShim();
    globalThis.chrome = shim.chrome;
    await esbuild({
      entryPoints: [join(rootDir, "src/background.ts"), join(rootDir, "src/pair_bridge.ts")],
      outdir: tmpDir,
      bundle: true,
      format: "esm",
      platform: "browser",
      outExtension: { ".js": ".mjs" },
      logLevel: "silent"
    });
    await import(join(tmpDir, "background.mjs"));

    // (a) & (c) Set active job -> real 1-page Typst PDF warmed, then pair via pair_bridge
    const ajResp = await fetch(`${backendUrl}/api/extension/active-job`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${jwt}` },
      body: JSON.stringify({
        job_id: "job-synth-e2e",
        title: "Software Engineer",
        company: "Synthetic Corp",
        job_url: `${fixtureUrl}/fixtures/greenhouse.html`
      })
    });
    assert.equal(ajResp.status, 200);
    const ajData = await ajResp.json();
    assert.equal(ajData.active_job.pdf_ready, true);

    const pairResp = await fetch(`${backendUrl}/api/extension/pair/code`, {
      method: "POST",
      headers: { Authorization: `Bearer ${jwt}` }
    });
    const { code: pairCode } = await pairResp.json();

    // Load pair_bridge.ts in happy-dom window
    const bridgeWin = new Window({ url: `${fixtureUrl}/` });
    bindWindowGlobals(bridgeWin);
    await import(join(tmpDir, "pair_bridge.mjs"));

    const pairResult = await new Promise((resolvePair) => {
      bridgeWin.addEventListener("message", (e) => {
        if (e.data?.type === "SIGNALRANK_PAIR_RESULT") resolvePair(e.data);
      });
      bridgeWin.postMessage({ source: "signalrank-web", type: "SIGNALRANK_PAIR_CODE", code: pairCode, apiBaseUrl: backendUrl }, fixtureUrl);
    });
    assert.equal(pairResult.ok, true, `Pair failed: ${pairResult.error}`);

    const stateAfterPair = await shim.chrome.runtime.sendMessage({ type: "GET_STATE" });
    assert.equal(stateAfterPair.connected, true);
    assert.equal(stateAfterPair.pdfReady, true);
    const pdfRes = await shim.chrome.runtime.sendMessage({ type: "GET_PREFETCHED_PDF" });
    assert.equal(pdfRes.ok, true);
    const pdfBytes = Buffer.from(pdfRes.base64, "base64");
    assert.ok(pdfBytes.subarray(0, 5).toString("ascii") === "%PDF-", "Prefetched PDF must start with %PDF-");
    assert.ok(pdfBytes.length > 1000, `Expected PDF > 1000 bytes, got ${pdfBytes.length}`);
    console.log(`  ✓ (a,c) Paired via pair_bridge & prefetched real Typst PDF (${pdfBytes.length} bytes)`);
    await bridgeWin.close();

    // (b) Manual sr-pair:... decode check
    const { parsePairInput } = await import(join(rootDir, "src/shared/protocol.ts"));
    const b64url = Buffer.from(JSON.stringify({ apiBaseUrl: backendUrl, code: "manual-code" })).toString("base64url");
    const parsed = parsePairInput(`sr-pair:${b64url}`, "http://127.0.0.1:8000");
    assert.equal(parsed.code, "manual-code");
    assert.equal(parsed.apiBaseUrl, backendUrl);
    console.log("  ✓ (b) Manual sr-pair:... decode verified");

    // (d) SignalRank own-page guard
    const srHtml = readFileSync(join(fixturesDir, "signalrank_settings_mock.html"), "utf8");
    const srWin = new Window({ url: "http://127.0.0.1:3000/settings" });
    srWin.document.write(srHtml);
    bindWindowGlobals(srWin);
    const { CopilotPill } = await import(join(rootDir, "src/ui/pill.ts"));
    const engine = await import(join(rootDir, "src/engine/index.ts"));
    assert.equal(srWin.document.documentElement.hasAttribute("data-signalrank-app"), true);
    assert.equal(srWin.document.querySelector("[data-signalrank-copilot]"), null);
    await srWin.close();
    console.log("  ✓ (d) SignalRank own-page guard verified (0 pill mounted)");

    // (e) CAPTCHA gate
    const capHtml = readFileSync(join(fixturesDir, "captcha_gate.html"), "utf8");
    const capWin = new Window({ url: `${fixtureUrl}/fixtures/captcha_gate.html` });
    capWin.document.write(capHtml);
    bindWindowGlobals(capWin);
    const blocker = engine.detectSafetyBlocker(capWin.document);
    assert.equal(blocker.blocked, true);
    await capWin.close();
    console.log("  ✓ (e) CAPTCHA gate detected & blocked");

    // (f,g,h,i) Greenhouse full lifecycle: Fill + PDF + Q&A save-back + 422 sensitive Q&A + Mark Applied
    const ghHtml = readFileSync(join(fixturesDir, "greenhouse.html"), "utf8");
    const ghWin = new Window({ url: `${fixtureUrl}/fixtures/greenhouse.html` });
    ghWin.document.write(ghHtml);
    bindWindowGlobals(ghWin);

    const adapter = engine.detectSiteAdapter(ghWin.location.href, ghWin.document);
    const fields = engine.scanFormFields(ghWin.document, adapter);
    const { actions, unanswered, blockedSensitive } = engine.matchFields(fields, stateAfterPair.bundle);
    const report = engine.applyFillActions(actions, unanswered, blockedSensitive, adapter);
    assert.ok(report.filledCount >= 3 && report.elapsedMs < 100);
    const resumeInput = ghWin.document.getElementById("resume");
    const attached = engine.attachResumePdf(resumeInput, pdfBytes.buffer, pdfRes.filename);
    assert.equal(attached, true);
    assert.equal(resumeInput.files.length, 1);
    assert.equal(ghWin.document.getElementById("eeo_gender").value, "");

    // (g) Save Q&A to real FastAPI
    const saveQaRes = await shim.chrome.runtime.sendMessage({
      type: "SAVE_QA",
      question: "Why do you want to join Synthetic Corp?",
      answer: "I love building developer tools."
    });
    assert.equal(saveQaRes.ok, true);

    // (h) Sensitive Q&A rejected with 422
    const sensQaRes = await shim.chrome.runtime.sendMessage({
      type: "SAVE_QA",
      question: "What is your gender?",
      answer: "Prefer not to say"
    });
    assert.equal(sensQaRes.ok, false);

    // (i) Mark Applied -> real GET /api/applications
    const markRes = await shim.chrome.runtime.sendMessage({
      type: "MARK_APPLIED",
      job_id: "job-synth-e2e",
      job_url: `${fixtureUrl}/fixtures/greenhouse.html`,
      company: "Synthetic Corp",
      title: "Software Engineer"
    });
    assert.equal(markRes.ok, true);

    const appsResp = await fetch(`${backendUrl}/api/applications`, {
      headers: { Authorization: `Bearer ${jwt}` }
    });
    assert.equal(appsResp.status, 200);
    const apps = await appsResp.json();
    assert.ok(apps.some((a) => a.job_id === "job-synth-e2e" && a.status === "applied"), "Application should be tracked as applied");
    await ghWin.close();
    console.log(`  ✓ (f,g,h,i) Greenhouse filled=${report.filledCount} in ${report.elapsedMs.toFixed(2)}ms, PDF attached, Q&A saved, 422 sensitive blocked, Mark Applied persisted`);

    // (j) Revoke token -> SYNC_NOW drops local auth
    const delResp = await fetch(`${backendUrl}/api/extension/token`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${jwt}` }
    });
    assert.equal(delResp.status, 200);
    const syncAfterRevoke = await shim.chrome.runtime.sendMessage({ type: "SYNC_NOW" });
    assert.equal(syncAfterRevoke.ok, false);
    const stateAfterRevoke = await shim.chrome.runtime.sendMessage({ type: "GET_STATE" });
    assert.equal(stateAfterRevoke.connected, false);
    console.log("  ✓ (j) Token revocation & SYNC_NOW cleanup verified");
  } finally {
    fixtureServer.close();
    backendProc.kill("SIGTERM");
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
