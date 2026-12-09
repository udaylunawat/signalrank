# AutoApply 2027 — Setup, Signup, Login, and Usage Guide

This guide walks through setting up the standalone **AutoApply 2027** workspace (`autoapply/` on branch `feat/autoapply-2027`), signing up and logging into supported job portals manually, configuring your local private ledger, connecting Chrome via CDP, and running guarded submissions with live **Antigravity / Codex** handover.

> [!IMPORTANT]
> **Safety & Privacy Rules ([AGENTS.md](AGENTS.md))**
> - Never commit `private/`, `artifacts/`, `.env*`, resumes, cookies, Chrome profiles, or API keys.
> - Use only **real user-approved** portals for live runs and **synthetic identities / loopback fixtures** for tests.
> - AutoApply **never bypasses** login walls, passwords, mobile OTPs, CAPTCHAs, or Cloudflare Turnstile challenges — authentication and anti-bot gates are always handled manually by you.
> - Only one executor should mutate `pilot-ledger.json` or drive a Chrome session at a time.

---

## Quick Start (One Command — Windows & macOS)

After `cd autoapply && npm ci` (Node `>= 26` + Google Chrome), you can start the local Dashboard, connect to your already logged-in Chrome window (with automatic managed sandboxed Chrome fallback), and run the guarded AutoApply workflow in **one command**:

### 1. Dry-Run Preflight (Default — Safe, Zero Submissions)

**Windows (PowerShell):**

```powershell
cd autoapply
node apply.mjs --resume C:\path\to\resume.pdf
# Equivalent npm script:
npm run apply -- --resume C:\path\to\resume.pdf
```

**macOS / Linux (zsh/bash):**

```bash
cd autoapply
node apply.mjs --resume ~/path/to/resume.pdf
# Equivalent npm script:
npm run apply -- --resume ~/path/to/resume.pdf
```

What this does automatically:
- Starts the local **Assistance Dashboard** (`http://127.0.0.1:4317`, automatically picking an open loopback port if `4317` is busy) and opens it in your browser.
- **Prefers your existing logged-in Chrome window automatically**: probes loopback CDP (`AUTOAPPLY_CDP_URL`, `127.0.0.1:9222`, `127.0.0.1:9228`) first so existing logged-in tabs are reused; if no remote-debugging port is listening (`chrome://inspect/#remote-debugging`), prints a one-line tip and falls back cleanly to a managed sandboxed Chrome profile (automatically activating 1-tab **Low Memory Mode** on laptops with `≤ 8 GB` RAM or `< 1.5 GB` available RAM).
- Stages your PDF with SHA-256 verification and preserves 100% of any existing `pilot-ledger.json` (on first run, opens the 4-Step **Onboarding Wizard** in the Dashboard so you can confirm your verified Name, Email, and facts before running).
- Runs in safe **Dry-Run Preflight** mode by default so you can inspect matches, complete any portal login/CAPTCHA manually via the Assistance Inbox, and review before authorizing live applications.

### 2. Live Authorized Run (`--execute`)

Once your preferences are confirmed and you are ready to submit:

**Windows (PowerShell):**

```powershell
node apply.mjs --resume C:\path\to\resume.pdf --execute --sites naukri,instahyre,hirist,cutshort --per-site-limit 5 --query "senior sdet" --location bengaluru
```

**macOS / Linux (zsh/bash):**

```bash
node apply.mjs --resume ~/path/to/resume.pdf --execute --sites naukri,instahyre,hirist,cutshort --per-site-limit 5 --query "senior sdet" --location bengaluru
```

### 3. Key Optional Flags

| Flag | Purpose |
|---|---|
| `--attach` / `--cdp-url <ws>` | Strictly require attaching to an already logged-in Chrome window via loopback CDP (`chrome://inspect/#remote-debugging`, `127.0.0.1:9222`/`9228`) and fail if unreachable. *(Default behavior auto-attaches when listening and falls back otherwise.)* |
| `--new-browser` / `--managed-profile` | Always launch a separate managed persistent Chrome window instead of probing/attaching to an existing Chrome CDP window. |
| `--skip-onboarding` | Bypass the first-run Onboarding Wizard readiness gate. |
| `--pilot-dir <dir>` | Use an existing or custom gitignored pilot workspace (default `private/pilot`). |
| `--profile-import <export.json>` | Import a sanitized Dashboard preferences JSON snapshot for instant setup on a second laptop. |
| `--allow-approximate-timestamps` | Keep postings on portals that omit exact timestamps (e.g., Instahyre/Hirist) when `--max-age-hours` (default `24`) is enabled. |
| `--low-memory` / `--no-low-memory` | Explicitly force 1-tab sequential Low Memory Mode on or off. |
| `--no-open` / `--port <n>` | Skip auto-opening the Dashboard browser tab or choose a custom loopback port. |

Run `node apply.mjs --help` for the complete flag reference, or continue below for manual/advanced JSON-lines daemon control.

---

## 1. Prerequisites & Installation

### System Requirements
- **Node.js**: `>= 26` (see [`package.json`](package.json)). On Windows, if your system Node is older (e.g., Node 22), use a checksum-verified portable Node 26+ archive from `nodejs.org` and prepend it to `$env:PATH`.
- **Python**: `3.11+` (stdlib only for Python unit tests)
- **Browser**: Installed **Google Chrome** on macOS or Windows (auto-discovered via `CHROME_PATH` / `PLAYWRIGHT_CHROME_PATH`, `%PROGRAMFILES%`, `%PROGRAMFILES(X86)%`, `%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe`, or Playwright `channel: "chrome"` with Chromium sandbox preserved), or Chromium on Linux

### Clone & Install Dependencies

**macOS / Linux:**

```bash
git clone https://github.com/udaylunawat/signalrank.git
cd signalrank
git checkout feat/autoapply-2027
cd autoapply
npm ci
```

Verify everything passes before touching any portal:

```bash
npm test
python3 -m unittest discover -s tests -v
```

**Windows (PowerShell):**

```powershell
git clone https://github.com/udaylunawat/signalrank.git
cd signalrank
git checkout feat/autoapply-2027
cd autoapply
npm ci
npm test
python -m unittest discover -s tests -v
```

> [!NOTE]
> **Windows & Low-RAM Notes**
> - `npm test` (`scripts/run_tests.mjs`) automatically uses `--test-concurrency=1` on Windows and low-RAM hosts to prevent browser/memory contention.
> - Optional browser override on Windows: `$env:CHROME_PATH = "C:\Program Files\Google\Chrome\Application\chrome.exe"` (or `PLAYWRIGHT_CHROME_PATH`). Chromium sandboxing is always kept enabled.
> - POSIX `0600` secret/ledger permission checks automatically fall back to Windows `icacls` ACL verification (`autoapply/file_permissions.mjs`).
> - Recovery ZIP archives normalize paths to POSIX (with drive/traversal guards), and SQLite connections close explicitly to avoid `WinError 32` locks.

### Low-Memory Mode (`≤ 8 GiB` Total RAM or `< 1.5 GiB` Available RAM)

AutoApply automatically activates **Low-Memory Mode** on `≤ 8 GiB` laptops or whenever available system RAM drops below `1.5 GiB` (override via `AUTOAPPLY_LOW_MEMORY=1` / `0`, `--low-memory`, or the **Low Memory (1-tab)** toggle in the local dashboard):

```powershell
# Force Low-Memory Mode explicitly in PowerShell (macOS/Linux: export AUTOAPPLY_LOW_MEMORY=1)
$env:AUTOAPPLY_LOW_MEMORY = "1"
node scripts/playwright_pilot.mjs --pilot-dir "$env:AUTOAPPLY_PILOT_DIR" --attach-existing --low-memory
```

When Low-Memory Mode is active:
- **Strict 1-tab sequential execution**: Forces `parallelPortals: false` so portals run one at a time in a single reused tab instead of opening concurrent browser tabs per portal.
- **Lower browser memory**: Forces `trimTrackers: true`, sets `serviceWorkers: "block"`, and passes safe Chromium low-RAM flags (`--renderer-process-limit=2`, `--disable-background-networking`, `--disable-dev-shm-usage`) while keeping the sandbox enabled.
- **Dashboard 1-tab reuse**: Opening job links from the local dashboard reuses a single named browser tab (`autoapply_job_tab`) instead of spawning a new tab per click.

---

## 2. Optional OpenRouter Setup (Free Schema Mapping)

AutoApply resolves known candidate questions **deterministically first** (`resolveDeterministicFact` / `resolveOptionSelection` in `autoapply/pilot_adapters/naukri.mjs`). When an unfamiliar chatbot question appears on Naukri, it can optionally map the **field schema only** (never personal values or raw answers) using zero-cost `:free` OpenRouter models via `autoapply/generic_autofill.mjs`.

1. Create an account at [OpenRouter](https://openrouter.ai/) and generate an API key.
2. Export it in your shell only when launching the runner (never write keys into tracked files or logs):

```bash
export OPENROUTER_API_KEY="sk-or-v1-replace-with-your-key"
```

3. Optionally verify zero-cost `:free` model availability (uses no paid models):

```bash
node scripts/career_ops_free_probe.mjs
```

> If `OPENROUTER_API_KEY` is not set, AutoApply safely skips LLM calls and hands unfamiliar prompts directly back to you or Antigravity / Codex via `handover_required`.
>
> **Progressive Crystallization Shadow Mode:** Set `AUTOAPPLY_CRYSTALLIZATION_SHADOW=1` to canary-test candidate Type 1 `crystallized_rules` silently alongside Type 2 OpenRouter resolution before autonomous Type 1 promotion. On any readback mismatch, validation error, or draft-tab user edit, rules automatically demote back to Type 2.

---

## 3. Portal Signup & Manual Login Checklist

Create/verify accounts and complete **all profile/email/phone/OTP checks manually** in Chrome before running automation:

1. **Hirist** (`https://www.hirist.com/`)
   - Sign up or log in with your email/password in Chrome.
   - Verify profile details (name, email, total experience, skills) are populated on your Hirist profile.
   - Note: Jobs that redirect to `/screening` multi-question forms fail closed intentionally.

2. **Naukri** (`https://www.naukri.com/`)
   - Sign up or log in manually in Chrome; verify your phone and email are confirmed.
   - Ensure `https://www.naukri.com/mnjuser/profile` opens cleanly when signed in.
   - Note: By default, AutoApply requires the logged-in Naukri profile name/email to match `pilot-ledger.json`. If you intentionally test with a secondary profile authorized by the user, pass `"allowMixedProfile": true` in the run command.

3. **Cutshort** (`https://cutshort.io/`)
   - Sign up or log in manually in Chrome (`https://cutshort.io/profile/candidate-dashboard`).
   - Optionally complete Step 2 Talent Card onboarding manually (`currentSalary`, `desiredSalary`, `employment_status`, notice end date, college, LinkedIn, achievements), or store those verified facts in `sites.cutshort` in `pilot-ledger.json` (see Section 4) so the adapter can complete the `/profile/all-jobs` verification modal when `"allowIncompleteOnboarding": true` and `"profile_accuracy_user_confirmed": true` are explicitly set.
   - Note: Cutshort resume uploads and modal saves occasionally trigger Cloudflare Turnstile challenges. If Cloudflare blocks an endpoint or asks for human verification, stop and handle it manually in Chrome.

4. **Instahyre** (`https://www.instahyre.com/`)
   - Currently **deferred by default** because login/verification commonly requires mobile OTP challenges. Only run Instahyre after manual OTP verification and explicit batch authorization.

---

## 4. Prepare the Private Workspace, Resume PDF, and Ledger

`scripts/playwright_pilot.mjs`, `scripts/pilot_ledger.mjs`, and `scripts/benchmark_summary.mjs` are **candidate-agnostic**: point them at any gitignored pilot directory (for example `private/my-pilot/`) using `--pilot-dir` / `--dir` / `--ledger` or environment variables (`AUTOAPPLY_PILOT_DIR`, `AUTOAPPLY_LEDGER_PATH`, `AUTOAPPLY_PROFILE_DIR`).

### 4.1 Create Directory & Compute Resume SHA-256

```bash
export AUTOAPPLY_PILOT_DIR="private/my-pilot"
export AUTOAPPLY_LEDGER_PATH="$AUTOAPPLY_PILOT_DIR/pilot-ledger.json"

mkdir -p "$AUTOAPPLY_PILOT_DIR/resumes"
chmod 700 private "$AUTOAPPLY_PILOT_DIR"
cp /absolute/path/to/your-reviewed-resume.pdf "$AUTOAPPLY_PILOT_DIR/resumes/resume.pdf"
shasum -a 256 "$AUTOAPPLY_PILOT_DIR/resumes/resume.pdf"
```

Save the 64-character hex digest for `resumeSha256` in your commands and ledger.

### 4.2 Create `$AUTOAPPLY_PILOT_DIR/pilot-ledger.json`

Use only **truthful, user-confirmed facts** (unknown facts intentionally block submissions). Below is a complete **synthetic** starter template:

```json
{
  "candidate": "Alex Example",
  "email": "alex.example@example.com",
  "candidate_facts": {
    "name": "Alex Example",
    "email": "alex.example@example.com",
    "city": "Pune",
    "experience_years": "8",
    "notice_days": 60,
    "notice_period_label": "2 months",
    "current_ctc_lpa": 24,
    "fixed_ctc_lpa": 20,
    "variable_ctc_lpa": 4,
    "expected_ctc_lpa": 36,
    "serving_notice": "No",
    "work_mode": "Hybrid",
    "college": "Example Institute of Technology",
    "linkedin_url": "https://www.linkedin.com/in/alex-example-placeholder",
    "willing_to_relocate": "Yes",
    "notice_negotiable": "Yes",
    "ctc_negotiable": "Yes",
    "relocation_cities": [
      "Pune",
      "Bengaluru",
      "Bangalore",
      "Hyderabad",
      "Chennai",
      "Mumbai",
      "Remote"
    ],
    "skill_experience_years": {
      "automation": 8,
      "qa": 8,
      "testing": 8,
      "selenium": 6,
      "java": 6,
      "api": 6,
      "rest assured": 5,
      "playwright": 4,
      "typescript": 4,
      "python": 4
    }
  },
  "sites": {
    "cutshort": {
      "status": "ready",
      "current_city": "Pune",
      "profile_accuracy_user_confirmed": true,
      "employment_status": "On notice period",
      "current_salary_lpa": 24,
      "desired_salary_lpa": 36,
      "notice_period_days": 60,
      "notice_period_label": "2 months",
      "college": "Example Institute of Technology",
      "linkedin_url": "https://www.linkedin.com/in/alex-example-placeholder",
      "achievements": "Concise verified summary from your resume (used only if Screen 2 asks for achievements).",
      "intro_message": "Hi, I am interested in this role. My resume is attached for your review.",
      "pending": []
    }
  },
  "playwright_batch_history": [],
  "reconciliations": [],
  "playwright_batch": {
    "id": "pilot-batch-001",
    "limits": {
      "cutshort": 1,
      "hirist": 1,
      "naukri": 1
    },
    "deferred": [
      "instahyre"
    ],
    "authorization": "Explicit batch 001: up to 1 verified submission per active portal."
  },
  "playwright_attempts": [],
  "saved_form_answers": []
}
```

> [!WARNING]
> **Ledger Batch & Retry Guard (`autoapply/pilot_guard.mjs` + `scripts/pilot_ledger.mjs`)**
> - Every `run` attempt validates `command.batchId === ledger.playwright_batch.id` and enforces per-site batch `limits` (`1..25` submissions per portal per batch; `1` per site in the starter template above).
> - Never hand-edit `pilot-ledger.json` while a runner is active. Use the locked atomic CLI `scripts/pilot_ledger.mjs` to inspect status, rotate batches, or record reconciliations:
>   ```bash
>   # Inspect current batch, per-site counts, and blocked/reconciled summary
>   node scripts/pilot_ledger.mjs status --ledger "$AUTOAPPLY_LEDGER_PATH"
>
>   # Reconcile an unconfirmed attempt after inspecting the live posting page
>   node scripts/pilot_ledger.mjs reconcile \
>     --ledger "$AUTOAPPLY_LEDGER_PATH" \
>     --attempt-id "<unconfirmed-attempt-uuid>" \
>     --key "naukri:000000000000" \
>     --status-observed not_applied_observed \
>     --evidence-path /abs/path/to/reconciliation.json
>   ```

---

## 5. Connect Chrome to the Pilot Daemon

From inside `autoapply/`:

### Option A: Attach to Your Logged-In Chrome (`--attach-existing`, Recommended)

This reuses the live Chrome session where you manually signed into Hirist, Naukri, and Cutshort — no cookies are copied on disk, and `autoapply/cdp_bridge.mjs` enforces **loopback WebSocket only (`127.0.0.1:9222`)** and filters targets to allowed portal domains (`hirist.com`, `naukri.com`, `cutshort.io`, `instahyre.com`).

1. Open Chrome and navigate to:
   ```text
   chrome://inspect/#remote-debugging
   ```
   Enable remote debugging on loopback port `9222`.
2. Start the persistent JSON-lines pilot daemon:
   ```bash
   node scripts/playwright_pilot.mjs --pilot-dir "$AUTOAPPLY_PILOT_DIR" --attach-existing
   ```
   *(Optional flags: `--ledger <path>`, `--cdp-url <ws-url>`, `--allowed-hosts <csv>`, `--capture-mode balanced|minimal|full` [default `balanced`], `--pace-profile balanced|conservative`, `--trim-trackers`.)*
3. Chrome will show a one-time **"Allow remote debugging?"** dialog — click **Allow**.
4. Wait for the stdout handshake line:
   ```json
   {"status":"existing_session_connected","mode":"user_approved_existing_chrome","instahyre":"deferred"}
   ```

### Option B: Launch an Isolated Headed Playwright Profile

If you prefer a dedicated sandboxed profile instead of attaching to Chrome:

```bash
node scripts/playwright_pilot.mjs \
  --pilot-dir "$AUTOAPPLY_PILOT_DIR" \
  --profile-dir private/my-playwright-profile
```

This creates `private/my-playwright-profile/`, opens `cutshort.io`, `hirist.com`, and `naukri.com`, and emits `{"status":"manual_login_ready",...}`. Log in manually on each tab before sending apply commands.

### Option C: Launch the Local Control & Live Assistance Dashboard (Recommended for Interactive Runs)

Start the **loopback-only** (`127.0.0.1`) Control & Live Assistance Dashboard in a separate terminal:

```bash
node scripts/dashboard_server.mjs --pilot-dir "$AUTOAPPLY_PILOT_DIR"
```

*(By default this binds to `http://127.0.0.1:4317` and prints a `dashboard_ready` JSON line.)*

Then pass `--dashboard-url http://127.0.0.1:4317` (or export `AUTOAPPLY_DASHBOARD_URL=http://127.0.0.1:4317`) when launching the pilot daemon:

```bash
node scripts/playwright_pilot.mjs \
  --pilot-dir "$AUTOAPPLY_PILOT_DIR" \
  --attach-existing \
  --dashboard-url http://127.0.0.1:4317
```

The dashboard provides:
- **Overview, Portal Health & Batch Control**: Live KPIs, per-portal Health/AIMD Pace/Hourly Budget strip (with one-click **Pause / Resume**), **Selector Drift Alerts** (when self-healing fallback tiers fire), **One-Click Auto-Reconcile** on `unconfirmed` attempts, batch rotation (`advance-batch`), and manual reconciliation (`reconcile`) backed by locked atomic `pilot_guard.mjs` mutations.
- **Assistance Inbox (Pause & Resume + Sound/Desktop Alerts)**: When an adapter encounters a **CAPTCHA / Cloudflare Turnstile**, **login/session expiry**, **mobile OTP**, or an **unknown form question**, AutoApply **never bypasses** the gate — it pauses the run, surfaces a card in the Assistance Inbox, and optionally plays a synthesized Web Audio chime + Desktop `Notification` when **Sound & Desktop Alerts** is enabled. Complete the challenge or login manually in Chrome and click **Resume** (or click **Abort** to fail closed).
- **Candidate Preferences, Job Skip Filters & Rate Pacing**: Edit `candidate`, `email`, `fixed_ctc_lpa`, `variable_ctc_lpa`, `current_ctc_lpa`, `expected_ctc_lpa`, `notice_days`, `notice_period_label`, `serving_notice`, `work_mode`, `preferred_locations`, `relocation_cities`, `skill_experience_years`, Cutshort onboarding preferences, **Job Skip Filters** (`excluded_companies`, `excluded_title_keywords`, `min_salary_lpa`), and **Rate Pacing Profile** (`balanced` vs `conservative`) directly in the UI.
- **Saved Q&A Bank (`saved_form_answers`) & Profile JSON Export/Import**: View, add, edit, or delete reusable form answers (`all` or per-portal, matched with exact, containment, and fuzzy synonym Jaccard matching), and **Export / Import** a sanitized profile JSON snapshot (excluding attempts, reconciliations, resume paths/hashes, and secrets).

---

## 6. Running AutoApply (JSON-Lines Stdin Protocol)

Keep one process running and feed single-line JSON commands on `stdin` (or pipe/write interactively to the running daemon):

### 6.1 Check Open Tabs
```json
{"op":"status"}
```

### 6.2 Discover & Inspect Candidate Jobs

Discover unapplied jobs from a portal feed — either with default feeds, custom `query`/`location` (for Naukri), or an explicit `searchUrl`:
```json
{"op":"discover","site":"hirist","limit":5}
{"op":"discover","site":"naukri","query":"backend engineer","location":"bengaluru","limit":5}
{"op":"discover","site":"cutshort","limit":5}
```

Inspect a specific posting's live heading (`h1`) and visible action buttons without clicking Apply:
```json
{"op":"inspect","url":"https://www.naukri.com/job-listings-example-000000000000"}
```

### 6.3 Dry-Run Preflight (`"execute": false`)

Always preflight first when validating a new session or posting. This checks profile identity matching and target heading (`expectedTitle`) without claiming a ledger attempt or clicking Apply:

```json
{"op":"run","site":"hirist","execute":false,"batchId":"pilot-batch-001","jobUrl":"https://www.hirist.com/j/example-role-0000000","expectedTitle":"Example QA Automation Lead","resumePath":"/abs/path/to/autoapply/private/my-pilot/resumes/resume.pdf","resumeSha256":"<64-char-sha256>"}
```

Expected response: `{"status":"ready",...}`.

### 6.4 Execute Live Submissions (`"execute": true`) & Parallel Autonomous Batches

Multi-portal autonomous batches (`op: "autonomous"`) run **cross-portal parallel lanes** (one persistent reused tab per portal, strictly sequential within each portal) with per-portal AIMD pacing, `Retry-After` obedience, and up to `1..25` authorized submissions per portal per batch.

You can also inspect or control pacing and reconciliation at runtime via stdin ops:
```json
{"op":"rate_status"}
{"op":"pause_portal","site":"naukri","reason":"manual_check"}
{"op":"resume_portal","site":"naukri"}
{"op":"reconcile_auto","attemptId":"<uuid>","site":"naukri","jobUrl":"https://www.naukri.com/job-listings-example-000000000000"}
```

**Hirist:**
```json
{"op":"run","site":"hirist","execute":true,"batchId":"pilot-batch-001","jobUrl":"https://www.hirist.com/j/example-role-0000000","expectedTitle":"Example QA Automation Lead","resumePath":"/abs/path/to/autoapply/private/my-pilot/resumes/resume.pdf","resumeSha256":"<64-char-sha256>"}
```

**Naukri** (with deterministic chatbot + OpenRouter schema fallback + Antigravity/Codex handover):
```json
{"op":"run","site":"naukri","execute":true,"batchId":"pilot-batch-001","jobUrl":"https://www.naukri.com/job-listings-example-000000000000","expectedTitle":"Example SDET","resumePath":"/abs/path/to/autoapply/private/my-pilot/resumes/resume.pdf","resumeSha256":"<64-char-sha256>","handoverTimeoutMs":90000}
```
*(Add `"allowMixedProfile": true` only if you explicitly intend to test using a different logged-in Naukri profile name than `ledger.candidate`.)*

**Cutshort** (once onboarding modal is saved once, `"skipDashboardResumeUpload": true` skips redundant dashboard re-uploads and submits directly through the `"You are applying for ..."` `Send` dialog):
```json
{"op":"run","site":"cutshort","execute":true,"batchId":"pilot-batch-001","jobUrl":"https://cutshort.io/job/Example-SDET-00000000","expectedTitle":"Example SDET","resumePath":"/abs/path/to/autoapply/private/my-pilot/resumes/resume.pdf","resumeSha256":"<64-char-sha256>","allowIncompleteOnboarding":true,"skipDashboardResumeUpload":true,"handoverTimeoutMs":90000}
```

#### Shared-Profile Resume Caching (Naukri, Hirist, Cutshort)
- Unlike company-specific ATS portals (Greenhouse/Lever/Workday) where each application attaches its own isolated tailored PDF, **Naukri**, **Hirist**, and **Cutshort** store one **shared profile resume**.
- After the first confirmed upload, AutoApply records `sites.<portal>.uploaded_resume_sha256` and `sites.<portal>.uploaded_resume_account_hash` in `pilot-ledger.json`.
- Subsequent runs with the **same** `resumeSha256` and portal account automatically skip redundant profile uploads (`evidence.resume_upload.skipped = true`, `reason = "unchanged_shared_profile_resume"`).
- Uploads run automatically again if the PDF SHA-256 changes, the logged-in portal account changes, or you pass `"forceResumeUpload": true` (or `"reuseSharedProfileResume": false`).

### 6.5 Live Handover Back to Antigravity / Codex (When Extra Details Are Needed)

When a Naukri chatbot asks an unfamiliar question that neither deterministic facts nor schema mapping can answer, the daemon pauses and prints:

```json
{"status":"handover_required","token":"550e8400-e29b-41d4-a716-446655440000","site":"naukri","attemptId":"<uuid>","posting_id":"000000000000","jobUrl":"...","round":6,"questionText":"Resigned ?, Last working Day","controlType":"text","options":[]}
```

Reply on `stdin` before `handoverTimeoutMs` expires:

```json
{"op":"answer","token":"550e8400-e29b-41d4-a716-446655440000","values":["Yes, on notice period (60 days)"],"source":"antigravity_handover"}
```

To cancel safely instead of guessing:

```json
{"op":"answer","token":"550e8400-e29b-41d4-a716-446655440000","abort":true,"reason":"requires_manual_user_input"}
```

### 6.6 Rotating Batches & Closing Cleanly

To authorize another round after a batch's per-site limits are consumed, use `scripts/pilot_ledger.mjs advance-batch` (which atomically archives the previous batch into `playwright_batch_history` under the ledger lock):

```bash
node scripts/pilot_ledger.mjs advance-batch \
  --ledger "$AUTOAPPLY_LEDGER_PATH" \
  --id pilot-batch-002 \
  --limits cutshort=1,hirist=1,naukri=1 \
  --deferred instahyre \
  --authorization "Explicit batch 002: up to 1 verified submission per active portal."
```

Then pass `"batchId":"pilot-batch-002"` in subsequent `op: "run"` commands.

Close the daemon gracefully when done:
```json
{"op":"close"}
```

---

## 7. Benchmarking & Troubleshooting

### Aggregate Benchmarks Across Confirmed Runs

```bash
node scripts/benchmark_summary.mjs --dir "$AUTOAPPLY_PILOT_DIR"
# Options:
node scripts/benchmark_summary.mjs --dir "$AUTOAPPLY_PILOT_DIR" --markdown-only
node scripts/benchmark_summary.mjs --dir "$AUTOAPPLY_PILOT_DIR" --json-only
```

Evidence JSONs, HTML snapshots, full-page screenshots, and per-run timing files (`benchmark-<site>-<seq>-<batchId>-<ts>.json`) are written with `0600` permissions inside `$AUTOAPPLY_PILOT_DIR/`.

### Common Blocks & Expected Behavior
- **`Batch limit reached for <site>`**: Expected guardrail — rotate `playwright_batch.id` via `node scripts/pilot_ledger.mjs advance-batch ...` only when authorized for the next round.
- **`unconfirmed` attempt blocks retry**: Inspect the live job URL first. If not applied, record `"not_applied_observed"` via `node scripts/pilot_ledger.mjs reconcile ...`; if already applied, record `"submitted_observed"` so `benchmark_summary.mjs` counts it without re-submitting.
- **`Hirist job redirected to recruiter screening questionnaire`**: Intentional fail-closed stop; answer `/screening` forms manually if you want to submit that role.
- **`Cutshort modal remained open` / `HTTP 400` or Cloudflare challenge**: Check `evidence.modal_resume_upload` / `evidence.post_save_responses` and the `cutshort-failure.png` screenshot in `$AUTOAPPLY_PILOT_DIR/playwright-pages/`. Resolve any missing confirmed fact or Cloudflare check in Chrome before retrying.
- **Port `9222` / CDP connection error**: Confirm Chrome remote debugging is enabled on `127.0.0.1:9222` (`chrome://inspect/#remote-debugging`) and no stale `pilot-ledger.json.lock` exists from a crashed process.


## ATS, Workday, Simplify Copilot & OpeningsFirst Setup

1. **Attach Chrome with Simplify Copilot:** Start Chrome with `--remote-debugging-port=9222` (or `9228`) and sign in to your job portals / `openingsfirst.com` with the **Simplify Copilot** extension installed. `apply.mjs` defaults to `attachMode: 'auto'` so it reuses that Chrome session.
2. **Run HiringCafe / OpeningsFirst → ATS in Safe Draft Mode:**
   ```bash
   node apply.mjs --resume ~/Documents/resume.pdf --sites hiringcafe,openingsfirst --enable-ats --ats-mode=draft --simplify=auto --query "senior sdet"
   ```
3. **Use OpeningsFirst MCP Exports (`--targets-file`):**
   ```bash
   node apply.mjs --resume ~/Documents/resume.pdf --enable-ats --targets-file ./targets.jsonl --ats-mode=draft
   ```
4. **Safety Modes:** Keep `--ats-mode=draft` (default) to review every ATS/Workday application in the Dashboard before clicking **Approve & Submit Draft**. Workday Sign-In, Create Account, and Email OTP screens always pause for manual human completion.

## Allow-Once Persistent CDP Relay (Chrome 136+)

AutoApply's `--persistent-cdp` mode (enabled by default) keeps a single loopback-only CDP relay (`127.0.0.1:9228`) connected to Chrome's `chrome://inspect/#remote-debugging` endpoint (`127.0.0.1:9222`). Approve Chrome's native **Allow** prompt once, and subsequent `apply.mjs` runs reuse the session automatically.

- Disable per run: `--no-persistent-cdp`
- Stop the background relay: `node apply.mjs --stop-cdp-relay`

## Workday Account Creation & Credential Vault

1. **Enable opt-in account creation** (off by default; requires `--execute` for live submission):
   ```bash
   node apply.mjs --resume ~/Documents/resume.pdf --execute --enable-ats --allow-account-creation
   ```
   - Generates a strong password per Workday tenant and saves it to your OS Credential Vault (**macOS Keychain**, **Windows DPAPI**, **Linux Secret Service**, or **AES-256-GCM** encrypted file fallback) **before** clicking Create Account.
   - Email OTP / CAPTCHA walls still pause for human handover.
   - Standard Chrome form submission triggers Chrome's native Google Password Manager *"Save password?"* bubble.
2. **Export credentials to Chrome Password Manager**:
   ```bash
   node apply.mjs --export-passwords-csv ~/Downloads/workday-passwords.csv
   ```
   Import at `chrome://password-manager/settings` and delete the CSV immediately after importing.
