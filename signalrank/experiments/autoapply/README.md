# AutoApply experiment workspace

This is an isolated experimental vertical slice. No production route, dependency, worker or migration is wired into SignalRank. Only synthetic loopback HTTP submission is implemented here. Do not point the experiment at real employers.

From this directory with Python 3.11+:

```sh
python3 -m venv .venv
.venv/bin/python -m pip install pypdf==6.21.4
.venv/bin/python -m unittest discover -s tests -v
.venv/bin/python -m scripts.autonomy_experiment --count 20
.venv/bin/python -m scripts.autonomy_experiment --count 100
```

The planner validates exact answers against a scan and binds an approved file hash; it does not parse/review the PDF or authorize submission. The experiment creates a temporary synthetic PDF, a separate local receipt database, and supervised worker processes. It simulates login, rate limits and field errors; no Chromium, actual email, external portal or LLM is used. For Computer Use, first qualify a controlled browser and Mailpit fixture; do not attempt real signup or submission without scope.

See [the implementation plan](../../../docs/autoapply-2027-plan.md). Keep profile, resume, cookies, traces, credentials and runtime files in ignored local storage; this repository is public.
