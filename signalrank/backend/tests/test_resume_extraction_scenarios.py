"""Comprehensive multi-scenario tests for resume normalization, parsing, YOE, and onboarding."""

from llm.onboarding import generate_onboarding_questions
from llm.resume_parser import (
    ResumeParseResult,
    _computed_years,
    _heuristic_parse,
    _merge_with_fallback,
    _validate_extraction,
    normalize_resume_text,
)


def test_normalize_resume_text_preserves_camelcase_and_hyphens():
    raw = (
        "SeniorTestEngineer|AcmeCorp(InsuranceDomain)Aug2022–Present\n"
        "Built AI-driven end-to-end tests with LangChain, TypeScript, WebDriver, "
        "DeepEval, FastAPI, PostgreSQL, PyTorch, GraphQL, and Next.js.\n"
        "Reduced regression time by approxi-\nmately 40%."
    )
    cleaned = normalize_resume_text(raw)
    assert " | " in cleaned
    assert "AcmeCorp (InsuranceDomain) Aug 2022 – Present" in cleaned
    assert "approximately" in cleaned
    for token in (
        "AI-driven",
        "end-to-end",
        "LangChain",
        "TypeScript",
        "WebDriver",
        "DeepEval",
        "FastAPI",
        "PostgreSQL",
        "PyTorch",
        "GraphQL",
        "Next.js",
    ):
        assert token in cleaned


def test_latex_pipe_delimited_three_role_synthetic_resume():
    resume = """
    EXPERIENCE
    Senior QA Engineer | FinTech Labs (Payments)   Aug 2022 – Present
    - Built Playwright and DeepEval test suites with Python and FastAPI.
    Quality Engineer | CloudScale Inc   Jan 2021 – Aug 2022
    - Automated API testing with Postman and Jenkins.
    Associate Engineer | DataSystems Ltd   Nov 2017 – Jan 2021
    - Maintained Selenium WebDriver regression suites.
    """
    parsed = _heuristic_parse(resume)
    assert len(parsed.experiences) == 3
    assert parsed.experiences[0]["company"] == "FinTech Labs (Payments)"
    assert "Aug" not in parsed.experiences[0]["company"]
    assert parsed.computed_years_of_experience is not None
    assert parsed.computed_years_of_experience >= 8
    assert parsed.years_of_experience == parsed.computed_years_of_experience


def test_standard_two_line_and_dash_delimited_roles():
    resume = """
    EXPERIENCE
    Staff Backend Engineer — Horizon AI
    01/2021 - 08/2022
    - Designed PostgreSQL and GraphQL services.

    Software Engineer
    Vertex Systems
    2017 - 2021
    - Built TypeScript and Next.js web apps.
    """
    parsed = _heuristic_parse(resume)
    assert len(parsed.experiences) == 2
    assert parsed.experiences[0]["title"] == "Staff Backend Engineer"
    assert parsed.experiences[0]["company"] == "Horizon AI"
    assert parsed.experiences[1]["title"] == "Software Engineer"
    assert parsed.experiences[1]["company"] == "Vertex Systems"


def test_overlapping_roles_use_merged_intervals():
    experiences = [
        {"title": "Role A", "company": "Co A", "start_date": "Jan 2020", "end_date": "Dec 2022"},
        {"title": "Role B", "company": "Co B", "start_date": "Jan 2021", "end_date": "Dec 2022"},
    ]
    # 2020-01 to 2022-12 is 36 months = 3 years (not 3 + 2 = 5 years)
    assert _computed_years(experiences) == 3


def test_certifications_separated_from_education():
    data = {
        "skills": ["Python", "FastAPI"],
        "education": ["B.S. in Computer Science, State University"],
        "certifications": ["AWS Certified Solutions Architect", "DeepLearning.AI Track"],
        "recent_titles": ["Backend Engineer"],
        "experiences": [],
        "intent_suggestions": {"role_aliases": ["Platform Engineer"], "seniority_band": "mid"},
    }
    validated = _validate_extraction(data, "Python FastAPI")
    assert validated.education == ["B.S. in Computer Science, State University"]
    assert validated.certifications == [
        "AWS Certified Solutions Architect",
        "DeepLearning.AI Track",
    ]
    merged = _merge_with_fallback(validated, ResumeParseResult())
    assert merged.certifications == validated.certifications


def test_onboarding_question_grammar_guards():
    # None YOE -> no "your of experience"
    q_none = generate_onboarding_questions(
        ResumeParseResult(skills=["Python"], recent_titles=["Developer"], years_of_experience=None)
    )[0]
    assert "your of experience" not in q_none["text"]
    assert "I see your experience with Python" in q_none["text"]

    # 0 YOE (fresh grad)
    q_zero = generate_onboarding_questions(
        ResumeParseResult(skills=["Python"], recent_titles=["Intern"], years_of_experience=0)
    )[0]
    assert "starting out with Python" in q_zero["text"]

    # 1 YOE (singular)
    q_one = generate_onboarding_questions(
        ResumeParseResult(skills=["Python"], recent_titles=["Junior Dev"], years_of_experience=1)
    )[0]
    assert "1 year of experience" in q_one["text"]

    # >1 YOE (plural)
    q_many = generate_onboarding_questions(
        ResumeParseResult(skills=["Python"], recent_titles=["Senior Dev"], years_of_experience=5)
    )[0]
    assert "5 years of experience" in q_many["text"]


def test_onboarding_merges_and_deduplicates_role_aliases():
    profile = ResumeParseResult(
        skills=["Python", "LangChain"],
        recent_titles=["Senior QA Engineer", "Associate Consultant"],
        years_of_experience=7,
        intent_suggestions={
            "role_aliases": ["AI Quality Engineer", "Senior QA Engineer", "Senior SDET"]
        },
    )
    q0 = generate_onboarding_questions(profile)[0]
    assert q0["options"] == [
        "AI Quality Engineer",
        "Senior QA Engineer",
        "Senior SDET",
        "Associate Consultant",
    ]


def test_experience_parser_stops_at_education_and_offline_parse_populates_all_fields():
    resume = """
    Summary
    9+ years of experience in QA automation and Agentic AI.

    EXPERIENCE
    Senior Test Engineer – Automation | FinTech Corp   Aug 2022 – Present
    - Built Playwright, Selenium WebDriver, Python, LangChain, and RAGAS suites.
    Senior Quality Engineer | CloudScale   Jan 2021 – Aug 2022
    - Automated API tests with TypeScript and FastAPI.
    Associate Consultant | DataSystems   Nov 2017 – Jan 2021
    - Built Java regression suites.

    EDUCATION
    Bachelor of Engineering in Computer Science (Distinction) | State University   Jun 2013 – Jun 2017

    CERTIFICATIONS
    AI Engineer Core Track
    AWS Certified Cloud Practitioner
    """
    parsed = _heuristic_parse(resume)
    assert len(parsed.experiences) == 3
    assert parsed.years_of_experience == 9
    assert parsed.skills
    assert parsed.education == ["Bachelor of Engineering in Computer Science (Distinction) | State University Jun 2013 – Jun 2017"]
    assert parsed.certifications == ["AI Engineer Core Track", "AWS Certified Cloud Practitioner"]
    assert "AI Quality Engineer" in parsed.intent_suggestions.get("role_aliases", [])
    q0 = generate_onboarding_questions(parsed)[0]
    assert "AI Quality Engineer" in q0["options"]

