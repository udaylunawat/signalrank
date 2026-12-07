from io import BytesIO

import pytest
from api.deps_llm import get_llm_client
from api.main import app
from api.models import JobRaw, Profile, TailoredResume
from pypdf import PdfReader
from sqlalchemy import select


class FakeLLM:
    last_error = None

    def __init__(self):
        self.calls = []

    async def llm_json(self, **kwargs):
        self.calls.append(("json", kwargs))
        return {
            "name": "Priya Sharma",
            "email": "priya@example.com",
            "phone": "+91 90000 00000",
            "location": "Pune",
            "homepage": "",
            "linkedin": "priya-sharma",
            "github": "",
            "position": "Clinical Educator",
            "summary": "Pediatric nurse with eight years of patient-care experience.",
            "skills": ["Patient education", "Clinical training"],
            "experiences": [
                {
                    "title": "Pediatric Nurse",
                    "company": "City Hospital",
                    "location": "Pune",
                    "dates": "2018-present",
                    "tech": "",
                    "bullets": ["Trained 40 nurses on updated care protocols."],
                }
            ],
            "projects": [],
            "education": [
                {
                    "degree": "BSc Nursing",
                    "institution": "Health University",
                    "year": "2018",
                }
            ],
        }

    async def llm_text(self, system_prompt, user_message, **kwargs):
        self.calls.append(("text", {"system": system_prompt, "user": user_message}))
        return (
            "SUBJECT: Clinical Educator - pediatric training experience\n"
            "BODY:\n"
            "Hi Hiring team,\n\n"
            "I applied for the Clinical Educator role at HealthCo. In my current "
            "pediatric nursing role, I trained 40 nurses on updated care protocols.\n\n"
            "I would welcome a brief conversation if that experience is useful."
        )


@pytest.fixture
async def auth_token(client):
    await client.post(
        "/api/auth/register", json={"email": "tailor@test.com", "password": "pass"}
    )
    r = await client.post(
        "/api/auth/login", json={"email": "tailor@test.com", "password": "pass"}
    )
    return r.json()["access_token"]


async def test_list_templates(client, auth_token):
    r = await client.get(
        "/api/resume/templates", headers={"Authorization": f"Bearer {auth_token}"}
    )
    assert r.status_code == 200
    assert "templates" in r.json()
    assert "classic" in r.json()["templates"]


async def add_profile_and_job(client, auth_token, db):
    profile_response = await client.get(
        "/api/profile", headers={"Authorization": f"Bearer {auth_token}"}
    )
    user_id = profile_response.json()["user_id"]
    profile_result = await db.execute(select(Profile).where(Profile.user_id == user_id))
    profile = profile_result.scalar_one()
    profile.resume_text = (
        "Priya Sharma\nPediatric Nurse\nTrained 40 nurses on updated care protocols."
    )
    job = JobRaw(
        title="Clinical Educator",
        company="HealthCo",
        description="Train clinical teams and develop patient education programs.",
        job_url="https://jobs.example.com/clinical-educator",
    )
    db.add(job)
    await db.commit()
    return job


async def test_tailor_no_resume_returns_404(client, auth_token):
    r = await client.post(
        "/api/resume/tailor",
        json={"job_id": "00000000-0000-0000-0000-000000000000", "template": "classic"},
        headers={"Authorization": f"Bearer {auth_token}"},
    )
    assert r.status_code == 404


async def test_tailor_invalid_template(client, auth_token, monkeypatch):
    import llm.resume_parser as rp
    from llm.resume_parser import ResumeParseResult

    async def mock_parse(text, llm_client):
        return ResumeParseResult(skills=["python"], years_of_experience=2)

    monkeypatch.setattr(rp, "parse_resume", mock_parse)

    await client.post(
        "/api/onboarding/resume",
        files={"file": ("r.txt", b"Python dev", "text/plain")},
        headers={"Authorization": f"Bearer {auth_token}"},
    )

    r = await client.post(
        "/api/resume/tailor",
        json={
            "job_id": "00000000-0000-0000-0000-000000000000",
            "template": "badtemplate",
        },
        headers={"Authorization": f"Bearer {auth_token}"},
    )
    assert r.status_code == 422


async def test_tailor_download_and_email_are_role_agnostic(client, auth_token, db):
    job = await add_profile_and_job(client, auth_token, db)
    fake_llm = FakeLLM()
    app.dependency_overrides[get_llm_client] = lambda: fake_llm
    headers = {"Authorization": f"Bearer {auth_token}"}

    tailored = await client.post(
        "/api/resume/tailor",
        json={"job_id": job.id, "template": "modern"},
        headers=headers,
    )
    regenerated = await client.post(
        "/api/resume/tailor",
        json={"job_id": job.id, "template": "minimal"},
        headers=headers,
    )
    downloaded = await client.get(f"/api/resume/tailor/{job.id}", headers=headers)
    email = await client.post(
        "/api/resume/email",
        json={"job_id": job.id, "recipient_name": "Hiring team"},
        headers=headers,
    )

    assert tailored.status_code == 200
    assert tailored.json()["pdf_available"] is True
    assert regenerated.status_code == 200
    saved = await db.execute(
        select(TailoredResume).where(TailoredResume.job_id == job.id)
    )
    drafts = saved.scalars().all()
    assert len(drafts) == 1
    assert drafts[0].template == "minimal"
    json_call = next(call for call in fake_llm.calls if call[0] == "json")
    assert json_call[1]["response_schema"]["additionalProperties"] is False
    assert downloaded.status_code == 200
    assert downloaded.content.startswith(b"%PDF")
    assert (
        "priya_sharma_healthco_clinical_educator.pdf"
        in downloaded.headers["content-disposition"]
    )
    reader = PdfReader(BytesIO(downloaded.content))
    text = "\n".join(page.extract_text() or "" for page in reader.pages)
    assert "Priya Sharma" in text
    assert "Pediatric Nurse" in text
    assert email.status_code == 200
    assert "Clinical Educator" in email.json()["subject"]
    assert "trained 40 nurses" in email.json()["body"]
    assert any(
        "Pediatric Nurse" in call[1]["user"]
        for call in fake_llm.calls
        if call[0] == "text"
    )


async def test_tailor_reports_openrouter_failure(client, auth_token, db):
    job = await add_profile_and_job(client, auth_token, db)

    class FailedLLM(FakeLLM):
        async def llm_json(self, **kwargs):
            return {"_error": "auth_failed", "_details": "API key rejected"}

    app.dependency_overrides[get_llm_client] = lambda: FailedLLM()
    response = await client.post(
        "/api/resume/tailor",
        json={"job_id": job.id, "template": "classic"},
        headers={"Authorization": f"Bearer {auth_token}"},
    )

    assert response.status_code == 503
    assert "API key rejected" in response.json()["detail"]


# --- Unit tests for groundedness, templates, and offline fallback ---

SOURCE_RESUME = """Aarav Mehta
aarav.mehta@example.com | +91 98765 43210 | Bengaluru, India

Summary
Senior SDET and AI Quality Engineer with 6+ years building test automation frameworks using Selenium WebDriver, Playwright, LangChain, RAGAS, and DeepEval.

Technical Skills
Automation: Selenium WebDriver, Playwright, Page Object Model, Cucumber BDD
AI Evaluation: LangChain, RAGAS, DeepEval
Languages: Python, Java

Experience
Lead QA Engineer | Acme AI | 2022 - Present
- Built Playwright and Selenium WebDriver regression suites cutting release time by 40%.
- Evaluated RAG pipelines using RAGAS and DeepEval.

Leadership & Recognition
- Mentored 6 QA engineers on automation best practices.
- Won Engineering Excellence Award 2024.

Certifications & Training
- ISTQB Certified Tester Foundation Level
- AWS Certified Cloud Practitioner

Education
B.Tech in Computer Science, VTU, 2018
"""


def test_groundedness_filter_strips_hallucinated_jd_skills():
    from llm.resume_tailor import TailoredContent, sanitize_tailored_content

    content = TailoredContent(
        name="Aarav Mehta",
        skill_groups=[
            {
                "category": "Tools",
                "items": [
                    "Selenium WebDriver",
                    "Playwright",
                    "Maven",
                    "Gradle",
                    "GitHub Actions",
                    "TestRail",
                ],
            },
            {
                "category": "AI",
                "items": ["LangChain", "RAGAS", "DeepEval"],
            },
        ],
        experiences=[
            {
                "title": "Lead QA Engineer",
                "company": "Acme AI",
                "dates": "2022 - Present",
                "location": "Bengaluru",
                "tech": "Playwright, Maven, Selenium WebDriver, TestRail",
                "bullets": [{"lead_in": "Automation", "text": "Built Playwright suites."}],
            }
        ],
    )
    sanitized = sanitize_tailored_content(content, SOURCE_RESUME)
    all_skills = [item for grp in sanitized.skill_groups for item in grp["items"]]
    for authentic in ("Selenium WebDriver", "Playwright", "LangChain", "RAGAS", "DeepEval"):
        assert authentic in all_skills
    for hallucinated in ("Maven", "Gradle", "GitHub Actions", "TestRail"):
        assert hallucinated not in all_skills
        assert hallucinated not in sanitized.experiences[0]["tech"]


def test_preserves_certifications_leadership_and_education():
    from llm.resume_tailor import TailoredContent, sanitize_tailored_content

    content = TailoredContent(name="Aarav Mehta", summary="Senior SDET")
    sanitized = sanitize_tailored_content(content, SOURCE_RESUME)
    assert any("ISTQB" in c for c in sanitized.certifications)
    assert any("Mentored" in l for l in sanitized.leadership)
    assert any("B.Tech" in e["degree"] for e in sanitized.education)


@pytest.mark.parametrize("template", ["classic", "modern", "minimal"])
def test_all_templates_compile_valid_one_page_pdf(template):
    import pymupdf
    from llm.resume_tailor import TailoredContent, compile_pdf

    content = TailoredContent(
        name="Aarav Mehta",
        headline="Senior SDET & AI Quality Engineer",
        email="aarav.mehta@example.com",
        phone="+91 98765 43210",
        location="Bengaluru, India",
        summary="Senior SDET with **6+ years** building **Playwright** and **RAGAS** pipelines.",
        skill_groups=[
            {"category": "Automation", "items": ["Selenium WebDriver", "Playwright"]},
            {"category": "AI Evaluation", "items": ["LangChain", "RAGAS", "DeepEval"]},
        ],
        experiences=[
            {
                "title": "Lead QA Engineer",
                "company": "Acme AI",
                "dates": "2022 - Present",
                "location": "Bengaluru",
                "tech": "Playwright, LangChain, RAGAS",
                "bullets": [
                    {"lead_in": "Automation", "text": "Cut release time by **40%**."},
                    {"lead_in": "AI Quality", "text": "Evaluated RAG pipelines with DeepEval."},
                ],
            }
        ],
        projects=[
            {
                "name": "EvalKit",
                "url": "github.com/aarav/evalkit",
                "description": "Open-source RAG evaluation harness.",
            }
        ],
        leadership=["Mentored 6 QA engineers on automation best practices."],
        certifications=["ISTQB Certified Tester Foundation Level"],
        education=[
            {
                "degree": "B.Tech in Computer Science",
                "institution": "VTU",
                "dates": "2018",
                "location": "Bengaluru",
            }
        ],
    )
    pdf_bytes = compile_pdf(content, template=template)
    assert pdf_bytes.startswith(b"%PDF-")

    doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
    assert doc.page_count == 1
    text = doc[0].get_text("text")
    doc.close()

    assert "Aarav Mehta" in text
    assert "Automation" in text
    assert "2022 - Present" in text
    for line in text.splitlines():
        assert not line.lstrip().startswith("- ")


def test_offline_fallback_tailor_produces_grounded_one_page_pdf():
    import pymupdf
    from llm.resume_tailor import compile_pdf, fallback_tailor_resume

    content = fallback_tailor_resume(
        resume_text=SOURCE_RESUME,
        job_title="AI Quality Engineer",
        job_description="Looking for Playwright, RAGAS, DeepEval, and Python.",
    )
    assert content.name == "Aarav Mehta"
    assert content.skill_groups
    assert content.certifications
    assert content.leadership
    assert content.education

    pdf_bytes = compile_pdf(content, template="classic")
    assert pdf_bytes.startswith(b"%PDF-")
    doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
    assert doc.page_count == 1
    doc.close()


def test_giant_three_page_resume_trims_to_one_page():
    import pymupdf
    from llm.resume_tailor import TailoredContent, compile_pdf

    many_bullets = [
        {
            "lead_in": f"Initiative {i}",
            "text": (
                f"Designed and scaled automated testing pipeline #{i} across distributed "
                "microservices, reducing regression cycle time by 35% and improving coverage."
            ),
        }
        for i in range(1, 22)
    ]
    content = TailoredContent(
        name="Aarav Mehta",
        headline="Principal SDET & AI Quality Architect",
        email="aarav.mehta@example.com",
        phone="+91 98765 43210",
        location="Bengaluru, India",
        summary=" ".join(["Experienced quality engineering leader."] * 12),
        skill_groups=[
            {"category": "Automation", "items": ["Playwright", "Selenium WebDriver", "Cypress"]},
            {"category": "AI Evaluation", "items": ["LangChain", "RAGAS", "DeepEval"]},
        ],
        experiences=[
            {
                "title": "Principal QA Architect",
                "company": "Acme AI",
                "dates": "2022 - Present",
                "location": "Bengaluru",
                "tech": "Playwright, LangChain, RAGAS",
                "bullets": many_bullets[:10],
            },
            {
                "title": "Senior SDET",
                "company": "Beta Systems",
                "dates": "2019 - 2022",
                "location": "Pune",
                "tech": "Selenium WebDriver, Java, Python",
                "bullets": many_bullets[10:],
            },
        ],
        leadership=["Mentored 12 engineers.", "Speaker at QA Conf 2024."],
        certifications=["ISTQB Certified", "AWS Cloud Practitioner"],
        education=[{"degree": "B.Tech CS", "institution": "VTU", "dates": "2018", "location": "Bengaluru"}],
    )
    pdf_bytes = compile_pdf(content, template="classic")
    doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
    assert doc.page_count == 1
    doc.close()


def test_deterministic_tailor_and_compile_is_fast():
    import time
    import pymupdf
    from llm.resume_tailor import compile_pdf, fallback_tailor_resume

    t0 = time.perf_counter()
    content = fallback_tailor_resume(
        resume_text=SOURCE_RESUME,
        job_title="AI Quality Engineer",
        job_description="Looking for Playwright, RAGAS, DeepEval, and Python.",
    )
    pdf_bytes = compile_pdf(content, template="modern")
    elapsed = time.perf_counter() - t0

    assert elapsed < 1.0
    doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
    assert doc.page_count == 1
    doc.close()


REALISTIC_MULTI_ROLE_RESUME = """Nikita Sharma
nikita.sharma@example.com | +91 99887 76655 | Pune, India

Summary
Senior SDET with 7+ years of experience building AI-powered test automation and selective regression engines that reduced regression execution by approximately 90%.
Experienced in quality strategy, shift-left testing, team leadership, and client-facing delivery.

Professional Experience
Senior Test Engineer – Automation | Mphasis (Insurance Domain) Aug 2022 – Present
TECH: Playwright, Python, LangChain, RAGAS, DeepEval
• AI-Powered QA Platform: Built autonomous test generation reducing regression time by 90%.
• Quality Strategy: Led shift-left API & UI automation across 4 squads.

Senior Quality Engineer | LTM Jan 2020 – Jul 2022
TECH: Selenium WebDriver, Java, Cucumber BDD
• Framework Architecture: Designed Page Object Model suite with 35% faster execution.

Associate Consultant | Atos Syntel Jun 2018 – Dec 2019
TECH: Selenium WebDriver, REST APIs
• Regression Suite: Automated 250+ end-to-end test cases.

Technical Skills
Automation: Playwright, Selenium WebDriver, Page Object Model, Cucumber BDD
AI Evaluation: LangChain, RAGAS, DeepEval
Languages: Python, Java

Leadership & Recognition
• Mentorship: Guided 7+ QA engineers on automation best practices.
• Academic Recognition: Selected for fast-track leadership cohort.

Certifications & Training
• AI Engineer Core Track (Ed Donner)
• ISTQB Certified Tester Foundation Level

Education
B.E. in Computer Engineering, Pune University, 2018
"""


@pytest.mark.parametrize("template", ["classic", "modern", "minimal"])
def test_multi_role_section_isolation_and_full_extraction(template):
    import pymupdf
    from llm.resume_tailor import compile_pdf, fallback_tailor_resume

    content = fallback_tailor_resume(
        resume_text=REALISTIC_MULTI_ROLE_RESUME,
        job_title="Senior SDET / QA Engineer",
        job_description="Playwright, Python, LangChain, RAGAS, DeepEval",
    )

    # All 3 roles extracted
    assert len(content.experiences) == 3
    companies = [e["company"] for e in content.experiences]
    assert any("Mphasis" in c for c in companies)
    assert any("LTM" in c for c in companies)
    assert any("Atos Syntel" in c for c in companies)

    # Summary complete (ends with period, not truncated mid-sentence)
    assert content.summary.endswith("client-facing delivery.")

    # No cross-section bleeding
    skill_cats = [g["category"].lower() for g in content.skill_groups]
    assert not any("leadership" in c or "certification" in c for c in skill_cats)
    assert not any("istqb" in l.lower() or "ed donner" in l.lower() for l in content.leadership)

    pdf_bytes = compile_pdf(content, template=template)
    doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
    assert doc.page_count == 1
    text = doc[0].get_text("text")
    doc.close()

    normalized_text = " ".join(text.split())
    for expected in ("Mphasis", "LTM", "Atos Syntel", "client-facing delivery."):
        assert expected in normalized_text
