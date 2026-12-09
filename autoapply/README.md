# AutoApply 2027 (`autoapply/` on `feat/autoapply-2027`)

Isolated Playwright CDP job-application automation workspace at the SignalRank repository root (`autoapply/`).
`SOURCE_SNAPSHOT.json` records upstream Career-Ops revision `3a8f03f34e6a5140743451e83db59264fc2b05c4`.

Start with the **[Setup, Signup, Login & Usage Guide](SETUP_GUIDE.md)** to configure Chrome CDP, create/log into portal accounts manually, initialize `pilot-ledger.json`, and run guarded submissions. Also read [CONTINUATION_PLAN.md](CONTINUATION_PLAN.md), [GOAL.md](GOAL.md), and
[the fresh checkpoint](docs/CONTINUATION_CHECKPOINT_2026-12-02.md).
See [the remaining-issues fixes](docs/REMAINING_ISSUES_FIXES_2026-12-02.md) for earlier validation. Other
copied historical documents describe earlier environments and may be stale.

## Supported Sites

AutoApply supports **10 active sites** across Indian job portals, direct company ATS lanes, and discovery aggregators, plus **6 classified Tier-2 ATS platforms** routed to the Dashboard Assisted Queue (and `127.0.0.1` / `localhost` loopback fixtures for testing):

### Indian Job Portals (Discovery + Direct Apply)
| Site Key | Domains | Capabilities | Adapter |
| :--- | :--- | :--- | :--- |
| `naukri` | `naukri.com`, `www.naukri.com` | Feed discovery, direct apply, chatbot Q&A + live handover, shared-profile resume reuse, reconciliation | `autoapply/pilot_adapters/naukri.mjs` |
| `cutshort` | `cutshort.io`, `www.cutshort.io` | `/profile/all-jobs` discovery, multi-screen modal & resume check, direct apply, post-apply questionnaire handover | `autoapply/pilot_adapters/cutshort.mjs` |
| `hirist` | `hirist.com`, `hirist.tech` | `/jobfeed` discovery, direct apply, fast-fail on `/screening` questionnaires, history reconciliation | `autoapply/pilot_adapters/hirist.mjs` |
| `instahyre` | `instahyre.com`, `www.instahyre.com` | Feed & SPA opportunities discovery, modal direct apply, human handover on login/mobile OTP gates | `autoapply/pilot_adapters/instahyre.mjs` |

### Automated Direct Company ATS Lanes (`--enable-ats`, defaults to `draft`)
| Site Key | Domains | Capabilities | Adapter |
| :--- | :--- | :--- | :--- |
| `greenhouse` | `boards.greenhouse.io`, `job-boards.greenhouse.io`, `*.greenhouse.io` | Tier-1 ATS, Simplify Copilot cooperation, per-JD resume upload, Type 1/2/3 crystallization | `autoapply/pilot_adapters/greenhouse.mjs` |
| `lever` | `jobs.lever.co`, `*.lever.co` | Tier-1 ATS, upload-first resume parse wait, location typeahead, Simplify cooperation | `autoapply/pilot_adapters/lever.mjs` |
| `ashby` | `jobs.ashbyhq.com`, `*.ashbyhq.com` | Tier-1 ATS, hidden radios & comboboxes, Simplify cooperation | `autoapply/pilot_adapters/ashby.mjs` |
| `workday` | `*.myworkdayjobs.com`, `*.myworkdaysite.com`, `*.workday.com` | Multi-step ATS, opt-in `--allow-account-creation` + OS Credential Vault, human handover on auth/OTP walls | `autoapply/pilot_adapters/workday.mjs` |

### Job Discovery Aggregators (Discovery → ATS Routing)
| Site Key | Domains | Capabilities | Adapter |
| :--- | :--- | :--- | :--- |
| `hiringcafe` | `hiring.cafe`, `hiringcafe.com` | Structured `searchState` discovery; routes Tier-1 ATS + Workday to automated lanes and Tier-2 ATS to Assisted Queue | `autoapply/pilot_adapters/hiringcafe.mjs` |
| `openingsfirst` | `openingsfirst.com`, `www.openingsfirst.com` | Public/signed-in CDP discovery and `--targets-file` `.json`/`.jsonl` MCP export ingestion → ATS routing | `autoapply/pilot_adapters/openingsfirst.mjs` |

### Classified Tier-2 Assisted-Queue ATS Platforms (No Autonomous Submit)
Discovered links on **iCIMS** (`*.icims.com`), **Oracle Taleo** (`*.taleo.net`), **SAP SuccessFactors** (`*.successfactors.com`, `*.successfactors.eu`), **SmartRecruiters** (`*.smartrecruiters.com`), **BambooHR** (`*.bamboohr.com`), and **Workable** (`*.workable.com`) are automatically classified and queued in the Dashboard Assisted Queue for human-assisted review rather than autonomously submitted.

## AutoApply 2027 portal adapters & live handover

- **Portal Adapters (`autoapply/pilot_adapters/`)**:
  - **Hirist (`hirist.mjs`)**: Direct Apply submission, fast-fail on `/screening` recruiter questionnaires, and applied-job history reconciliation.
  - **Naukri (`naukri.mjs`)**: Resilient `#apply-button` click handling, `.textArea` `contenteditable` + `<label>` checkbox/radio resolution, `<span id="already-applied">` / `.already-applied` badge confirmation, OpenRouter schema-only fact mapping (`generic_autofill.mjs`), and live chatbot `handover_required` → `op: "answer"` pause/resume with Antigravity / Codex.
  - **Cutshort (`cutshort.mjs`)**: `/profile/all-jobs` multi-screen verification modal (custom React checkbox detection, inline resume upload waiting, verified `achievements` fill), Direct Apply Dialog (`Send`), and confirmation reconciliation.
  - **Instahyre (`instahyre.mjs`)**: Deferred whenever mobile OTP login verification is required (no OTP/CAPTCHA bypass).
- **Interactive Human Gates & Local Dashboard**:
  - **Pause & Resume on Human Gates (`autoapply/pilot_adapters/_shared.mjs`)**: Detects login/relogin walls, mobile OTP screens, and CAPTCHA/Cloudflare Turnstile challenges across all 4 adapters, pauses via `requestHandover` (`kind: "captcha" | "otp" | "login"`), waits for manual user completion + Resume (never bypassing or skipping), re-verifies the live page, and continues submitting the same job.
  - **Standalone Loopback Dashboard (`scripts/dashboard_server.mjs`, `autoapply/dashboard_server.mjs`, `autoapply/dashboard_ui.html`)**: Self-contained `127.0.0.1` web UI with Overview & portal benchmarks, **Live Assistance Inbox** (`--dashboard-url` bridge from `scripts/playwright_pilot.mjs`), editable **Candidate Preferences** (Current/Fixed/Variable/Expected CTC, notice period, serving notice, locations, work mode, skill years), and a searchable **Saved Q&A Bank** (`saved_form_answers`) that auto-saves and reuses answered portal questions.
- **Guardrails, CLI & Benchmark**: Single-executor file-locked ledger + reconciled retry guard + SHA-256 shared-profile resume upload caching (`autoapply/pilot_guard.mjs`, skipping redundant re-uploads when `uploaded_resume_sha256` & account match unless `forceResumeUpload: true`), candidate-agnostic pilot runner (`scripts/playwright_pilot.mjs`), atomic ledger CLI (`scripts/pilot_ledger.mjs` for `status`, `advance-batch`, and `reconcile`), parameterized portal discovery (`buildDiscoveryFeedUrl`), and deterministic per-portal timing aggregator (`scripts/benchmark_summary.mjs --dir <pilot-dir>`).
- **Speed, Anti-Block Rate Limiting & Self-Healing**:
  - **Per-Portal Adaptive Rate Governor (`autoapply/rate_governor.mjs`)**: Token-bucket + jittered pacing (`balanced` / `conservative`), passive `page.on('response')` telemetry, strict `Retry-After` obedience, AIMD backoff on `429`/`503`/latency spikes, and portal-isolated circuit breakers.
  - **Self-Healing & Fast Execution (`autoapply/pilot_adapters/_shared.mjs`, `autoapply/autonomous_pilot.mjs`, `scripts/playwright_pilot.mjs`)**: `15 min` session identity cache, ranked self-healing locator ladders (`resolveControlWithLadder`) with `selector_drift` telemetry, read-only `autoReconcileUnconfirmedAttempt`, zero-reload feed discovery + job skip filters (`matchesJobFilters`), cross-portal parallel lanes (`1` reused tab/portal), multi-job authorized batches (`1..25`), tiered `--capture-mode balanced|minimal|full`, and safe third-party tracker trimming (`--trim-trackers`).
  - **Self-Evolving OpenRouter Semantic & Catalog Cache (`autoapply/openrouter_cache.mjs`, `autoapply/generic_autofill.mjs`)**: Zero-PII pointer cache (`question → fact_id`) with exact/containment/fuzzy Jaccard (`>= 0.75`) + polarity conflict guards + alias promotion, `fact_keys_hash` + `24h` negative-cache invalidation, `30 min` `/models` catalog cache (`WeakMap` per fetcher), `500`-entry LRU cap preserving pinned entries, and Dashboard **Learned OpenRouter Fact Mappings** UI with live value previews.
- **Verification**: `npm test` (`178/178` passed) and `python3 -m unittest discover -s tests -v` (`24/24` passed); additionally stress-validated across `150/150` synthetic loopback Playwright submissions (`50` Hirist + `50` Cutshort + `50` Naukri) with `200/200` (`100%`) chatbot answer accuracy.

## What changed

- Recovered source with a pinned standard Playwright dependency and included
  selected MIT upstream files under `vendor/career_ops/`.
- Groups split radios only using explicit ARIA groups, preserves original DOM
  handles, and distinguishes the same-label region/city controls through narrow
  structural evidence. Unrelated duplicate labels still block.
- Controlled radio filling verifies exactly one selected option, even when native
  names differ. Linked autocomplete requires exact selection and semantic readback;
  plain typed text is insufficient.
- Generic discovery/proposal/fill now uses that structure and fresh fingerprints.
- Model mapping sends only fact IDs/types/static descriptions, not candidate
  values. Known/protected fields avoid inference. No live inference was run here.
- Observation permits the exact profile-configuration POST once per context.
  Other writes and the unqualified cached variants remain blocked.
- Added a guarded, read-only headed replay probe for existing Naukri-only state.
- Bounded delayed autocomplete readiness, rejected disabled/readonly controls, and
  rechecked selected-node identity and radio question labels before proceeding.
- Added independently fetched, immutable SQLite receipts for loopback fixtures,
  bound to the persisted attempt and exact application package.
- Blocked observed application-workflow routes and activation/redirect queries.
  An observed Applied state requires reconciliation and does not prove a receipt.

## Setup and checks

Requires Node 26+, Python 3.11+ for the stdlib checks, and an approved browser host.
On this Mac the browser configuration uses installed native Chrome and keeps
Chromium sandboxing enabled. No remote-debugging port or personal profile copy
is needed.

```sh
npm ci --ignore-scripts --no-audit --no-fund --cache ./private/npm-cache
just check
just browser-check
```

The browser checks contact only local synthetic fixtures. They may need narrowly
scoped outside-command-sandbox execution on this host; do not disable the browser
sandbox. The Python requirements file is historical; these stdlib tests do not
require installing Python Playwright.

## Read-only Naukri state replay

The current exported-state probe succeeded in a fresh **headed Mac** context,
including profile/editor observation. It did not fill, save, upload or apply.
This is not headless/Linux qualification or a production submission result.

```sh
node scripts/naukri_readonly_probe.mjs \
  --state /absolute/private/path/to/naukri-state.json \
  --inspect-basic-details
```

The state file must be private and Naukri-scoped. It is consumed locally in memory
by Playwright, not copied into this source directory or re-exported. The probe
does not perform login, create an account or start model inference. Reports and
screenshots go to ignored `private/career-ops-lab/` and may contain private page
information; do not distribute them or print their full contents.

No authentication state is included in the source bundle. Copying/extracting code
does not establish a logged-in browser. Never place the original full Chrome
profile inside an export. Prior headless Mac access returned 403; no headless
retry or Linux state transfer was performed in this continuation.

## Qualification boundary

Actual radio grouping, distinct region/city identity and a delayed linked-listbox
association were observed live. Actual Naukri radio changes, city selection,
profile saving, employer uploads/submissions and real receipt reconciliation
remain unqualified. Public job-page source confirms native Apply can immediately
POST an application workflow and trigger Follow company; it is not a preview.
Only controlled loopback receipts are qualified. Both generic filling and structured filling
still reject real origins before interaction. Loopback fixtures use synthetic test identities only and never touch genuine employer portals without explicit authorization.

The portable source export includes the active modules, selected scripts, tests,
upstream notices and current docs. Legacy experiments that depend on original
private fixture assets are preserved only in the local selected-source snapshot;
they are not required or advertised as portable runnable examples.


## ATS, Workday, Simplify Copilot & OpeningsFirst

AutoApply supports discovering direct company ATS roles from **HiringCafe** (`hiringcafe`) and **OpeningsFirst** (`openingsfirst`) and executing them through **Greenhouse**, **Lever**, **Ashby**, and **Workday** lanes:

- **Enable ATS Lanes (`--enable-ats`):** Opts in to automated ATS execution (`greenhouse`, `lever`, `ashby`, `workday`).
- **Draft vs. Submit (`--ats-mode=draft|submit`):** Defaults to `draft` (fills all fields and pauses for human review before final Submit). Use `--ats-mode=submit` only for explicitly authorized autonomous submissions.
- **Simplify Copilot (`--simplify=auto|prefer|off`):** Defaults to `auto`. When attached to an existing Chrome CDP window (`attachMode: 'auto'`), AutoApply detects Simplify Copilot, triggers its autofill, preserves valid non-sensitive values, fills remaining gaps deterministically, and uploads your isolated per-JD resume PDF.
- **OpeningsFirst & MCP Interop (`--targets-file <path>`):** Supports public `openingsfirst.com` listings, your already-signed-in Chrome CDP session (pausing cleanly on member gates), or a local `.json`/`.jsonl` export from the OpeningsFirst MCP server via `--targets-file`.

## Allow-Once Persistent CDP Relay (Chrome 136+)

When attaching to an existing Chrome window with `chrome://inspect/#remote-debugging`, AutoApply automatically starts a loopback-only persistent CDP relay (`127.0.0.1:9228`) by default (`--persistent-cdp`). You click **Allow** in Chrome **once**, and subsequent `apply.mjs` runs reuse that approved upstream session without triggering another Allow dialog.

- `--persistent-cdp` (default: enabled): Reuse one Allow-Once Chrome CDP relay across runs.
- `--no-persistent-cdp`: Disable the persistent relay and connect directly per run.
- `--stop-cdp-relay`: Stop the background persistent Chrome CDP relay and exit.

## Workday Opt-In Account Creation & OS Credential Vault

- **Opt-in only (`--allow-account-creation`, default `false`)**: By default, Workday `sign_in` and `create_account` walls pause for human handover. Pass `--allow-account-creation` to let AutoApply generate a strong per-tenant password, save it to your OS Credential Vault once account creation succeeds (or enters `email_otp`), and auto-sign in on future runs.
- **Cross-platform OS storage**: Credentials are stored in **macOS Keychain**, **Windows DPAPI**, or **Linux Secret Service** (with an **AES-256-GCM** encrypted file fallback), never in Git, logs, or evidence JSON.
- **Chrome Password Manager**: Standard Playwright form submission in real Chrome lets Chrome's native Google Password Manager *"Save password?"* bubble trigger naturally.
- **Export for Chrome (`--export-passwords-csv <path>`)**: Export stored credentials to a `0600` CSV for one-click import at `chrome://password-manager/settings`, then delete the CSV immediately.

## Progressive Crystallization (Type 1 / Type 2 / Type 3)

AutoApply uses a three-tier Progressive Crystallization runtime (`autoapply/crystallizer.mjs`, `autoapply/dom_primitives.mjs`, `autoapply/self_heal.mjs`):

- **Type 1 (Deterministic, `$0` LLM):** Zero-token canonical core facts, universal Accessibility Tree control primitives (`fillTextOrNumber`, `fillChoice`, `fillTypeahead`, `uploadFileVerified`, `checkGate`), and evidence-promoted `crystallized_rules`.
- **Type 2 (Hybrid):** Deterministic flow plus at most one batched PII-scrubbed OpenRouter call per form for novel non-sensitive questions/options or drifted widget recovery (`autoapply/self_heal.mjs`), cached in `openrouter_mappings`.
- **Type 3 (Exploratory):** Human handover in the Dashboard Assistance Inbox and sanitized `127.0.0.1` loopback fixture capture (`scripts/capture_fixture.mjs`) when controls drift repeatedly.
- **Automatic Demotion & Shadow Mode:** Readback failures, validation errors, `grounded_fact_hash` changes, or user edits in draft mode immediately demote the affected rule (`demoteCrystallizedRule`). Set `AUTOAPPLY_CRYSTALLIZATION_SHADOW=1` to evaluate candidate Type 1 rules silently alongside Type 2 before promoting.
