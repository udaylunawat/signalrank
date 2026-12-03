# Playwright session reuse

The automation now supports a dedicated persistent Chrome profile and an explicitly provided Playwright storage-state file. A fresh browser no longer needs to mean a fresh login.

## Recommended workflow

Run from the project root:

```bash
node scripts/career_ops_naukri_session.mjs login
```

Sign in once in the visible dedicated Chrome window. The runner detects the signed-in Naukri homepage and closes the window, retaining the profile locally. The profile lives under ignored `private/naukri-playwright-profile/`; it is separate from the personal Chrome profile. No cookies or passwords are printed or exported.

Subsequent checks and observations reuse that profile:

```bash
node scripts/career_ops_naukri_session.mjs status
node scripts/career_ops_portal_observer.mjs --session --url https://www.naukri.com/mnjuser/homepage --key-file /absolute/path/to/private-openrouter.env
```

Only one process may use the profile at a time. Login waits up to ten minutes. An expired session returns `login_required` instead of pretending authentication passed. Observation blocks unqualified writes, service workers and WebSockets. One exact POST used to retrieve profile-page configuration is permitted. Application/upload/profile-save controls are never activated.

## Supplying an existing Playwright session

A session-state JSON file can be supplied locally:

```bash
node scripts/career_ops_naukri_session.mjs status --state /absolute/private/path/naukri-state.json
node scripts/career_ops_portal_observer.mjs --state /absolute/private/path/naukri-state.json --url https://www.naukri.com/mnjuser/homepage --key-file /absolute/path/to/private-openrouter.env
```

Treat that file as an authentication credential. Do not paste its contents into chat or commit it. This route consumes the provided state in an isolated context; it does not update the persistent profile. A storage-state export may not reproduce every storage mechanism used by a website. The persistent profile is preferred for this local workflow.

An ordinary already-running Chrome window cannot simply be attached to by Playwright. CDP attachment requires a browser launched for remote debugging; modern Chrome requires a non-default data directory for that. This implementation does not enable a debugging port or copy the user's personal Chrome profile.

## Verified here

`node scripts/career_ops_session_smoke.mjs` passed: a synthetic persistent cookie and local storage both survived closing and reopening Chrome. Chrome sandboxing remained enabled. Real Naukri authentication then survived reopening Chrome and was reused in the bounded search runner: 20 jobs discovered, three inspected successfully. This verifies the actual portal session, not just fixture storage.

```bash
node scripts/career_ops_naukri_recon.mjs
node scripts/career_ops_portal_observer.mjs --session --no-model --inspect-basic-details --url https://www.naukri.com/mnjuser/profile
```

The second command opens the observed editor and captures field metadata without filling or saving. It does not submit applications. See `NAUKRI_EXECUTION_PLAN.md` for actual posting IDs, evidence and unresolved discovery/model gaps.

## Source capture and model status

The headless public Naukri request returned HTTP 403. A normal visible Playwright Chrome request returned HTTP 200 and captured registration and job-detail HTML, JavaScript and sanitized network schema metadata. The registration capture contained eight JavaScript assets totaling 542,360 bytes. These source files are private working material, excluded from source bundles.

OpenRouter classified four registration controls successfully at reported zero
cost. A later three-control profile batch also passed JSON/cost validation, but
misclassified Edit key skills as experience. Schema-valid output alone is not
semantic correctness. Larger batches have exceeded the output budget. No
model-proposed portal action was executed.

## References

- https://playwright.dev/docs/auth
- https://playwright.dev/docs/api/class-browsertype#browser-type-launch-persistent-context
- https://developer.chrome.com/blog/remote-debugging-port
