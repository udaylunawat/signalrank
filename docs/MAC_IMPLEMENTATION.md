# Standalone Career Ops Mac implementation

Observed 2 December 2026. No SignalRank integration or employer actions.

## Delivered slice

The local saved OpenRouter key now produces a valid synthetic fact mapping using
`liquid/lfm-3-1.7b:free`, reporting cost **0**. An actual Chrome workflow then
consumes that mapping to populate experience, current/expected annual INR CTC
and notice period on a controlled localhost application fixture.

The fixture issues a local email code, verifies it in the browser, accepts the
exact synthetic PDF, generates a review snapshot, permits one local final action
and exposes an independent receipt. Contact fields come from the explicit
fictional profile. Unknown AWS certification remains null; no answer is invented.

This is a small model-to-browser integration, not upstream Career Ops apply or
an Indian portal adapter. The email inbox is in-process local test logic, not
SMTP or a public email address. The lost-response check simulates uncertainty
after final action and reconciles through a separate receipt GET; it does not
inject a real network failure. The SQLite ledger in this experiment is separate
from the existing Python ledger and is limited to the controlled fixture.

## Files and commands

Run from the project root with Node 26 (tested 26.13.1), or Node supporting
`node:sqlite`, `parseEnv` and the native fetch API. Google Chrome must exist at
`/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`.

```bash
npm install --prefix private/mac-runtime --cache private/mac-runtime/npm-cache --ignore-scripts --no-audit --no-fund playwright@1.62.0
node --test tests/free_probe.test.mjs
node scripts/career_ops_free_probe.mjs --self-test
node scripts/career_ops_free_probe.mjs --live /absolute/path/to/private-openrouter.env liquid/lfm-3-1.7b:free
node scripts/career_ops_mac_browser.mjs --model-result private/career-ops-lab/latest-model-result.json
```

The dotenv file is read locally using `parseEnv`; the key is not printed, sourced
as shell code, sent to another computer, included in browser context or saved in
the source bundle. The model client queries the current catalog before inference.
Every listed price must equal zero, the model must be an eligible `:free` variant,
prompt/completion price caps are zero, and automatic provider fallback is disabled.
It makes at most one inference request per invocation. HTTP 429 persists a
bounded cooldown; a later explicit invocation can resume after it expires.

Responses must identify the selected model (with optional omission of the `:free`
suffix), report zero cost and match the synthetic answer oracle exactly. Failure
produces a blocked result, never usable form answers. Diagnostics retain model,
reported cost and finish reason rather than arbitrary provider text or keys.

The initial Liquid response failed validation because it reached the 256-token
output limit. After diagnostic instrumentation showed `finish_reason: length`
and cost 0, the bounded output allowance was raised to 2048 tokens. The next
request produced the exact expected mapping and passed. There is no retry loop
or paid fallback.

## Actual results

| Check | Observed result |
| --- | --- |
| New model-client suite | 6 tests passed |
| Existing probe self-test | 6 assertions passed |
| Existing Python project tests | 18 passed |
| Deterministic browser fixture | Passed with actual Chrome 158.0.8127.89 |
| Model-driven browser fixture | Passed with actual Chrome and validated free-model mapping |
| Browser sandbox | Enabled in both runs |
| Local final action | Exactly one per isolated fixture run |
| OTP replay / wrong PDF / unknown required field / stale review | Rejected |
| Duplicate executor claim and submission | Rejected |
| Simulated uncertain result | Reconciled using independent receipt |
| Paid model fallback / external email / employer application | None |

Chrome could not launch inside the command sandbox. Running the specific test
outside that command sandbox was approved and succeeded, with a fresh browser
profile and Chrome's own sandbox enabled. Requests from the browser are confined
to the loopback fixture origin. No personal browser profile or session is used.

Result JSON and isolated fixture SQLite files remain under ignored
`private/career-ops-lab/`. The downloadable bundle includes only explicitly
selected synthetic PDF/profile fixtures and sanitized result JSON; no databases,
API keys, browser profiles or dependency directories.

The cloud archive could not be retrieved on the Mac. No retry or alternate
download was attempted after that read failure. This implementation extends the
existing Mac source; it does not claim the separate cloud 29-test codebase was
installed here.

## Next scope

1. Extract the fixture ledger and field proposal interface into reusable modules;
   test concurrent workers and real transport interruptions on the browser path.
2. Add actual DOM field discovery and use the pinned upstream answer prompt plus
   strict validation before its normalizer. Preserve salary/consent review rules.
3. Inspect one Indian portal read-only and document the observed flow, including
   login, final-action behavior, global/per-job resume semantics and redirects.
4. Use a real, authorized candidate account for filling to review. Real employer
   submissions remain outside this synthetic experiment.
