# Autonomy feasibility audit — 2026-12-01

## Verdict
Not ready for autonomous real applications. The runner can execute independent Python jobs and access some public endpoints, but the browser, original résumé pipeline, durable queue and receipt reconciliation are not qualified. The implementation plan is paused in docs/IMPLEMENTATION_PLAN.md.

## Actual tests
Run: `.venv/bin/python -m scripts.audit_autonomy`. Temporary synthetic database and local HTTP fixture only. Eight probes, 3 passed and 5 failed/not implemented.

| Hypothesis | Observation | Verdict |
|---|---|---|
| Pre-intent worker death | Process exited with code 17; replacement could not reclaim the same job | Fail: missing claim expiry/recovery |
| Isolation | Different job claim succeeded after first worker died | Pass at ledger level; no automated progression |
| Post-intent worker death | Durable intent survived process exit; duplicate claim blocked | Pass at ledger level; receipt still unknown |
| Missing facts/review/invalid document | Hashes for placeholder answers, review and non-PDF bytes accepted | Fail: actual evidence gate missing |
| Same vacancy different internal job IDs | Two claims accepted despite identical URL and JD | Fail: vacancy identity not implemented |
| Loopback transport | HTTP fixture returned expected synthetic body | Pass, no browser involved |
| Independent receipt reconciliation | No verified transition or lookup | Not implemented |
| Autonomous worker | No queue worker/scheduler/exception inbox | Not implemented |

A bounded five-second Python process (wc_job_2gC4MX-3U1sk4a7B) returned a running job handle after one second and finished independently, exit 0 with both heartbeat messages. This proves execution can outlive a single tool call, not host/runner restart, persistent scheduling, or unattended AI availability.

## Environment
Debian 12 ARM64, nonroot UID 10001; sudo unavailable. Python dependencies and Chromium binaries installed. Chromium launch fails due missing shared libraries; unprivileged user namespace probe (unshare -Ur true) returned Operation not permitted. No sandbox was disabled. WebCodex browser observation target discovery returned FORBIDDEN. A suitable browser-capable runner or supported isolated browser service is needed; secure sandboxed launch is a prerequisite. Original ZIP still absent from remote import directory. Native Tectonic compiler configuration patch draft has not been tested against recovered source. No real applications or employer uploads, accounts, deployment, scheduling or external form actions.

## Read-only external reachability probes
Single bounded GET per public endpoint, no authentication or submission; no bypass or retry on rate limit.

| Probe | Result | Elapsed seconds |
|---|---|---:|
| https://www.naukri.com/ | 200 HTML landing page | 0.15 |
| https://boards-api.greenhouse.io/v1/boards/stripe/jobs | 200 JSON | 0.39 |
| https://api.lever.co/v0/postings/netflix?mode=json | 404; board slug may be wrong | 1.20 |
| https://api.ashbyhq.com/posting-api/job-board/openai | 200 JSON | 0.33 |
| https://walmart.wd5.myworkdayjobs.com/WalmartExternal | 429 Too Many Requests | 0.84 |

Reachability is not successful JD extraction, login, attachment upload, application eligibility or authenticated submission. Workday rate limit is a signal to stop/back off, not evade it.

## Autonomy design requirements
- A standalone persistent Python worker, not an interactive chat loop. Keep deterministic work local; optional bounded AI exception handling with an explicit cost and availability policy.
- Use leases plus fencing tokens before submit intent. Expired pre-intent work can be safely reconciled/reclaimed; post-intent work goes to receipt reconciliation, never blind retry.
- Durable states: eligible, delayed_retry, needs_fact, needs_login, needs_review, unsupported_form, submit_unknown, verified, terminal. Each has defined retry/reconciliation behavior; one blocked job must not pause unrelated jobs.
- Fact dictionary includes exact question wording/options, source, candidate scope and revision. Unresolved required facts enter a deduplicated inbox. Never invent answers or consent. Aggregate questions instead of interrupting per job.
- Separate account-level locks from job-level leases. Login expiry/OTP/CAPTCHA pauses affected account, not whole queue. Use supported login and comply with site rate limits; avoid bypass.
- Known portal adapters and read-only capture paths first. Detect unfamiliar forms; bounded fallback or quarantine.
- Artifact proof: valid PDF, review record, candidate/job/version binding, verified uploaded file and destination. A hash alone is not proof.
- Exact portal vacancy identity across redirects; independently verify receipt and reconcile uncertain outcomes.
- Default no prompts during an authorized batch: continue eligible jobs, record blockers, produce end-of-batch summary. Operator interaction only for required input or authorization; no external live batch authorized yet.

## Next validation sequence (proposed; not yet passed)
1. Qualify secure Chromium launch, persistent browser context and a real local form.
2. Run 20 synthetic jobs with injected blockers; assert unrelated eligible jobs complete without a prompt.
3. Kill worker before intent, after intent, after employer acceptance but before receipt write; restart and reconcile. Test stale ownership fencing and identical vacancy aliases.
4. Use a 100-case deterministic test matrix covering required unknown facts, duplicate labels, dynamic forms, wrong PDFs, 429/5xx, lost response, expired login, AI outage and worker restarts.
5. Run supervised-infrastructure, unattended-operator soak for at least 2 hours in a controlled environment; compare no-injection baseline and fault-injection results.
6. Only after controlled tests pass and user authorizes it, qualify a small bounded live pilot. Measure genuine receipt rate, unresolved jobs, unique user questions, operator interventions, time per job, resource use, and duplicate/wrong-answer/wrong-document incidents.

Proposed pass gates: zero external actions outside authority; zero duplicates or wrong factual/document submissions in tested cases; every blocked item recorded with reason and recovery path; all unrelated eligible fixture jobs complete; no mid-run operator prompts during controlled soak. Real portal success rate and unavoidable login/fact burden remain unmeasured.

## Files
docs/IMPLEMENTATION_PLAN.md (preserved plan)
scripts/audit_autonomy.py (reproducible feasibility probes)
scripts/configure_native_compiler.py (draft, not applied)
