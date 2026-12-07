# SignalRank

SignalRank is a resume- and role-agnostic job discovery, ranking, and match-tracking application. A user uploads a resume, confirms any roles or locations they want, refreshes the job catalog, and receives explainable ranked matches. It runs either as a fully local macOS/Windows desktop app or as the web deployment.

The active SignalRank application lives in [`signalrank/`](signalrank/). Historical Job Ranker implementations and archived artifacts are preserved on `backup/main-2026-07-15` instead of being carried in the production branch.

## Demo Walkthrough & SignalRank Autofill Chrome Extension

[![Watch the SignalRank & AutoApply 2-minute walkthrough with voiceover](docs/media/signalrank_explainer_preview.gif)](https://cdn.jsdelivr.net/gh/udaylunawat/signalrank@feat/autoapply-2027/docs/media/signalrank_explainer_video.mp4)

**▶ [Watch full 2m 20s walkthrough with voiceover & music (HD MP4)](https://cdn.jsdelivr.net/gh/udaylunawat/signalrank@feat/autoapply-2027/docs/media/signalrank_explainer_video.mp4)** · [Download raw MP4](docs/media/signalrank_explainer_video.mp4?raw=true)

100% synthetic demo with voiceover, stick-figure guide, and live SignalRank UI covering resume upload, ranked matches, tracking, tailored one-page resumes, and one-click application autofill.

The SignalRank Autofill Copilot (`signalrank/extension/`) is a lightweight Chrome MV3 extension that pairs with either SignalRank Desktop or Web. It fills application fields from your verified facts and saved Q&A bank, attaches your pre-warmed one-page tailored resume, keeps personal/EEO fields and robot checks untouched, and syncs applied jobs back to your tracker without auto-submitting.

### Load Chrome Extension Locally

1. Build the extension bundle:

```bash
cd signalrank/extension
npm ci
npm run build
```

2. Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select `signalrank/extension/dist/`.
3. Open SignalRank **Settings -> Chrome Extension** and click **Connect Chrome Extension** (or paste the one-time pairing code into the extension popup).

## AutoApply 2027 (`autoapply/`)

On this `feat/autoapply-2027` branch, the standalone AutoApply 2027 workspace lives at the repository root in [`autoapply/`](autoapply/). See the step-by-step **[Setup, Signup, Login & Usage Guide (`autoapply/SETUP_GUIDE.md`)](autoapply/SETUP_GUIDE.md)** and [`autoapply/README.md`](autoapply/README.md) to get started.

- **Portals, Human Gates & CDP Automation**: Guarded Chromium CDP adapters (`autoapply/pilot_adapters/`) for **Hirist**, **Naukri**, **Cutshort**, and **Instahyre**, with unified pause-and-resume human-gate handling (`detectHumanGate` / `pauseForHumanGate`) that alerts the user for login/relogin, mobile OTP, and CAPTCHA/Turnstile instead of skipping or bypassing.
- **Speed, Anti-Block Rate Limiting & Self-Healing**: Per-portal AIMD rate governor (`autoapply/rate_governor.mjs`) honoring `Retry-After` with isolated circuit breakers, `15 min` session identity caching, ranked self-healing locator ladders + drift alerts, read-only auto-reconciler, zero-reload feed discovery with job filters, cross-portal parallel lanes (`1` reused tab/portal), and multi-job authorized batches (`1..25`).
- **Local Web Dashboard, Preferences, Saved Q&A Bank & OpenRouter Semantic Cache**: Standalone loopback-only UI (`node autoapply/scripts/dashboard_server.mjs --pilot-dir <dir>`) featuring a **Live Assistance Inbox** (bridged via `--dashboard-url` with Sound/Desktop alerts), live Portal Health/Budget strip, editable **Candidate Preferences** (Current/Fixed/Variable/Expected CTC, notice period, locations, work mode, skill years, job filters, sanitized JSON Export/Import), an auto-saved **Form Q&A Bank**, and a zero-PII **OpenRouter Semantic Mapping & Catalog Cache** (`autoapply/openrouter_cache.mjs`, resolving cached `question → fact_id` pointers live & offline with alias learning and polarity guards).
- **Cutshort, Ledger CLI & Safety Guarantees**: Verified multi-step verification modal (CSP-safe & CSS-hash-free), Direct Apply Dialog, single-executor file-locked ledger + atomic batch/reconciliation CLI (`autoapply/pilot_guard.mjs`, `scripts/pilot_ledger.mjs`), SHA-256 shared-profile resume upload caching, and strict non-bypass of CAPTCHA/Turnstile/OTP checks.
- **Benchmarking & Verification**: Aggregate deterministic post-run metrics with `node autoapply/scripts/benchmark_summary.mjs --dir <pilot-dir>` (validated across 5×3 = 15 live portal submissions: 5 Hirist, 5 Naukri, 5 Cutshort) and verify tests via:

```bash
cd autoapply
npm test
python3 -m unittest discover -s tests -v
```

## Product principles

- Any resume and any free-text role title must work; there is no fixed role catalog.
- Resume parsing should improve the experience, not block it. Deterministic extraction remains available when an LLM is unavailable.
- Discovery favors recall, while ranking remains deterministic and explainable.
- Company reputation is assessed independently of candidate role, seniority, resume, or location.
- Model failures degrade visibly and safely instead of breaking onboarding or ranking.

## Current capabilities

### Onboarding and profiles

- Email/password accounts with per-user profiles.
- PDF, DOCX, and TXT resume upload.
- Strict structured extraction of skills, experience, titles, industries, and education through OpenRouter.
- Deterministic fallback parsing and explicit parse status, confidence, model, and error metadata.
- Editable free-text target roles, preferred locations, preferred companies, and exclusions.
- Degraded parses are retried after model or credential recovery instead of being cached permanently.

### Discovery and ranking

- Durable database-backed refresh runs with leases, retries, stages, and source telemetry.
- Independent discovery through Indeed and LinkedIn via JobSpy plus Remotive, Himalayas, and Jobicy.
- Canonicalization, URL deduplication, freshness tracking, and active-job state.
- Semantic resume-to-job scoring combined with deterministic role, explicit skill, seniority, location, company, recency, and contract signals.
- Primary and broader-match lanes without profession-specific role presets.
- Per-match explanations, matched skills, score dimensions, concerns, source links, and CSV export.
- Native-safe job-link opening from both web and desktop.
- Per-role application kits with truthful AI-tailored PDF resumes and editable recruiter outreach drafts.
- Application tracking across saved, applied, interviewing, offered, rejected, and withdrawn states.

### AI-driven company reputation

The **Top reputed** filter is powered by free OpenRouter models rather than a hard-coded company list.

- SignalRank discovers currently available free models that support structured output.
- Companies are evaluated with one global, role-independent rubric covering credibility, product or engineering reputation, organizational maturity, durable standing, and career development.
- Assessments include a score, S/A/B/C tier, confidence, rationale, model identifier, rubric version, and expiry time.
- Results are persisted and reused for 60 days by default.
- **Top reputed** includes assessed S/A employers with confidence of at least `0.7`, plus companies the user explicitly prefers.
- **All companies** keeps assessed and unassessed employers visible.

OpenRouter is advisory: an unavailable key or model does not prevent resume storage, profile editing, catalog refresh, or ranking in **All companies** mode.

## Architecture

Desktop builds keep the resume, profile, SQLite database, job catalog, ranking, and tracker on the user's device. They bundle a Tauri shell, local FastAPI/Python service, local Next.js service, and embedding model. OpenRouter and job-source scraping are the only normal network paths.

Tailored resumes are rendered by the bundled Python service, so desktop users do not need Typst, a browser print service, Microsoft Word, or another system dependency. Generated PDFs are saved through the native file dialog; external job and Gmail links are validated by the native shell before they open.

```text
Tauri 2 shell
    ├── Next.js workspace on a random loopback port
    └── FastAPI worker on a random loopback port
          ├── SQLite
          ├── local scraping and ranking
          ├── bundled embedding model
          └── user-provided OpenRouter key
```

The web deployment uses:

```text
Next.js 16 frontend
        |
        v
FastAPI API + durable background worker
        |
        +-- PostgreSQL + pgvector
        +-- JobSpy and public job APIs
        +-- OpenRouter free models
```

```text
signalrank/
├── backend/
│   ├── api/          # FastAPI routes, auth, database models
│   ├── batch/        # Discovery, company enrichment, ranking, worker
│   ├── domain/       # Deterministic scoring functions
│   ├── llm/          # OpenRouter, resume parsing, reputation assessment
│   ├── alembic/      # PostgreSQL migrations
│   └── tests/
├── frontend/
    ├── app/          # Next.js routes
    ├── components/
    ├── lib/          # Typed API client
│   └── types/
└── desktop/          # Tauri shell, sidecar builds, packaging, smoke tests
```

## Local development

### Requirements

- Python 3.11+
- [`uv`](https://docs.astral.sh/uv/)
- Node.js 20+
- PostgreSQL with permission to enable the `vector` extension
- An OpenRouter key for structured resume extraction and company reputation assessment

### 1. Start the backend

```bash
cd signalrank/backend
cp .env.example .env
uv sync --extra dev
uv run alembic upgrade head
uv run uvicorn api.main:app --reload --host 0.0.0.0 --port 8000
```

Configure `signalrank/backend/.env`:

```env
DATABASE_URL=postgresql+asyncpg://user:password@localhost:5432/signalrank
NEXTAUTH_SECRET=replace-with-a-long-random-secret
ALLOWED_ORIGINS=["http://localhost:3000"]
OPENROUTER_API_KEY=replace-with-your-openrouter-key
```

The API health check is available at `http://localhost:8000/health`.

### 2. Start the frontend

```bash
cd signalrank/frontend
npm ci
npm run dev
```

Create `signalrank/frontend/.env.local`:

```env
AUTH_SECRET=replace-with-a-long-random-secret
NEXTAUTH_SECRET=replace-with-a-long-random-secret
AUTH_URL=http://localhost:3000
AUTH_TRUST_HOST=true
NEXT_PUBLIC_API_URL=http://localhost:8000
```

Open `http://localhost:3000` and register a local account.

## Database migrations

Run migrations from `signalrank/backend`:

```bash
uv run alembic upgrade head
uv run alembic current
```

The current schema includes durable run state, job freshness and source telemetry, embedding storage, resume parse metadata, and cached company-reputation assessments.

## Verification

Backend:

```bash
cd signalrank/backend
uv run pytest -q
```

Frontend:

```bash
cd signalrank/frontend
npm run lint
npm run build
```

Tests use isolated dependencies where appropriate. The backend suite also verifies role-agnostic outreach, tailored PDF rendering, and download headers. Live source probes and OpenRouter preflight checks should be run separately because they consume external quotas and depend on current provider availability.

## Deployment

- Backend configuration: [`signalrank/backend/railway.toml`](signalrank/backend/railway.toml)
- Frontend configuration: [`signalrank/frontend/vercel.json`](signalrank/frontend/vercel.json)
- Apply Alembic migrations before serving a new backend revision.
- Keep API keys and database credentials in deployment secrets; never commit `.env` files or resumes.

## Project documentation

- [AutoApply 2027 Setup, Signup, Login & Usage Guide](autoapply/SETUP_GUIDE.md)
- [AutoApply 2027 (`autoapply/`)](autoapply/README.md)
- [Changelog](CHANGELOG.md)
- [Recall, relevance, and robustness roadmap](docs/2026-07-15-saas-recall-relevance-roadmap.md)
- [Engineering guidance](AGENTS.md)
