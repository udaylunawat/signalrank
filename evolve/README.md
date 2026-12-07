# Offline Harness² Evolution Engine (`evolve/`)

This directory implements **Two-Level Recursive Harness Evolution** inspired by
[`google-research/harness2`](https://github.com/google-research/harness2)
strictly against **offline synthetic loopback fixtures** (`127.0.0.1`, zero
real employer traffic):

1. **Task-Level Recursion (`Propose → Probe → Compose`):**
   - **Baseline Probe:** Evaluates `.agents/skills/autoapply/playbooks/selector_overrides.json`
     against every synthetic fixture in `evolve/fixtures/` using headless
     Playwright with all external hosts aborted.
   - **Propose:** Generates `k` candidate harness edits (built-in deterministic
     zero-API-key proposer, or pluggable external proposer via `--proposer-cmd`
     / `HARNESS2_PROPOSER_CMD`).
   - **Probe:** Tests every candidate independently on the exact same loopback
     fixtures, collecting `passed_count`, `tier0_count`, `drift_count`,
     `false_submits`, `total_latency_ms`, and `pii_clean`.
   - **Compose:** Selects the strictly best candidate under safety-first
     lexicographic scoring (`false_submits === 0`, `pii_clean === true`, zero
     regressions, max pass rate, max Tier-0 hits, min latency).
2. **Harnessing-Level Recursion (`EXPERIENCE.md`):**
   - Distills verified improvements into `.agents/skills/autoapply/EXPERIENCE.md`
     so future proposals reuse transferable lessons across portals.

## Quick Commands

```bash
# Dry-run Harness² evolution (writes report to evolve/runs/<run-id>/report.json)
node .agents/skills/autoapply/bin/apply.mjs evolve --k 3

# Apply winning patch to selector_overrides.json + EXPERIENCE.md
node .agents/skills/autoapply/bin/apply.mjs evolve --k 3 --apply

# Preview gated Draft PR (runs npm test + loopback probe + PII scan)
node .agents/skills/autoapply/bin/apply.mjs pr --slug hirist-cta-evolution --dry-run

# Create git branch & open Draft PR via `gh` (only when authorized in a git repo)
node .agents/skills/autoapply/bin/apply.mjs pr --slug hirist-cta-evolution --create
```

## Plugging in Official `google-research/harness2` (Python 3.12 + `uv`)

```bash
# Export sanitized fixtures + harness tree as a Harness² task bundle
python3 evolve/harness2_bridge.py export-tasks --out evolve/runs/h2_tasks.json

# Verify offline evaluator from Python
python3 evolve/harness2_bridge.py probe
```

To use an external LLM proposer (Codex, OpenCode, or a `harness2` script) with
`apply.mjs evolve`, pass `--proposer-cmd "<command>"` (the command receives
sanitized JSON on stdin and returns a JSON array of candidate overrides on
stdout).
