# Checkpoint — initial branch validation

Validated exact checkout 41b1a971f12c5c843f9e302a17566cd0b851ad48 on WebCodex Linux ARM64 with existing Python 3.12 environment and pypdf.

| Test | Result |
| --- | --- |
| python -m unittest discover -s tests -v | 6/6 passed |
| python -m scripts.autonomy_experiment --count 20 | 20/20 expected fixture states, 13 receipts, 2 worker crashes, 0 duplicate HTTP intents, 0 manual interventions |
| python -m scripts.autonomy_experiment --count 100 | 100/100 expected fixture states, 65 receipts, 10 worker crashes, 0 duplicate HTTP intents, 0 manual interventions |

These are protocol-level synthetic HTTP tests. No actual Chromium form interactions, AI, email, external employer, live application, account creation or scheduling. Login/rate-limit/form failures simulated; process exits and lost-response recovery exercised directly. The supervisor runs one worker; production leases are not implemented. Full SignalRank backend/frontend tests not run because the commit adds only an isolated experiment.

## Next local session

From an existing clean SignalRank checkout (preserve any local work):

```sh
git fetch origin feat/autoapply-2027
git switch --track origin/feat/autoapply-2027
codex
```

If the branch already exists locally, switch to it instead and inspect divergence before updating. Alternatively use a new clone or worktree. Ask Codex to read AGENTS.md, docs/autoapply-2027-plan.md, this checkpoint and experiment README. Start with secure native Playwright and Computer Use qualification on macOS. Build a controlled application/signup/login/OTP/email verification fixture with Mailpit or equivalent, explore it with Computer Use, capture redacted DOM and actions, then distill into Playwright and compare outcomes. Only synthetic data. No paid services, no live accounts or applications, no automatic security bypass. Read any OpenRouter key only from local ignored configuration if necessary; use only validated zero-cost models and fail closed. Do not copy keys or personal paths into this public repository.

## Integration boundary

The existing applications API permits manual tracking updates and is not a verified submission ledger. Keep exploration isolated until evidence, identity, consent and reliable attempt recovery are implemented; then integrate with SignalRank without changing discovery/ranking behavior.
