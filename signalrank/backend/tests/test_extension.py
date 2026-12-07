from datetime import datetime, timezone

from httpx import ASGITransport, AsyncClient
import pytest
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from api.database import Base, get_db
from api.main import app
from api.models import JobRaw, Profile


@pytest.fixture
async def db_session():
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    session_factory = async_sessionmaker(engine, expire_on_commit=False)
    async with session_factory() as session:
        yield session
    await engine.dispose()


@pytest.fixture
async def client(db_session: AsyncSession):
    async def override_get_db():
        yield db_session

    app.dependency_overrides[get_db] = override_get_db
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://127.0.0.1:8000") as c:
        yield c
    app.dependency_overrides.clear()


async def _register_and_login(client, email: str = "ext_user@example.com") -> str:
    reg = await client.post(
        "/api/auth/register",
        json={"email": email, "password": "StrongPassword123!"},
    )
    assert reg.status_code in (200, 201), reg.text
    login = await client.post(
        "/api/auth/login",
        json={"email": email, "password": "StrongPassword123!"},
    )
    assert login.status_code == 200, login.text
    return login.json()["access_token"]


@pytest.mark.asyncio
async def test_extension_token_lifecycle_and_scoping(client):
    jwt_token = await _register_and_login(client, "token_scope@example.com")
    headers = {"Authorization": f"Bearer {jwt_token}"}

    status_resp = await client.get("/api/extension/status", headers=headers)
    assert status_resp.status_code == 200
    assert status_resp.json()["connected"] is False
    assert status_resp.json()["token_count"] == 0

    create_resp = await client.post("/api/extension/token", headers=headers)
    assert create_resp.status_code == 200
    data = create_resp.json()
    ext_token = data["token"]
    assert ext_token.startswith("sr_ext_")
    assert "applications:write" in data["scopes"]

    ext_headers = {"Authorization": f"Bearer {ext_token}"}

    # Extension token works on extension-accessible routes
    bundle_resp = await client.get("/api/extension/bundle", headers=ext_headers)
    assert bundle_resp.status_code == 200

    # Extension token is rejected on non-extension routes
    for path in ("/api/profile", "/api/runs/latest", "/api/extension/status"):
        denied = await client.get(path, headers=ext_headers)
        assert denied.status_code == 401, f"Expected 401 for {path}, got {denied.status_code}"

    # Revoke token
    rev_resp = await client.delete(
        f"/api/extension/token?token_id={data['token_id']}", headers=headers
    )
    assert rev_resp.status_code == 200
    assert rev_resp.json()["revoked"] == 1

    # Revoked token is rejected
    denied_after = await client.get("/api/extension/bundle", headers=ext_headers)
    assert denied_after.status_code == 401


@pytest.mark.asyncio
async def test_extension_pairing_flow_and_cors(client):
    jwt_token = await _register_and_login(client, "pair_flow@example.com")
    headers = {"Authorization": f"Bearer {jwt_token}"}

    pair_resp = await client.post("/api/extension/pair/code", headers=headers)
    assert pair_resp.status_code == 200
    pair_data = pair_resp.json()
    assert pair_data["expires_in"] == 60
    assert pair_data["pair_payload"].startswith("sr-pair:")

    ext_origin = "chrome-extension://abcdefghijklmnop"
    exch_resp = await client.post(
        "/api/extension/pair/exchange",
        json={"code": pair_data["code"]},
        headers={"Origin": ext_origin},
    )
    assert exch_resp.status_code == 200
    assert exch_resp.headers.get("access-control-allow-origin") == ext_origin
    ext_token = exch_resp.json()["token"]
    assert ext_token.startswith("sr_ext_")

    # Reuse of one-time code must fail with 401
    reuse_resp = await client.post(
        "/api/extension/pair/exchange",
        json={"code": pair_data["code"]},
    )
    assert reuse_resp.status_code == 401

    # CORS is NOT granted on non-extension routes
    prof_resp = await client.get(
        "/api/profile",
        headers={"Authorization": f"Bearer {jwt_token}", "Origin": ext_origin},
    )
    assert "access-control-allow-origin" not in prof_resp.headers


@pytest.mark.asyncio
async def test_extension_facts_qa_and_profile_preservation(client, db_session):
    jwt_token = await _register_and_login(client, "facts_qa@example.com")
    headers = {"Authorization": f"Bearer {jwt_token}"}

    # Update facts: valid
    facts_resp = await client.put(
        "/api/extension/facts",
        headers=headers,
        json={
            "autofill_facts": {
                "full_name": "  Alex Mercer  ",
                "city": "Bengaluru",
                "notice_period_days": 30,
            }
        },
    )
    assert facts_resp.status_code == 200
    assert facts_resp.json()["autofill_facts"]["full_name"] == "Alex Mercer"

    # Update facts: disallowed sensitive key -> 422
    bad_facts = await client.put(
        "/api/extension/facts",
        headers=headers,
        json={"autofill_facts": {"ssn": "123-45-6789"}},
    )
    assert bad_facts.status_code == 422

    # Q&A: sensitive questions -> 422
    for bad_q in (
        "What is your gender?",
        "Please provide your Aadhaar number",
        "Enter your date of birth",
        "Solve this CAPTCHA",
    ):
        bad_qa = await client.put(
            "/api/extension/qa",
            headers=headers,
            json={"question": bad_q, "answer": "test"},
        )
        assert bad_qa.status_code == 422, f"Expected 422 for {bad_q}"

    # Q&A: valid upsert & delete
    qa_resp = await client.put(
        "/api/extension/qa",
        headers=headers,
        json={
            "question": "Why do you want to join our engineering team?",
            "answer": "I enjoy building reliable distributed systems.",
            "tags": ["motivation"],
        },
    )
    assert qa_resp.status_code == 200
    qa_id = qa_resp.json()["item"]["id"]

    # PATCH /api/profile with config_overrides must preserve extension keys
    patch_resp = await client.patch(
        "/api/profile",
        headers=headers,
        json={"config_overrides": {"scraping": {"hours_old": 72}}},
    )
    assert patch_resp.status_code == 200

    bundle_resp = await client.get("/api/extension/bundle", headers=headers)
    assert bundle_resp.status_code == 200
    bundle = bundle_resp.json()
    assert bundle["autofill_facts"]["full_name"] == "Alex Mercer"
    assert bundle["autofill_facts"]["email"] == "facts_qa@example.com"
    assert len(bundle["qa_bank"]) == 1

    del_resp = await client.delete(f"/api/extension/qa/{qa_id}", headers=headers)
    assert del_resp.status_code == 200
    assert del_resp.json()["deleted"] is True

    missing_del = await client.delete(f"/api/extension/qa/{qa_id}", headers=headers)
    assert missing_del.status_code == 404


@pytest.mark.asyncio
async def test_extension_active_job_and_mark_applied(client, db_session):
    jwt_token = await _register_and_login(client, "apply_flow@example.com")
    headers = {"Authorization": f"Bearer {jwt_token}"}

    import uuid

    job_id = str(uuid.uuid4())
    job = JobRaw(
        id=job_id,
        site="greenhouse",
        title="Backend Engineer",
        company="Acme Corp",
        job_url="https://boards.greenhouse.io/acme/jobs/12345",
        description="Build Python APIs.",
    )
    db_session.add(job)
    await db_session.commit()

    active_resp = await client.post(
        "/api/extension/active-job",
        headers=headers,
        json={"job_id": job_id},
    )
    assert active_resp.status_code == 200
    assert active_resp.json()["active_job"]["company"] == "Acme Corp"

    applied_resp = await client.post(
        "/api/extension/mark-applied",
        headers=headers,
        json={"job_url": "https://boards.greenhouse.io/acme/jobs/12345"},
    )
    assert applied_resp.status_code == 200
    applied = applied_resp.json()
    assert applied["job_id"] == job_id
    assert applied["status"] == "applied"
    assert applied["created"] is True

    # Calling mark-applied again updates existing Application
    applied_again = await client.post(
        "/api/extension/mark-applied",
        headers=headers,
        json={"job_id": job_id, "notes": "Submitted via extension"},
    )
    assert applied_again.status_code == 200
    assert applied_again.json()["created"] is False


@pytest.mark.asyncio
async def test_extension_pdf_warming_and_cors_preflight(client, db_session):
    jwt_token = await _register_and_login(client, "pdf_warm@example.com")
    headers = {"Authorization": f"Bearer {jwt_token}"}

    # Upload resume_text on profile
    patch_resp = await client.patch(
        "/api/profile",
        headers=headers,
        json={
            "resume_text": (
                "Alex Mercer\nalex@example.com\n"
                "Senior Backend Engineer with 6 years of Python, FastAPI, PostgreSQL experience."
            )
        },
    )
    assert patch_resp.status_code == 200

    import uuid

    job_id = str(uuid.uuid4())
    job = JobRaw(
        id=job_id,
        site="greenhouse",
        title="Senior Backend Engineer",
        company="Acme Corp",
        job_url="https://boards.greenhouse.io/acme/jobs/99999",
        description="Looking for Python and FastAPI experience.",
    )
    db_session.add(job)
    await db_session.commit()

    # Create extension token
    tok_resp = await client.post("/api/extension/token", headers=headers)
    assert tok_resp.status_code == 200
    ext_token = tok_resp.json()["token"]
    ext_origin = "chrome-extension://abcdefghijklmnop"

    # Set active job -> should warm TailoredResume + PDF
    active_resp = await client.post(
        "/api/extension/active-job",
        headers=headers,
        json={"job_id": job_id},
    )
    assert active_resp.status_code == 200
    active_data = active_resp.json()
    assert active_data["pdf_ready"] is True
    assert active_data["active_job"]["pdf_url"] == f"/api/resume/tailor/{job_id}"

    # Download PDF using sr_ext_ token + chrome-extension:// origin
    pdf_resp = await client.get(
        f"/api/resume/tailor/{job_id}",
        headers={
            "Authorization": f"Bearer {ext_token}",
            "Origin": ext_origin,
        },
    )
    assert pdf_resp.status_code == 200
    assert pdf_resp.headers.get("content-type") == "application/pdf"
    assert pdf_resp.content.startswith(b"%PDF-")
    assert pdf_resp.headers.get("access-control-allow-origin") == ext_origin

    # OPTIONS preflight from chrome-extension:// succeeds on extension-accessible routes
    for path in ("/api/extension/bundle", f"/api/resume/tailor/{job_id}"):
        opt_resp = await client.options(path, headers={"Origin": ext_origin})
        assert opt_resp.status_code == 204
        assert opt_resp.headers.get("access-control-allow-origin") == ext_origin

    # OPTIONS preflight from chrome-extension:// does NOT grant CORS on /api/profile
    prof_opt = await client.options("/api/profile", headers={"Origin": ext_origin})
    assert "access-control-allow-origin" not in prof_opt.headers


@pytest.mark.asyncio
async def test_extension_security_and_desktop_loopback_matrix(client, db_session, monkeypatch):
    from datetime import timedelta
    from sqlalchemy import select
    from api.deps import hash_extension_token

    jwt_token = await _register_and_login(client, "sec_matrix@example.com")
    headers = {"Authorization": f"Bearer {jwt_token}"}

    # Expired pairing code (>60s old) -> 401
    pair_resp = await client.post("/api/extension/pair/code", headers=headers)
    assert pair_resp.status_code == 200
    expired_code = pair_resp.json()["code"]
    prof_res = await db_session.execute(select(Profile))
    prof = prof_res.scalars().first()
    assert prof is not None
    overrides = dict(prof.config_overrides or {})
    overrides["extension_pair_codes"] = [
        {
            "code_hash": hash_extension_token(expired_code),
            "expires_at": (datetime.now(timezone.utc) - timedelta(seconds=120)).isoformat(),
            "used_at": None,
        }
    ]
    prof.config_overrides = overrides
    await db_session.commit()

    exp_exch = await client.post("/api/extension/pair/exchange", json={"code": expired_code})
    assert exp_exch.status_code == 401

    # Create and revoke sr_ext_ token -> rejected on all extension-accessible routes
    tok_resp = await client.post("/api/extension/token", headers=headers)
    ext_token = tok_resp.json()["token"]
    ext_headers = {"Authorization": f"Bearer {ext_token}"}

    # While active, blocked on non-extension routes
    for method, path in (
        ("GET", "/api/profile"),
        ("GET", "/api/runs/latest"),
        ("GET", "/api/desktop/status"),
        ("GET", "/api/extension/status"),
        ("POST", "/api/extension/token"),
        ("POST", "/api/extension/pair/code"),
        ("GET", "/api/onboarding/status"),
        ("GET", "/api/jobs"),
    ):
        r = await client.request(method, path, headers=ext_headers)
        assert r.status_code in (401, 404), f"Expected 401/404 for {method} {path}, got {r.status_code}"
        if path != "/api/desktop/status":
            assert r.status_code == 401, f"Expected 401 for {method} {path}, got {r.status_code}"

    # Revoke and verify 401 on extension routes
    await client.delete("/api/extension/token", headers=headers)
    for method, path, body in (
        ("GET", "/api/extension/bundle", None),
        ("PUT", "/api/extension/qa", {"question": "Why?", "answer": "Because"}),
        ("POST", "/api/extension/mark-applied", {"company": "Acme", "title": "Eng"}),
        ("GET", "/api/resume/tailor/00000000-0000-0000-0000-000000000000", None),
        ("GET", "/api/applications", None),
    ):
        r = await client.request(method, path, headers=ext_headers, json=body)
        assert r.status_code == 401, f"Expected 401 for revoked {method} {path}, got {r.status_code}"

    # Desktop mode origin matrix
    monkeypatch.setattr("api.config.settings.signalrank_mode", "desktop")
    monkeypatch.setattr("api.main.is_desktop_mode", lambda: True)
    ext_origin = "chrome-extension://abcdefghijklmnop"

    # Allowed extension-accessible paths
    for method, path in (
        ("GET", "/api/extension/bundle"),
        ("GET", "/api/applications"),
    ):
        r = await client.request(
            method, path, headers={**headers, "Origin": ext_origin}
        )
        assert r.status_code == 200
        assert r.headers.get("access-control-allow-origin") == ext_origin

    # Rejected on non-extension routes
    for path in ("/api/profile", "/api/desktop/status"):
        r = await client.get(path, headers={**headers, "Origin": ext_origin})
        assert r.status_code == 403, f"Expected 403 for {path} with ext origin, got {r.status_code}"

    # Evil / malformed origins rejected
    for bad_origin in ("https://evil.example", "chrome-extension://bad!origin"):
        r = await client.get(
            "/api/extension/bundle",
            headers={**headers, "Origin": bad_origin},
        )
        assert r.status_code == 403, f"Expected 403 for {bad_origin}, got {r.status_code}"


@pytest.mark.asyncio
async def test_extension_sensitive_qa_matrix_and_edge_cases(client, db_session):
    jwt_token = await _register_and_login(client, "edge_cases@example.com")
    headers = {"Authorization": f"Bearer {jwt_token}"}

    sensitive_questions = [
        "What is your gender?",
        "Legal sex",
        "What is your race?",
        "Ethnicity",
        "Are you Hispanic or Latino?",
        "What is your caste?",
        "Religion",
        "Disability status",
        "Are you a protected veteran?",
        "Preferred pronouns",
        "Date of birth",
        "SSN",
        "Aadhaar number",
        "PAN card number",
        "Passport number",
        "Driver license number",
        "Bank account and IFSC",
        "Account password",
        "Enter OTP",
        "Solve CAPTCHA",
        "Do you give consent?",
        "Accept terms and conditions",
        "Accept privacy policy",
        "Electronic signature",
        "Criminal history",
        "Background check authorization",
    ]
    for q in sensitive_questions:
        r = await client.put(
            "/api/extension/qa",
            headers=headers,
            json={"question": q, "answer": "test"},
        )
        assert r.status_code == 422, f"Expected 422 for sensitive question: {q}"

    # Upsert duplicate question text without id -> updates cleanly, no duplicate
    q1 = await client.put(
        "/api/extension/qa",
        headers=headers,
        json={"question": "Why SignalRank?", "answer": "First answer"},
    )
    assert q1.status_code == 200
    qa_id = q1.json()["item"]["id"]

    q2 = await client.put(
        "/api/extension/qa",
        headers=headers,
        json={"question": "  why signalrank? ", "answer": "Updated answer"},
    )
    assert q2.status_code == 200
    assert len(q2.json()["qa_bank"]) == 1
    assert q2.json()["qa_bank"][0]["id"] == qa_id
    assert q2.json()["qa_bank"][0]["answer"] == "Updated answer"

    # Active job without resume -> pdf_ready False, 200
    import uuid

    job_id = str(uuid.uuid4())
    db_session.add(
        JobRaw(
            id=job_id,
            site="lever",
            title="Platform Engineer",
            company="Beta Inc",
            job_url="https://jobs.lever.co/beta/12345",
            description="Platform engineering.",
        )
    )
    await db_session.commit()

    aj = await client.post(
        "/api/extension/active-job",
        headers=headers,
        json={"job_id": job_id},
    )
    assert aj.status_code == 200
    assert aj.json()["pdf_ready"] is False

    # PATCH /api/profile with deep_search, target_roles, preferred_locations, config_overrides preserves extension keys
    p_resp = await client.patch(
        "/api/profile",
        headers=headers,
        json={
            "deep_search": True,
            "target_roles": ["Backend Engineer"],
            "preferred_locations": ["Bengaluru"],
            "config_overrides": {"scraping": {"hours_old": 360}},
        },
    )
    assert p_resp.status_code == 200
    bundle = (await client.get("/api/extension/bundle", headers=headers)).json()
    assert len(bundle["qa_bank"]) == 1
    assert bundle["active_job"]["job_id"] == job_id
