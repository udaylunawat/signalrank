# Mac MVP continuation

## Scope
Build a walking skeleton before adding discovery sources or AI. One approved static PDF, exact verified answers, one permitted ATS/source, one worker, durable SQLite attempt and independent receipt. Unknowns are deferred; no real applications, employer uploads, account creation, deployment or scheduling until explicitly authorized. No paid dependency.

## Verified checkpoint
WebCodex Linux ARM64 is the only connected runner; user's Mac is not reachable here. Linux secure browser launch remains blocked by host restrictions. User supplied successful Mac Codex CLI smoke: v0.172.0, codex exec --skip-git-repo-check "Reply with READY", read-only sandbox, READY. This verifies authentication/noninteractive inference only.
Upstream devdattatalele/auto-apply cloned into private/vendor-checkouts/auto-apply at be05095da900ef531ac8f7f47005e06be922b774, version 1.2.0, MIT. npm install --ignore-scripts --no-audit --no-fund succeeded (29 packages); no upstream live execution. Scanner and engine use headless:false; scanner accepts existing browser. Planner automatically agrees to some consent and fuzzy-matches choices; upload identifies generic PDF inputs. Engine retries submit three times and can guess conditional source values. Do not use its apply/batch/fill pipeline unchanged (fillForm contains submit). Reuse scanner/field helpers only after local fixture tests and exact control verification.
autoapply/mvp_plan.py checks exact field wording/type/options against explicit approved answers, rejects duplicate labels, ambiguous controls and changed artifact bytes. Tests use synthetic bytes; not a PDF review or live submission authorization. 18/18 existing and new unit tests passed. The separately saved protocol experiment completed 20 and 100 synthetic cases but does not replace browser acceptance.

## Local Codex instructions
Run from a dedicated Mac workspace with normal workspace-write permissions and approval for dependency installation. First inspect existing tools; do not install global packages unnecessarily. Install Python Playwright in a local venv if absent, then matching Chromium. Launch headless with chromium_sandbox=True, create a local page and fill a synthetic input. Record exact versions and errors. Do not disable browser sandboxing or change host security settings. Clone the pinned upstream in private vendor directory and install npm dependencies with lifecycle scripts disabled. Use local synthetic HTTP form and PDF; reuse upstream scanner and field helpers after review. Keep one worker; test unknown required question, duplicate vacancy, wrong uploaded PDF, lost response, and restart. Do not call upstream fill/apply/batch unchanged. A click or HTTP 200 isn't receipt. Only permit final submit to the explicitly controlled loopback fixture. Produce a local runnable MVP and a README. If prerequisites fail, stop unsafe actions and continue source-independent work.

## Initial command for operator
mkdir -p ~/Projects/autoapply_2027
cd ~/Projects/autoapply_2027
codex

The current remote repository is not synchronized to Mac; do not assume its files are locally present. Use approved private transfer or Git synchronization once a destination is configured; never push the original handoff, profile or resume to a public repository.
