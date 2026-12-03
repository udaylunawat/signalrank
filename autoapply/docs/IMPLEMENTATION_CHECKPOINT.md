# Implementation checkpoint — 2026-12-01

Goal: see GOAL.md. Native Goal API (both creation and composition) returned FORBIDDEN. Workflow session wc_sess_CWDKSsDVSW32OlRb is recorded; no autonomous continuation is configured.

## M0 partial
- Debian 12 ARM64, non-root UID 10001; sudo unavailable. Python 3.12.14, Node 22.23.2, npm 10.9.8, Git 2.39.5.
- Local archive verification: 9,434 manifest entries, zero mismatches. SHA-256 a045805cc5711428c26d959f2c9cf40cd551d941612ba126d650b7891bdfec35. No remote import: current host attachment metadata lacks the authorized download_url. No private candidate facts were copied into project source.
- Use supported WebCodex attachment import or securely place original ZIP at private/imports/job-workflow-integration-handoff-with-setup-2026-12-01.zip. Run `.venv/bin/python scripts/recover_handoff.py private/imports/job-workflow-integration-handoff-with-setup-2026-12-01.zip`. Script verifies whole archive + each manifest member, extracts into private/handoff, copies original prototype and makes a SQLite backup. Refuses overwrite. Six reference symlink entries are preserved as target text; inspect and restore only when needed. Tested on synthetic archive, not actual archive on runner.
- Local Git initialized main; no remote configured or push performed. Private directory and dependency caches ignored.
- Virtualenv installed pypdf 6.21.4, playwright 1.65.2, greenlet 3.5.6. pip check passes.
- Bundled Playwright Node fails loading libatomic.so.1. Existing /usr/local/bin/node with PLAYWRIGHT_NODEJS_PATH allowed Chromium download (job wc_job_ldPZ5eWrXv-sqREw completed exit 0). Set PLAYWRIGHT_BROWSERS_PATH to project/private/browser-binaries/python.
- Browser smoke FAILED: libglib-2.0.so.0 missing; ldd also reports missing gobject, nspr, nss, gio, atk, dbus, X11, Xcomposite, Xdamage, Xext, Xfixes, Xrandr, gbm, xcb, xkbcommon, asound, atspi. Runner administrator must provision supported Chromium dependencies or a suitable runner image. Sandbox was requested; no unsafe fallback used.
- Native compiler, Poppler, original dashboard API and visual PDF review remain pending.

## M1 partial
Added autoapply/ledger.py as an additive migration for the original jobs table (id, description, url). It records candidate revision hashes, binds attempt input package, arbitrates same candidate/job claims atomically, records synthetic-only submit intent, blocks stale facts/JD/destination/attachment, wrong owner, unauthorized external destinations, and reclaims after uncertain intent. Abandonment allowed only before intent. No browser final action or verified receipt implementation. No historical migration executed. Candidate fact registry, artifact review store, authorization model, portal identity, leases and receipt reconciliation remain incomplete. Test artifacts are dummy bytes, not reviewed PDFs; hashes are bindings, not evidence of review. No genuine candidate identity is selected.

## Validation
`.venv/bin/python -m unittest discover -s tests -v`: 12 tests passed (5 archive recovery, 7 ledger). `.venv/bin/python -m pip check`: passed. Browser launch failed as above. Test databases are synthetic, no genuine submissions/uploads/accounts/deployment/scheduling.

## Next
1. Securely import ZIP and run recovery, inspect original source and backup on runner.
2. Provision missing browser dependencies and native compiler/Poppler. Verify sandboxed browser and original PDF smoke.
3. Configure original dashboard native compiler path; exercise API and confirm historical compatibility.
4. Integrate additive ledger with explicit candidate/facts and artifact/answer verification; implement synthetic portal fixture and independent receipt lookup; extend failure acceptance tests.
