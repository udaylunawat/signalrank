# AutoApply 2027 — implementation plan (paused for autonomy feasibility audit)

## Objective
India-first workflow: selected job URL and full JD → verified candidate facts → job-specific original LaTeX résumé → reviewed immutable PDF → application → independently verified employer receipt. Optimize measured reliable throughput, not raw clicks. No real employer uploads, submissions, account creation, deployment or recurring scheduling without explicit authorization.

## Architecture
Python coordinator and authoritative SQLite ledger; additive migrations preserving existing dashboard/API and historical records. Python Playwright for known controls; Job Apply Plugin (pinned f028bbc8d956805c9c7b6eb81a90973df7c74a52, review license and source) and Codex for bounded exceptions. One executor and one ledger per attempt. Original LaTeX transformer and Awesome CV template default; optional recovery renderer separate lineage. Private candidate profiles, browser sessions, original archives, databases and document artifacts outside Git. Keep verified candidate facts separate from operator identity (historical pilot Nikita; active profile unconfirmed). Preserve source snapshots; newer private job_applications project absent.

## Milestones
- M0: Import and verify handoff; preserve source snapshots and SQLite backup; qualify native ARM64 compiler, browser sandbox, dependency pins and original dashboard API; run upstream plugin checks. Record exact versions and failures. 
- M1: Candidate registry and verified fact revisions; additive ledger for job identities, complete posting revisions, artifacts/reviews, questions and scoped answers, batches, attempts, claims, durable intent, receipts, blockers, metrics and events. Atomic ownership and no blind repeat after intent. Preserve historical status provenance and 34 unresolved PDF paths.
- M2: Capture complete JD and ATS identity, canonical URL without deleting identity parameters. Deterministic original transformer, native Tectonic or explicitly qualified XeLaTeX. Cache key covers master, JD, transformer/template/fonts/compiler/settings. Compile in isolated dirs; text/layout checks and exact PDF visual review; immutable SHA-256 artifacts. Reuse only matching reviewed artifacts.
- M3: Greenhouse-style local synthetic portal; observe, plan, fill, upload and verify correct document and required questions; persist intent before final action; independently reconcile receipt matching candidate/job/PDF/destination; test unknown required facts, optional answers, wrong upload, stale revisions, duplicate claims, no receipt/HTTP 200, lost response and restart. No external submissions. 
- M4: Integrate pinned plugin and Codex on exception paths with one executor and authoritative SQLite. Demonstrate real supported agent browser capability on fixtures; measure actual model/tool overhead. Never treat natural-language claims as receipts.
- M5: India-first Naukri discovery and native/redirected applications; Greenhouse, Lever, Ashby, Workday adapters qualified separately. Serialize shared profile résumé changes per account; distinguish OTP/CAPTCHA, account creation, session expiry and ambiguous facts as explicit blockers.
- M6: Compare cold/warm preparation, 20-case serial vs one-job-ahead, one vs two isolated browser workers; three only if safe. Measure p50/p90, wall time, verified receipt rate, errors and human interventions. No arbitrary latency target.
- M7: Bounded real pilot only with explicit authorization, verified candidate profile and scope. Dry-run, prepare-only, review, authorized-batch, reconcile modes.
- M8: Qualify persistent worker, restart recovery, session refresh, bounded retry/backoff, monitoring and exception inbox. Deployment/scheduling require authorization.

## State machine
Discovered → captured/eligible → document prepared → reviewed/ready → claimed/filling → verified/authorized → durable submit intent → receipt reconciliation → verified submitted. Before intent, a safe abandoned claim can be retried. After intent, uncertainty is reconciled, never automatically re-submitted. Missing facts block a specific job, not unrelated jobs; account-wide failures pause only that account. Distinguish terminal, retryable and human-required states.

## Acceptance gates
Archive hashes, source provenance and backups; native browser and original compiler; original dashboard API; candidate isolation and stale fact rejection; immutable reviewed PDF; synthetic upload/receipt verification; no duplicate action on crash; one executor; portal-specific acceptance; comparable benchmarks; authorized genuine pilot only afterward.

## Current checkpoint
Remote /workspace/projects/autoapply_2027. Debian 12 ARM64, Python 3.12.14, Node 22.23.2, npm 10.9.8, Git 2.39.5. Venv pypdf 6.21.4 and playwright 1.65.2 installed. Chromium binaries downloaded using PLAYWRIGHT_NODEJS_PATH=/usr/local/bin/node; launch blocked by missing Linux libraries and unprivileged namespace probe denied. Native compiler/Poppler missing. Archive verified locally (9,434 manifest entries), remote attachment transfer unavailable without host download reference. No historical migration or real application. Initial synthetic recovery and ledger tests 12/12 passed. Guarded native compiler patch draft exists but must be checked against actual original source and tested. Git initialized; no push.

## Immediate priority (changed by operator)
Pause broad implementation and validate whether autonomous execution is viable. Identify environment and persistence constraints first, then test whether per-job failures can be isolated and the queue continues without immediate operator input. Quantify human intervention per run and distinguish irreducible user input from preventable automation failures. Retain this plan for later continuation.
