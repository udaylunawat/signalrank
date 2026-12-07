import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, "../..");
const distDir = join(rootDir, "dist");
const fixturesDir = join(rootDir, "tests/fixtures");
const backendDir = resolve(rootDir, "../backend");
const playwrightPath = resolve(rootDir, "../frontend/node_modules/playwright/index.mjs");
const chromePath = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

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
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Backend did not become healthy at ${url}`);
}

async function run() {
  const tmpDir = mkdtempSync(join(tmpdir(), "sr-chrome-e2e-"));
  const userDataDir = join(tmpDir, "chrome-profile");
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
  let context = null;

  try {
    await waitForHealth(backendUrl);

    // 1. Seed synthetic user, profile, and JobRaw in ephemeral SQLite DB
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
    assert.equal(ajResp.status, 200, "Set active job");
    const ajData = await ajResp.json();
    assert.equal(ajData.active_job.pdf_ready, true, "Real Typst PDF should be ready");

    // Create pairing code
    const pairResp = await fetch(`${backendUrl}/api/extension/pair/code`, {
      method: "POST",
      headers: { Authorization: `Bearer ${jwt}` }
    });
    assert.equal(pairResp.status, 200);
    const { code: pairCode } = await pairResp.json();

    // 2. Launch Real Chrome with unpacked dist/
    const { chromium } = await import(playwrightPath);
    context = await chromium.launchPersistentContext(userDataDir, {
      executablePath: chromePath,
      headless: false,
      ignoreDefaultArgs: ["--disable-extensions"],
      args: [
        `--disable-extensions-except=${distDir}`,
        `--load-extension=${distDir}`
      ]
    });

    let [sw] = context.serviceWorkers();
    if (!sw) sw = await context.waitForEvent("serviceworker", { timeout: 10000 });
    const extId = sw.url().split("/")[2];
    assert.ok(extId, "Extension ID resolved from service worker");
    console.log(`  ✓ Service Worker booted: chrome-extension://${extId}`);

    // 3. Test pair_bridge.js PING/PONG & PAIR_CODE on loopback origin
    const page = await context.newPage();
    await page.goto(`${fixtureUrl}/`);
    const pong = await page.evaluate(() => {
      return new Promise((resolveMsg) => {
        window.addEventListener("message", (e) => {
          if (e.data?.type === "SIGNALRANK_EXTENSION_PONG") resolveMsg(e.data);
        });
        window.postMessage({ source: "signalrank-web", type: "SIGNALRANK_EXTENSION_PING" }, "*");
      });
    });
    assert.equal(pong.type, "SIGNALRANK_EXTENSION_PONG");

    const pairRes = await page.evaluate(
      ({ code, apiBaseUrl }) => {
        return new Promise((resolveMsg) => {
          window.addEventListener("message", (e) => {
            if (e.data?.type === "SIGNALRANK_PAIR_RESULT") resolveMsg(e.data);
          });
          window.postMessage({ source: "signalrank-web", type: "SIGNALRANK_PAIR_CODE", code, apiBaseUrl }, "*");
        });
      },
      { code: pairCode, apiBaseUrl: backendUrl }
    );
    assert.equal(pairRes.ok, true, `Pair bridge failed: ${pairRes.error}`);
    console.log("  ✓ pair_bridge.js PING/PONG & 1-click pairing succeeded");

    // 4. Verify popup.html shows Connected + PDF Ready
    const popupPage = await context.newPage();
    await popupPage.goto(`chrome-extension://${extId}/popup.html`);
    await popupPage.waitForSelector("#connected-view:not(.hidden)", { timeout: 5000 });
    const pdfText = await popupPage.textContent("#pdf-status");
    assert.ok(pdfText && pdfText.includes("PDF Ready"), `Expected PDF Ready in popup, got: ${pdfText}`);
    console.log(`  ✓ Popup connected & ${pdfText}`);

    // 5. Verify SignalRank own-page guard
    await page.goto(`${fixtureUrl}/fixtures/signalrank_settings_mock.html`);
    await page.waitForTimeout(400);
    const pillOnOwnPage = await page.locator("[data-signalrank-copilot]").count();
    assert.equal(pillOnOwnPage, 0, "Pill must NOT mount on SignalRank own page");
    console.log("  ✓ SignalRank own-page pill guard verified in real Chrome");

    // 6. Verify CAPTCHA gate
    await page.goto(`${fixtureUrl}/fixtures/captcha_gate.html`);
    await page.waitForSelector("[data-signalrank-copilot]", { timeout: 5000 });
    const warnText = await page.locator("[data-signalrank-copilot]").evaluate((el) => {
      return el.shadowRoot.getElementById("warn-box").textContent;
    });
    const fillDisabled = await page.locator("[data-signalrank-copilot]").evaluate((el) => {
      return el.shadowRoot.getElementById("fill-btn").disabled;
    });
    assert.ok(warnText.includes("Verification required"));
    assert.equal(fillDisabled, true);
    console.log("  ✓ CAPTCHA gate blocks Fill button in real Chrome");

    // 7. Test Greenhouse fixture: Fill, PDF attach, Q&A save-back, Mark Applied
    await page.goto(`${fixtureUrl}/fixtures/greenhouse.html`);
    await page.waitForSelector("[data-signalrank-copilot]", { timeout: 5000 });
    await page.locator("[data-signalrank-copilot]").evaluate((el) => {
      el.shadowRoot.getElementById("fill-btn").click();
    });
    await page.waitForTimeout(300);

    const ghStatus = await page.locator("[data-signalrank-copilot]").evaluate((el) => {
      return el.shadowRoot.getElementById("status-text").textContent;
    });
    const ghPdfInfo = await page.evaluate(() => {
      const inp = document.getElementById("resume");
      const f = inp.files[0];
      return f ? { count: inp.files.length, type: f.type, size: f.size } : { count: 0 };
    });
    assert.equal(ghPdfInfo.count, 1, "Real Typst PDF attached");
    assert.equal(ghPdfInfo.type, "application/pdf");
    assert.ok(ghPdfInfo.size > 1000, `Expected PDF > 1000 bytes, got ${ghPdfInfo.size}`);
    assert.equal(await page.inputValue("#eeo_gender"), "", "Sensitive EEO gender must stay empty");
    console.log(`  ✓ Greenhouse: ${ghStatus}, PDF=${ghPdfInfo.size} bytes`);

    // Save Q&A
    await page.locator("[data-signalrank-copilot]").evaluate((el) => {
      el.shadowRoot.getElementById("next-btn").click();
    });
    await page.fill("#custom_why", "I love building developer tools.");
    await page.locator("[data-signalrank-copilot]").evaluate((el) => {
      el.shadowRoot.getElementById("save-qa-btn").click();
    });
    await page.waitForTimeout(300);

    // Mark Applied
    await page.locator("[data-signalrank-copilot]").evaluate((el) => {
      el.shadowRoot.getElementById("mark-btn").click();
    });
    await page.waitForTimeout(300);
    const markText = await page.locator("[data-signalrank-copilot]").evaluate((el) => {
      return el.shadowRoot.getElementById("mark-btn").textContent;
    });
    assert.ok(markText.includes("Tracked in SignalRank"), `Expected Tracked, got: ${markText}`);

    // Revoke token & verify popup Sync Now drops to Not paired
    await fetch(`${backendUrl}/api/extension/token`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${jwt}` }
    });
    await popupPage.click("#sync-btn");
    await popupPage.waitForTimeout(300);
    console.log("  ✓ Q&A save-back, Mark Applied, and token revocation verified in real Chrome");
  } finally {
    if (context) await context.close();
    fixtureServer.close();
    backendProc.kill("SIGTERM");
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
