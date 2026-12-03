# Standalone Career-Ops qualification — Dec 2, 2026

No SignalRank integration, commits or employer actions in this experiment.

## Pinned checkout
private/vendor-checkouts/career-ops, revision 3a8f03f34e6a5140743451e83db59264fc2b05c4. Node 22.23.2. Root npm install --ignore-scripts --no-audit --no-fund passed (7 packages); web npm ci --ignore-scripts --no-audit --no-fund passed (168 packages). Root has no checked-in package-lock; web uses its lock.

## Test evidence
- 48/48 selected root tests (apply scope/posting identity/report number/tailored CV and OpenRouter 429/validation/no-tools) passed.
- 155/155 selected web component tests (unknown answers, option matching, checkbox choices, planner fencing, AI interpretation, resume label/name, unsupported ATS and handoff/destination) passed.
- Additional 14 passed, 3 skipped in salary correction, resume upload, yes/no, readback and login-wall suite. Chrome not available on runner; browser cases skipped. Aggregate 217 passed, 3 skipped. These are selected upstream tests, not full suite or genuine applications.
- scripts/career_ops_lab.py generated two fictional PDF fixtures and verified extracted text. Mailpit v1.34.1 binary archive SHA256 0561a0dd94fa42836854c10eaadce02d176e8ff0cbfb556243d92ccc5dbf473b verified; actual loopback SMTP and API tests passed, including correct/wrong/expired/replayed code, wrong recipient, fresh code, confirmation email. This is synthetic verification logic, not an upstream login integration. No external email/real accounts.
- scripts/career_ops_india_cases.mjs exercised upstream answer-prompt and toAnswers on two fictional profiles and eight generic India-oriented fields with MOCKED answers; pass. Upstream web prompt explicitly defers salary, legal, work authorization, visa and sensitive fields; CTC requires review in this version. Not an actual Naukri/Instahyre form.
- scripts/career_ops_free_probe.mjs offline six assertions passed. Public live model catalog had 470 entries, 11 zero-price text :free variants; strict JSON-capable filter yielded seven. No credential on remote; no actual model call. Guard selects current explicitly free model, verifies all listed prices zero, uses max_price prompt/completion zero and no fallback, validates response identity/cost. Provider enforcement and actual inference still unqualified. Upstream CAREER_OPS_MODEL can pin arbitrary model; do not run upstream OpenRouter apply unguarded. Existing probe is standalone not yet wired to Career-Ops. Never transfer key from local Mac to cloud runner.
- Prior secure browser blocker unchanged, no host access; upstream Chrome test confirms missing system Chrome.

## Files
scripts/career_ops_lab.py, scripts/career_ops_india_cases.mjs, scripts/career_ops_free_probe.mjs. Generated fixtures private/career-ops-lab/fixtures/{sample-1.pdf,sample-2.pdf,profiles.json,india-fields.json}; Mailpit binary under private/career-ops-lab. All private paths remain ignored. PDFs text checked, not visual acceptance.

## Next local Mac session (one bounded qualification)

Update: the Mac qualification has now executed successfully, including a
zero-reported-cost Liquid free-model mapping consumed by an actual sandboxed
Chrome loopback workflow. See `MAC_IMPLEMENTATION.md` for current commands,
validation and limits. Historical observations below are retained as context.

Clone standalone upstream at pinned revision; install root + web dependencies; use Mac-native Chromium with sandbox and run upstream browser suites against controlled forms. Install Mailpit from official release or Homebrew, use synthetic mailbox/domain and documents only. Port the three experiment scripts using private transfer or recreate from this report; never use fake resumes on actual employer sites. Run free probe --self-test and --catalog, then --live with user-provided local dotenv path, reading only OPENROUTER_API_KEY via Node parseEnv, never print or export key to other systems. One free synthetic request only, stop on unknown cost/HTTP failure. No real portal login/test account/upload/submission without authorized real identity or explicit sandbox/test-site permission. Validate applicable platform rules and use permitted public/manual read-only inspection before deciding first Indian workflow. Career-Ops web currently refuses login walls and Workday/iCIMS/UKG; upstream no-submit policy remains intact. Native headless actual browser + model + portal acceptance is outstanding.
