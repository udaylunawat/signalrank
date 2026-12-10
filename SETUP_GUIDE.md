# AutoApply 2027 — Setup, Signup, Login, and Usage Guide

This guide walks through setting up the standalone **AutoApply 2027** workspace (`autoapply/` on branch `feat/autoapply-2027`), signing up and logging into supported job portals manually, configuring your local private ledger, connecting Chrome via CDP, and running guarded submissions with live **Antigravity / Codex** handover.

> [!IMPORTANT]
> **Safety & Privacy Rules ([AGENTS.md](AGENTS.md))**
> - Never commit `private/`, `artifacts/`, `.env*`, resumes, cookies, Chrome profiles, or API keys.
> - Use only **real user-approved** portals for live runs and **synthetic identities / loopback fixtures** for tests.
> - AutoApply **never bypasses** login walls, passwords, mobile OTPs, CAPTCHAs, or Cloudflare Turnstile challenges — authentication and anti-bot gates are always handled manually by you.
> - Only one executor should mutate `pilot-ledger.json` or drive a Chrome session at a time.

---

## 1. Prerequisites & Installation

### System Requirements
- **Node.js**: `>= 26` (see [`package.json`](package.json))
- **Python**: `3.11+` (stdlib only for Python unit tests)
- **Browser**: Installed **Google Chrome** on macOS (default) or Chromium on Linux

### Clone & Install Dependencies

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

Expected baseline: `291/291` Node tests passing (~20s via parallel loopback Chromium server pool in `scripts/run_tests.mjs`) and `24/24` Python tests passing (~0.091s). You can also verify hot-path performance with `node scripts/perf_benchmark.mjs`.

---

## 2. Optional OpenRouter Setup (Free Schema Mapping)

AutoApply resolves known candidate questions **deterministically first** (`resolveDeterministicFact` / `resolveOptionSelection` in `autoapply/pilot_adapters/naukri.mjs`). When an unfamiliar chatbot question appears on Naukri, it can optionally map the **field schema only** (never personal values or raw answers) using zero-cost `:free` OpenRouter models via `autoapply/generic_autofill.mjs`.

1. Create an account at [OpenRouter](https://openrouter.ai/) and generate an API key.
2. Export it in your shell only when launching the runner (never write keys into tracked files or logs):

```bash
export OPENROUTER_API_KEY="<your-openrouter-api-key>"
```

3. Optionally verify zero-cost `:free` model availability (uses no paid models):

```bash
node scripts/career_ops_free_probe.mjs
```

> If `OPENROUTER_API_KEY` is not set, AutoApply safely skips LLM calls and hands unfamiliar prompts directly back to you or Antigravity / Codex via `handover_required`.

---

## 3. Portal Signup & Manual Login Checklist

Create/verify accounts and complete **all profile/email/phone/OTP checks manually** in Chrome before running automation:

1. **Hirist** (`https://www.hirist.com/` / `https://www.hirist.tech/`)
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
  "email": "alex.example@example.invalid",
  "candidate_facts": {
    "name": "Alex Example",
    "email": "alex.example@example.invalid",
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

This reuses the live Chrome session where you manually signed into Hirist, Naukri, and Cutshort — no cookies are copied on disk, and `autoapply/cdp_bridge.mjs` enforces **loopback WebSocket only (`127.0.0.1:9222`)** and filters targets to allowed portal domains (`hirist.com`, `hirist.tech`, `naukri.com`, `cutshort.io`, `instahyre.com`, plus ATS / external company-portal hosts when enabled).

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

Start the **loopback-only** (`127.0.0.1`) Control & Live Assistance Dashboard in a separate terminal (pass `--cdp-url http://127.0.0.1:9222` to enable live Simplify Copilot CDP status probing):

```bash
node scripts/dashboard_server.mjs \
  --pilot-dir "$AUTOAPPLY_PILOT_DIR" \
  --cdp-url http://127.0.0.1:9222
```

*(By default this binds to `http://127.0.0.1:4317` and prints a `dashboard_ready` JSON line.)*

Then pass `--dashboard-url http://127.0.0.1:4317` (or export `AUTOAPPLY_DASHBOARD_URL=http://127.0.0.1:4317`) when launching `apply.mjs go` or the pilot daemon:

```bash
node scripts/playwright_pilot.mjs \
  --pilot-dir "$AUTOAPPLY_PILOT_DIR" \
  --attach-existing \
  --dashboard-url http://127.0.0.1:4317
```

The Control Center Dashboard provides:
- **Overview, Portal Health & Batch Control**: Live KPIs, per-portal Health/AIMD Pace/Hourly Budget strip (with one-click **Pause / Resume**), **Selector Drift Alerts** (when self-healing fallback tiers fire), **One-Click Auto-Reconcile** on `unconfirmed` attempts, batch rotation (`advance-batch`), and manual reconciliation (`reconcile`) backed by locked atomic `pilot_guard.mjs` mutations.
- **Simplify Copilot First → AutoApply Residual Telemetry & Quick Queue**: Live Simplify Copilot status pill + fill-ratio bar (`Simplify filled` vs `AutoApply filled`), **Quick Queue Any Job URL** across all 17 supported sites with live URL classification, **Redirect Lineage**, and the **Assisted ATS Queue** for Tier-2 / external company-portal drafts (with `Open Next 5 Tabs` and `Copy Simplify Sync`).
- **Assistance Inbox (Pause & Resume + Sound/Desktop Alerts)**: When an adapter encounters a **CAPTCHA / Cloudflare Turnstile**, **login/session expiry**, **mobile OTP**, or an **unknown form question**, AutoApply **never bypasses** the gate — it pauses the run, surfaces a card in the Assistance Inbox, and optionally plays a synthesized Web Audio chime + Desktop `Notification` when **Sound & Desktop Alerts** is enabled. Complete the challenge or login manually in Chrome and click **Resume** (or click **Abort** to fail closed).
- **Candidate Preferences, Job Skip Filters & Rate Pacing**: Edit `candidate`, `email`, `fixed_ctc_lpa`, `variable_ctc_lpa`, `current_ctc_lpa`, `expected_ctc_lpa`, `notice_days`, `notice_period_label`, `serving_notice`, `work_mode`, `preferred_locations`, `relocation_cities`, `skill_experience_years`, Cutshort onboarding preferences, **Job Skip Filters** (`excluded_companies`, `excluded_title_keywords`, `min_salary_lpa`), and **Rate Pacing Profile** (`balanced` vs `conservative`) directly in the UI.
- **Saved Q&A Bank (`saved_form_answers`, Batch Save) & Profile JSON Export/Import**: View, add, batch-save, edit, or delete reusable form answers (`all` or per-portal, matched with exact, containment, and fuzzy synonym Jaccard matching), and **Export / Import** a sanitized profile JSON snapshot (excluding attempts, reconciliations, resume paths/hashes, and secrets).

---

## 5b. Simplify Copilot Extension + Chrome CDP Setup & Verification

AutoApply runs **Simplify Copilot First → AutoApply Residual** by default (`--simplify-first`) on Tier-1 ATS (`greenhouse`, `lever`, `ashby`, `workday`), Tier-2 assisted ATS (`icims`, `taleo`, `successfactors`, `smartrecruiters`, `bamboohr`, `workable`), and generic `company_portal` forms.

### 1. Install Simplify Copilot & Launch Chrome with CDP (`127.0.0.1:9222`)
1. Install and sign into the **Simplify Copilot** Chrome extension in your normal Chrome profile.
2. Enable remote debugging on loopback port `9222` via `chrome://inspect/#remote-debugging`, **or** launch Chrome with `--remote-debugging-port=9222`:
   ```bash
   # macOS
   "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
     --remote-debugging-port=9222

   # Linux (Chromium / Chrome)
   google-chrome --remote-debugging-port=9222
   ```
   *(AutoApply never copies your personal Chrome profile or reads cookies/credentials from disk; `cdp_bridge.mjs` connects strictly over loopback `127.0.0.1:9222`.)*

### 2. Verify Readiness with `apply.mjs doctor`
```bash
node .agents/skills/autoapply/bin/apply.mjs doctor \
  --pilot-dir "$AUTOAPPLY_PILOT_DIR"
```
Check the `cdp` and `simplify_copilot` blocks in the JSON output:
- `cdp.reachable: true` confirms Chrome is listening on `127.0.0.1:9222`.
- `simplify_copilot.installed: true` and `simplify_copilot.activeInCdp: true` confirm Simplify Copilot is loaded in the attached Chrome session (along with its `extensionId`).
- `ready_for_go: true` confirms your ledger is unlocked and your reviewed resume PDF is present.

### 3. How Simplify-First + AutoApply Residual Works
1. On ATS and external company portals, `autoapply/simplify_copilot.mjs` detects Simplify's overlay (light DOM, open Shadow DOM, or iframe), clicks Simplify's Autofill trigger first, and waits for DOM/input mutations to settle.
2. It compares PII-free pre/post field value hashes and marks every valid field filled by Simplify so AutoApply **never overwrites** it.
3. AutoApply's deterministic Tier-0 facts, saved Q&A bank, and optional Tier-1 schema-only mapper fill **only the residual unfilled or invalid fields** (and attach your reviewed resume PDF if Simplify did not already upload one).
4. **Opt-out & fallback:** Pass `--no-simplify` to run 100% AutoApply without Simplify. If Simplify is not installed or not detected on a page, AutoApply automatically handles 100% of fields cleanly as fallback.

---

## 5c. Naukri External Company Portals & `apply.mjs go`

`apply.mjs go` is the effortless single-command entry point covering all **17 supported sites** (`naukri`, `cutshort`, `hirist`, `instahyre`, `hiringcafe`, `openingsfirst`, `greenhouse`, `lever`, `ashby`, `workday`, `icims`, `taleo`, `successfactors`, `smartrecruiters`, `bamboohr`, `workable`, `company_portal`). It auto-attaches to Chrome CDP when reachable, enables `--simplify-first` and `--allow-external-redirect` by default, and always defaults to **dry-run** (`execute: false`).

### 1. Discover Naukri Roles Including External Company Portals
```bash
node .agents/skills/autoapply/bin/apply.mjs discover \
  --pilot-dir "$AUTOAPPLY_PILOT_DIR" \
  --site naukri \
  --query "staff sdet" \
  --location "bengaluru" \
  --limit 10 \
  --include-external-redirects
```

### 2. Dry-Run Preflight (Default — Never Submits)
```bash
# Process queued jobs from jobs.jsonl
node .agents/skills/autoapply/bin/apply.mjs go \
  --pilot-dir "$AUTOAPPLY_PILOT_DIR" \
  --limit 5

# Or target a single Naukri / ATS / company-portal URL directly
node .agents/skills/autoapply/bin/apply.mjs go \
  --pilot-dir "$AUTOAPPLY_PILOT_DIR" \
  --url "https://www.naukri.com/job-listings-example-000000000000"
```
- When a Naukri listing redirects to an external employer site ("Apply on company site"), AutoApply follows and classifies the destination (Tier-1 ATS vs Tier-2 ATS vs generic `company_portal`), runs **Simplify First → AutoApply Residual**, and records full `source_key` lineage in `pilot-ledger.json` (`redirect_lineage`, `assisted_ats_queue`, `simplify_metrics`) and `jobs.jsonl`.
- Pass `--native-only` to skip external redirects, or `--no-simplify` to bypass Simplify.

### 3. Live Execution (Explicit Authorization Only)
```bash
node .agents/skills/autoapply/bin/apply.mjs go \
  --pilot-dir "$AUTOAPPLY_PILOT_DIR" \
  --execute \
  --batch pilot-batch-001 \
  --limit 3
```
- **Hard Guardrails:** Live submission requires explicit `--execute --batch <id>` matching `pilot-ledger.json`. **Tier-2 ATS** (`icims`, `taleo`, `successfactors`, `smartrecruiters`, `bamboohr`, `workable`) and generic **`company_portal`** destinations remain **strictly draft-only** (prefilled and queued in `assisted_ats_queue` for human review, never autonomously submitted). **Workday** account creation is strictly opt-in via `--allow-account-creation`.

### 4. Batch Q&A Learning Loop
When a run encounters unfamiliar screening questions, AutoApply fails closed and records them in `pending_unknown_questions`. Answer them once so every future run resolves deterministically at Tier 0:

```bash
# 1. Inspect pending questions (outputs a ready-to-fill JSON template)
node .agents/skills/autoapply/bin/apply.mjs learn pending --pilot-dir "$AUTOAPPLY_PILOT_DIR"

# 2. Save multiple answers atomically in one command (or use the Control Center Dashboard)
node .agents/skills/autoapply/bin/apply.mjs learn batch \
  --pilot-dir "$AUTOAPPLY_PILOT_DIR" \
  --file answers.json
```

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
{"status":"handover_required","token":"<handover-token-uuid>","site":"naukri","attemptId":"<uuid>","posting_id":"000000000000","jobUrl":"...","round":6,"questionText":"Resigned ?, Last working Day","controlType":"text","options":[]}
```

Reply on `stdin` before `handoverTimeoutMs` expires:

```json
{"op":"answer","token":"<handover-token-uuid>","values":["Yes, on notice period (60 days)"],"source":"antigravity_handover"}
```

To cancel safely instead of guessing:

```json
{"op":"answer","token":"<handover-token-uuid>","abort":true,"reason":"requires_manual_user_input"}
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
