---
name: autoapply
description: >-
  Standalone, deterministic Playwright job-application accelerator with queue
  decoupling (jobs.jsonl), online Q&A memory, sanitized loopback fixture
  capture, offline Harness² (Propose-Probe-Compose) self-evolution, and
  automated Draft PR generation. Use when initializing an application workspace,
  discovering or queuing roles, running guarded preflight/live applications,
  reconciling uncertain attempts, learning new form answers, or evolving portal
  selectors and playbooks offline.
---

# AutoApply Skill — Deterministic, Self-Evolving Application Harness

This skill accelerates job applications using deterministic Playwright scripts
backed by strict single-ledger safety guards, while keeping job ranking (e.g.
SignalRank, HiringCafe, manual lists) completely decoupled via a plain
`jobs.jsonl` queue.

It improves in two speeds:
1. **Fast Online Learning (instant, local):** Saves verified Q&A answers to
   `pilot-ledger.json` and captures PII-scrubbed loopback fixtures whenever a
   portal drifts or fails.
2. **Offline Harness² Evolution (`apply evolve` → `apply pr`):** Runs
   `Propose → Probe → Compose` strictly against **local synthetic loopback
   fixtures**, updates `EXPERIENCE.md` and selector overrides, verifies all
   tests + PII gates, and optionally opens a **Draft PR** for review.

---

## Hard Safety Invariants (Never Violate)

1. **No live writes without explicit authorization:** `apply run` defaults to
   `--dry-run` (`execute: false`). Live submission requires `--execute` and an
   authorized `--batch <id>` present in `pilot-ledger.json`.
2. **Never bypass human gates:** Login walls, passwords, mobile OTPs, CAPTCHAs,
   and Cloudflare Turnstile challenges always pause for manual completion in
   Chrome.
3. **Unknown facts block:** Never fabricate salary, notice period, experience,
   or screening answers. Ask the user once, record via `apply learn answer`, and
   re-run deterministically.
4. **One ledger, one executor:** Never hand-edit `pilot-ledger.json` while a
   run is active; use `apply reconcile` / `apply learn` which acquire the ledger
   lock.
5. **Reconcile before retry:** Any `unconfirmed` attempt blocks that posting
   until inspected and reconciled (`not_applied_observed` or
   `submitted_observed`).
6. **Zero PII in Git, fixtures, or PRs:** Candidate profiles, resumes, cookies,
   and raw captures stay in gitignored `private/`. All captured fixtures and PR
   diffs pass `sanitizer.mjs` before commit.
7. **Offline evolution only:** Never run Harness² probing against live employer
   or portal URLs. Probing runs exclusively on `127.0.0.1` loopback fixtures
   with synthetic identities.

---

## Progressive Disclosure — Load Only What You Need

Read these companion files on demand instead of loading everything upfront:

- **Continual Learning Memory:** [EXPERIENCE.md](./EXPERIENCE.md) — read before
  debugging a portal failure or running `apply evolve`.
- **Portal Playbooks:**
  - [playbooks/naukri.md](./playbooks/naukri.md) — Naukri chatbot, ARIA radio
    groups, delayed listbox, profile-name guard.
  - [playbooks/hirist.md](./playbooks/hirist.md) — Hirist apply flow and
    `/screening` fail-closed rule.
  - [playbooks/cutshort.md](./playbooks/cutshort.md) — Cutshort Talent Card
    onboarding, Turnstile gate, dashboard upload skip.
  - [playbooks/ats.md](./playbooks/ats.md) — Greenhouse, Lever, Ashby, Workday,
    and HiringCafe (`--enable-ats`).
- **Selector Overrides:** [playbooks/selector_overrides.json](./playbooks/selector_overrides.json)
  — deterministic selector tiers promoted by Harness² evolution.

---

## Quick-Start Workflow (Single CLI)

All commands run through `.agents/skills/autoapply/bin/apply.mjs` (or
`node .agents/skills/autoapply/bin/apply.mjs`):

```bash
# 1. Initialize a private workspace (gitignored, chmod 700)
node .agents/skills/autoapply/bin/apply.mjs init \
  --pilot-dir private/my-pilot \
  --resume /abs/path/to/reviewed-resume.pdf

# 2. Check environment, Chrome CDP (127.0.0.1:9222), Simplify Copilot readiness, ledger & queue
node .agents/skills/autoapply/bin/apply.mjs doctor --pilot-dir private/my-pilot

# 3. Feed ANY job URL (Indian portals, HiringCafe, OpeningsFirst, Tier-1 ATS, Tier-2 ATS, or company career portals)
node .agents/skills/autoapply/bin/apply.mjs queue add \
  --pilot-dir private/my-pilot \
  --url "https://www.hirist.com/j/example-role-123456" \
  --title "Staff QA Engineer" \
  --score 92

# 4. Effortless one-command preflight (auto-attaches Chrome CDP, Simplify-first ON, Naukri -> External Portal chaining ON)
node .agents/skills/autoapply/bin/apply.mjs go \
  --pilot-dir private/my-pilot \
  --limit 5

# 4b. Or target a single URL directly (auto-detects site & job type; --no-simplify to opt out of Simplify-first)
node .agents/skills/autoapply/bin/apply.mjs go \
  --pilot-dir private/my-pilot \
  --url "https://www.naukri.com/job-listings-example-123456789012"

# 5. Live run (ONLY with explicit user authorization and active batch; Tier-2 ATS & company portals ALWAYS stay draft-only)
node .agents/skills/autoapply/bin/apply.mjs go \
  --pilot-dir private/my-pilot \
  --execute \
  --batch pilot-batch-001 \
  --limit 3
```

## Simplify-First Hybrid Execution & Naukri External-Portal Chaining

- **Simplify Copilot First (default ON):** On ATS (`greenhouse`, `lever`, `ashby`, `workday`), Tier-2 assisted ATS (`icims`, `taleo`, `successfactors`, `smartrecruiters`, `bamboohr`, `workable`), and generic company portals, AutoApply checks for the Simplify Copilot Chrome extension, triggers Simplify autofill first, snapshots filled fields (PII-free), and runs AutoApply's deterministic/cached engine strictly on residual unfilled fields. Pass `--no-simplify` to bypass Simplify and run 100% AutoApply.
- **Seamless Naukri → External Company Portal Chaining:** When a Naukri (or Hirist/Cutshort/Instahyre) job redirects to an external company portal ("Apply on company site"), AutoApply automatically follows and classifies the destination (Tier-1 ATS vs Tier-2 assisted ATS vs generic company portal), runs Simplify-first + AutoApply residual fill, and records full `source_key` lineage in both `pilot-ledger.json` (`redirect_lineage`, `assisted_ats_queue`, `simplify_metrics`) and `jobs.jsonl` without dropping the job or double-applying. Pass `--native-only` to skip external redirects.
- **Strict Tier-2 & Workday Safety:** Tier-2 ATS platforms and generic company portals are **strictly draft/assisted-only** (never autonomously submitted). Workday account creation remains strictly opt-in (`--allow-account-creation`).

---

## 3-Tier Execution & Crystallization Protocol

When running applications, escalate strictly in order:

1. **Tier 0 — Deterministic Playwright (0 LLM tokens, ~2–5s/job)**
   - Uses portal adapters (`autoapply/pilot_adapters/*`), promoted overrides in
     `playbooks/selector_overrides.json`, `saved_form_answers`, deterministic
     candidate facts, shared-profile resume SHA-256 caching, and tracker
     trimming.
2. **Tier 1 — Cached Schema-Only Mapping (zero PII sent)**
   - For unfamiliar question labels, maps schema metadata only (never candidate
     values) and caches by `factKeysHash`.
3. **Tier 2 — Agentic Handover → Crystallize**
   - When a run pauses for unknown questions, inspect pending questions and crystallize answers in one step (single or batch) so future runs stay Tier 0:
     ```bash
     # Inspect unresolved unknown questions (outputs ready-to-fill JSON template)
     node .agents/skills/autoapply/bin/apply.mjs learn pending --pilot-dir private/my-pilot

     # Learn one answer
     node .agents/skills/autoapply/bin/apply.mjs learn answer \
       --pilot-dir private/my-pilot \
       --site naukri \
       --question "Are you currently serving notice period?" \
       --answer "No" \
       --control radio

     # Or batch-learn multiple answers atomically in one step
     node .agents/skills/autoapply/bin/apply.mjs learn batch \
       --pilot-dir private/my-pilot \
       --file answers.json
     ```
   - When a portal fails or hits selector drift (`tierIndex > 0`), capture a
     **PII-scrubbed loopback fixture**:
     ```bash
     node .agents/skills/autoapply/bin/apply.mjs snapshot \
       --url "http://127.0.0.1:<port>/..." \
       --site hirist \
       --control apply_button \
       --out evolve/fixtures/hirist-new-case
     ```

---

## Offline Harness² Evolution & Bonus Draft PR Loop

Run evolution strictly offline on sanitized loopback fixtures:

```bash
# Inspect selector drift logged in the pilot ledger
node .agents/skills/autoapply/bin/apply.mjs learn drift --pilot-dir private/my-pilot

# Run Harness² Propose -> Probe -> Compose across loopback fixtures
node .agents/skills/autoapply/bin/apply.mjs evolve \
  --fixtures evolve/fixtures \
  --k 3 \
  --apply

# Preview (dry-run) or open a gated Draft PR with regression tests + PII scan
node .agents/skills/autoapply/bin/apply.mjs pr \
  --slug hirist-selector-evolution \
  --dry-run
```

Add `--create` (omitting `--dry-run`) only when the user explicitly asks to
create the git branch and open the Draft PR via `gh pr create --draft`.

---

## Decoupled Queue Contract (`jobs.jsonl`)

Any upstream ranker (SignalRank, HiringCafe export, spreadsheet converter, or
human) writes one JSON object per line to `<pilot-dir>/jobs.jsonl`:

```json
{"url":"https://www.hirist.com/j/example-role-123456","site":"hirist","title":"Staff QA Engineer","score":92,"source":"signalrank","status":"queued","added_at":"2026-12-08T00:00:00Z"}
```

- `site` is auto-inferred from `url` when omitted.
- `apply run` processes `status: "queued"` items in descending `score` order,
  skips keys already blocked in `pilot-ledger.json`, and updates item status to
  `preflight_ready`, `submitted`, `blocked`, or `failed` with timestamped notes.
