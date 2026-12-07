# AutoApply Skill (`skill/autoapply-harness2`)

A standalone, portable **Agent Skill + Playwright harness** that accelerates job applications while staying **100% decoupled from SignalRank** (or any upstream job ranker) via a plain `jobs.jsonl` queue.

Instead of choosing between slow, expensive LLM-driven browsing on every job and brittle hand-maintained scripts, this harness uses **Progressive Crystallization** backed by offline **[Harness²](https://github.com/google-research/harness2) (`Propose → Probe → Compose`)** evolution so novel portal flows harden into fast, deterministic, zero-token Playwright rules over time.

---

## Progressive Crystallization

**Progressive Crystallization** is the practice of letting an agent handle novelty *once* at a higher, more flexible tier—and then automatically compiling the verified outcome down into deterministic memory, selectors, and code so every future run executes at **Tier 0** (zero LLM tokens, ~2–5s/job, zero flakiness).

```mermaid
flowchart TD
    Q["jobs.jsonl Queue<br/>(SignalRank / HiringCafe / Manual)"] --> T0

    subgraph Exec ["3-Tier Execution Ladder (Fastest & Safest First)"]
        T0["Tier 0: Deterministic Playwright<br/>0 LLM tokens · selector_overrides.json · saved_form_answers · SHA-256 resume skip"]
        T1["Tier 1: Cached Schema-Only Mapping<br/>Zero PII sent · cached by factKeysHash"]
        T2["Tier 2: Agentic Handover & Capture<br/>Compact ARIA snapshot · human confirmation on unknown facts / gates"]
        T0 -- "Unfamiliar question label" --> T1
        T1 -- "Unmapped / novel widget / drift" --> T2
    end

    subgraph Online ["Fast Online Crystallization (Instant, Local)"]
        QA["apply.mjs learn answer<br/>Persists verified Q&A to pilot-ledger.json"]
    end

    subgraph Offline ["Offline Harness² Crystallization (Loopback Only — Zero Live Traffic)"]
        FX["Capture PII-Scrubbed Loopback Fixture<br/>page.html + aria_snapshot.yaml + controls.json"]
        H2["Harness² Task-Level Loop<br/>Propose (k candidates) → Probe (127.0.0.1 Chromium) → Compose"]
        EXP["Harness² Meta-Level Memory<br/>Distill cue + lesson into EXPERIENCE.md"]
        PR["Gated Draft PR (apply.mjs pr)<br/>npm test + loopback probe + PII scan → gh pr create --draft"]
        FX --> H2 --> EXP --> PR
    end

    T2 -- "User confirms answer" --> QA
    QA -. "Next run resolves at Tier 0" .-> T0
    T2 -- "Selector drift or failure" --> FX
    PR -. "Promotes Tier-0 selector / playbook" .-> T0
```

### The 3 Execution Tiers

| Tier | Mechanism | Cost / Speed | When It Fires |
| :--- | :--- | :--- | :--- |
| **Tier 0 (Crystallized)** | Deterministic Playwright adapters (`autoapply/pilot_adapters/*`), Harness²-promoted [`selector_overrides.json`](.agents/skills/autoapply/playbooks/selector_overrides.json), `saved_form_answers`, `candidate_facts`, shared-profile resume SHA-256 caching, tracker trimming | **0 LLM tokens**, ~2–5s/job | All known portals, known questions, healthy primary selectors |
| **Tier 1 (Cached Semantic)** | Schema-only mapping in [`autoapply/openrouter_cache.mjs`](autoapply/openrouter_cache.mjs) — sends field labels/types/options only (never candidate values), cached by `factKeysHash` | 1 tiny call once, then cached | Unfamiliar question wording that maps cleanly to an existing candidate fact |
| **Tier 2 (Agentic Fallback)** | Compact Playwright ARIA snapshots (`page.ariaSnapshot()`), explicit user handover for unknown facts or human gates (CAPTCHA/Turnstile/OTP/login), and automatic sanitized failure capture | Interactive / paused safely | Brand-new ATS widgets, unanswerable questions, or broken/drifted selectors |

### Two-Speed Crystallization Loops

Because running multi-candidate agent exploration against real employer portals would risk duplicate applications or account bans, crystallization happens in **two strictly separated speeds**:

1. **Fast Online Crystallization (Instant, Local-Only)**
   - **Q&A Memory:** When an unfamiliar screening or chatbot question pauses a run and you confirm the truthful answer, `apply.mjs learn answer` writes it atomically into `pilot-ledger.json` (`saved_form_answers`). Every future exact or synonym-equivalent question resolves deterministically at **Tier 0**.
   - **Drift Telemetry & Sanitized Capture:** Whenever a selector ladder falls back (`tierIndex > 0`), `pilot_guard.mjs` records `selector_drift`. On drift or failure, [`snapshot_dom.mjs`](.agents/skills/autoapply/scripts/snapshot_dom.mjs) + [`sanitizer.mjs`](.agents/skills/autoapply/scripts/sanitizer.mjs) strip scripts, inline handlers, hidden CSRF tokens, emails, phones, and secrets, writing a clean loopback fixture (`page.html`, `aria_snapshot.yaml`, `controls.json`, `fixture.json`).

2. **Offline Harness² Crystallization (`Propose → Probe → Compose` → Draft PR)**
   - **Task-Level Recursion ([`evolve/harness2_runner.mjs`](evolve/harness2_runner.mjs)):** Runs strictly offline against synthetic `127.0.0.1` loopback fixtures (all external hosts hard-aborted):
     - **Propose:** Generates `k` candidate harness edits (built-in zero-API-key deterministic proposer, or pluggable external proposer via `--proposer-cmd` / [`evolve/harness2_bridge.py`](evolve/harness2_bridge.py) for [`google-research/harness2`](https://github.com/google-research/harness2)).
     - **Probe:** Evaluates every candidate independently in headless Chromium against all captured and regression fixtures.
     - **Compose:** Picks the winning patch under strict lexicographic safety-first scoring:
       1. `false_submits === 0` and `pii_clean === true` (hard gate)
       2. Zero regressions on previously passing fixtures
       3. Maximize fixtures passed
       4. Maximize Tier-0 primary selector hits (eliminate drift)
       5. Minimize LLM calls & probe latency
   - **Harnessing-Level Recursion ([`EXPERIENCE.md`](.agents/skills/autoapply/EXPERIENCE.md)):** Extracts transferable `(portal, cue, lesson, contrastive_evidence)` records into `EXPERIENCE.md` so future evolution cycles converge faster across portals.
   - **Bonus Gated Draft PR ([`evolve/create_pr.mjs`](evolve/create_pr.mjs)):** Runs `npm test` + loopback probe + strict PII/secret scan (hard-blocking `private/`, `.env*`, real emails/phones, and API keys), then opens a Draft PR (`gh pr create --draft`) with a contrastive before/after benchmark table for one-click review and merge.

---

## Repository Layout

```text
.agents/skills/autoapply/
├── SKILL.md                        # Portable Agent Skill runbook (Antigravity / Claude Code / Codex / OpenCode)
├── EXPERIENCE.md                   # Harness² continual-learning experience library
├── bin/apply.mjs                   # Single CLI: init | doctor | queue | discover | run | learn | snapshot | reconcile | evolve | pr
├── playbooks/                      # On-demand portal SOPs (naukri, hirist, cutshort, ats) + selector_overrides.json
└── scripts/                        # queue.mjs (jobs.jsonl), sanitizer.mjs, snapshot_dom.mjs, selector_runtime.mjs
evolve/
├── harness2_runner.mjs             # Offline Propose → Probe → Compose + EXPERIENCE.md updater
├── loopback_probe.mjs              # Isolated 127.0.0.1 Playwright evaluator
├── proposer.mjs                    # Zero-API-key deterministic proposer + external --proposer-cmd hook
├── harness2_bridge.py              # Bridge for official google-research/harness2 (Python)
├── create_pr.mjs                   # Regression + PII-gated Draft PR generator
└── fixtures/                       # Synthetic loopback fixtures only (zero PII / zero live URLs)
autoapply/                          # Battle-tested ledger guards, form Q&A matcher, CDP bridge, portal & ATS adapters
scripts/                            # Pilot daemon, ledger CLI, benchmark summary, read-only probes
tests/                              # 256 Node tests + 24 Python stdlib tests (all loopback/synthetic)
```

---

## Quick Start

Requires **Node.js >= 26**, **Python 3.11+**, and installed **Google Chrome** (macOS) or Chromium (Linux).

```bash
# 1. Install pinned Playwright and verify all tests pass
npm ci
npm test
python3 -m unittest discover -s tests -v

# 2. Initialize a gitignored private workspace (chmod 700, auto-computes resume SHA-256)
node .agents/skills/autoapply/bin/apply.mjs init \
  --pilot-dir private/my-pilot \
  --resume /abs/path/to/reviewed-resume.pdf

# 3. Check environment, Chrome CDP (127.0.0.1:9222), ledger lock, drift & pending fixtures
node .agents/skills/autoapply/bin/apply.mjs doctor --pilot-dir private/my-pilot

# 4. Feed jobs from SignalRank (or any ranker) via decoupled jobs.jsonl
node .agents/skills/autoapply/bin/apply.mjs queue import \
  --pilot-dir private/my-pilot \
  --file /path/to/signalrank-jobs.jsonl

# 5. Dry-run preflight first (default — never submits)
node .agents/skills/autoapply/bin/apply.mjs run \
  --pilot-dir private/my-pilot \
  --attach-existing \
  --limit 3

# 6. Online learning: persist a verified Q&A answer for Tier-0 deterministic reuse
node .agents/skills/autoapply/bin/apply.mjs learn answer \
  --pilot-dir private/my-pilot \
  --site naukri \
  --question "Are you willing to relocate to Bengaluru?" \
  --answer "Yes" \
  --control radio

# 7. Offline Harness² evolution on synthetic loopback fixtures + Draft PR preview
node .agents/skills/autoapply/bin/apply.mjs evolve --k 3
node .agents/skills/autoapply/bin/apply.mjs pr --base skill/autoapply-harness2 --slug selector-evolution --dry-run
```

> [!IMPORTANT]
> **Hard Safety Invariants ([AGENTS.md](AGENTS.md))**
> - `apply.mjs run` defaults to `--dry-run`. Live submissions require explicit `--execute --batch <id>` matching an authorized batch in `pilot-ledger.json`.
> - Human gates (login, passwords, mobile OTP, CAPTCHA, Cloudflare Turnstile) are **never bypassed**—runs pause for manual completion.
> - Unknown facts fail closed; `unconfirmed` attempts block retries until reconciled (`apply.mjs reconcile record`).
> - One locked ledger and one executor per attempt. `private/`, resumes, cookies, and auth states stay out of Git and logs.
> - Harness² evolution runs **only** on sanitized loopback fixtures with synthetic identities.

See [SETUP_GUIDE.md](SETUP_GUIDE.md) for full Chrome CDP attach instructions, portal login checklists, and ledger configuration, and [evolve/README.md](evolve/README.md) for plugging in official [`google-research/harness2`](https://github.com/google-research/harness2).

---

## Validation Status

- **Node test suite (`npm test`):** `256/256` passing (includes [autoapply_skill_harness2.test.mjs](tests/autoapply_skill_harness2.test.mjs) verifying CLI `init`/`queue`/`learn`/`doctor`, PII sanitizer & `private/` gate, headless Chromium loopback ARIA capture, end-to-end Harness² Propose–Probe–Compose evolution + `EXPERIENCE.md` update, Draft PR dry-run gates, and Python `harness2_bridge.py`).
- **Python test suite (`python3 -m unittest discover -s tests -v`):** `24/24` passing.
- **Boundary:** All automated submission and evolution tests run exclusively against synthetic `127.0.0.1` loopback fixtures; live employer applications remain explicitly user-authorized only.

---

## Preserved Continuation & Historical Notes

Below is the preserved Mac continuation checkpoint from `2026-12-02` (`SOURCE_SNAPSHOT.json`, Career-Ops revision `3a8f03f34e6a5140743451e83db59264fc2b05c4`).

Read [CONTINUATION_PLAN.md](CONTINUATION_PLAN.md), [docs/CONTINUATION_CHECKPOINT_2026-12-02.md](docs/CONTINUATION_CHECKPOINT_2026-12-02.md), and [docs/REMAINING_ISSUES_FIXES_2026-12-02.md](docs/REMAINING_ISSUES_FIXES_2026-12-02.md) for earlier environment context. The separate `job_applications` and SignalRank projects remain unmerged.

### Historical Highlights
- Recovered source with a pinned standard Playwright dependency and included selected MIT upstream files under `vendor/career_ops/`.
- Groups split radios only using explicit ARIA groups, preserves original DOM handles, and distinguishes same-label region/city controls through narrow structural evidence.
- Linked autocomplete requires exact selection and semantic readback; plain typed text is insufficient.
- Model mapping sends only fact IDs/types/static descriptions, never candidate values.
- Added independently fetched, immutable SQLite receipts for loopback fixtures, bound to the persisted attempt and exact application package.
- Blocked observed application-workflow routes and activation/redirect queries; an observed Applied state requires reconciliation and does not prove a receipt.

### Read-only Naukri state replay
```sh
node scripts/naukri_readonly_probe.mjs \
  --state /absolute/private/path/to/naukri-state.json \
  --inspect-basic-details
```
No authentication state is included in this repository. Never commit Chrome profiles or `private/` files.
