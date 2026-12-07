"""Resume tailoring, factual groundedness guard, and PDF compilation."""

from __future__ import annotations

import logging
import re
from dataclasses import dataclass, field
from typing import Any

from llm.openrouter import OpenRouterClient
from llm.resume_templates import render_resume_pdf

logger = logging.getLogger(__name__)

VALID_TEMPLATES = {"classic", "modern", "minimal"}

SYSTEM_PROMPT = """You are a factual resume tailoring expert.
Given a candidate's source RESUME and a target JOB DESCRIPTION, tailor the resume by reordering and emphasizing the most relevant authentic facts.

STRICT GROUNDEDNESS RULES:
- EVERY skill, tool, framework, language, employer, title, date, metric, certification, and leadership item MUST come truthfully from the source RESUME.
- NEVER copy unverified tools or frameworks from the JOB DESCRIPTION (e.g., never invent Maven, Gradle, GitHub Actions, TestRail, Kubernetes, etc. if they are not in the source RESUME).
- FORBIDDEN: generic AI filler bullets (e.g., "Collaborated with developers...", "Participated in Agile ceremonies and delivered projects within deadlines").
- PRESERVE the candidate's real differentiators: categorized technical skills, quantified achievements, certifications, leadership & recognition, and education.
- Only include projects if they are genuinely distinct from experience bullets; otherwise leave projects as [].
- Return JSON only matching the provided schema.
"""

RESUME_SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "required": [
        "name",
        "headline",
        "email",
        "phone",
        "location",
        "links",
        "summary",
        "skill_groups",
        "experiences",
        "projects",
        "leadership",
        "certifications",
        "education",
    ],
    "properties": {
        **{
            key: {"type": "string"}
            for key in ("name", "headline", "email", "phone", "location", "summary")
        },
        "links": {"type": "array", "items": {"type": "string"}},
        "skill_groups": {
            "type": "array",
            "items": {
                "type": "object",
                "additionalProperties": False,
                "required": ["category", "items"],
                "properties": {
                    "category": {"type": "string"},
                    "items": {"type": "array", "items": {"type": "string"}},
                },
            },
        },
        "experiences": {
            "type": "array",
            "items": {
                "type": "object",
                "additionalProperties": False,
                "required": ["title", "company", "dates", "location", "tech", "bullets"],
                "properties": {
                    **{
                        key: {"type": "string"}
                        for key in ("title", "company", "dates", "location", "tech")
                    },
                    "bullets": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "additionalProperties": False,
                            "required": ["lead_in", "text"],
                            "properties": {
                                "lead_in": {"type": "string"},
                                "text": {"type": "string"},
                            },
                        },
                    },
                },
            },
        },
        "projects": {
            "type": "array",
            "items": {
                "type": "object",
                "additionalProperties": False,
                "required": ["name", "url", "description"],
                "properties": {
                    key: {"type": "string"} for key in ("name", "url", "description")
                },
            },
        },
        "leadership": {"type": "array", "items": {"type": "string"}},
        "certifications": {"type": "array", "items": {"type": "string"}},
        "education": {
            "type": "array",
            "items": {
                "type": "object",
                "additionalProperties": False,
                "required": ["degree", "institution", "dates", "location"],
                "properties": {
                    key: {"type": "string"}
                    for key in ("degree", "institution", "dates", "location")
                },
            },
        },
    },
}

_SKILL_SYNONYMS: dict[str, list[str]] = {
    "pom": ["page object model", "pom"],
    "page object model": ["page object model", "pom"],
    "bdd": ["cucumber bdd", "bdd", "behavior-driven", "behaviour-driven"],
    "cucumber bdd": ["cucumber", "bdd"],
    "rest apis": ["rest", "rest services", "api testing", "restful"],
    "rest": ["rest apis", "restful", "rest services"],
    "ci/cd": ["ci/cd", "continuous integration", "jenkins", "gitlab ci"],
    "rag": ["retrieval-augmented generation", "rag"],
}


class ResumeTailorError(RuntimeError):
    pass


class ResumeRenderError(RuntimeError):
    pass


@dataclass
class TailoredContent:
    name: str = ""
    headline: str = ""
    position: str = ""
    email: str = ""
    phone: str = ""
    location: str = ""
    homepage: str = ""
    linkedin: str = ""
    github: str = ""
    links: list[str] = field(default_factory=list)
    summary: str = ""
    skill_groups: list[dict[str, Any]] = field(default_factory=list)
    skills: list[str] = field(default_factory=list)
    experiences: list[dict[str, Any]] = field(default_factory=list)
    projects: list[dict[str, Any]] = field(default_factory=list)
    leadership: list[str] = field(default_factory=list)
    certifications: list[str] = field(default_factory=list)
    education: list[dict[str, Any]] = field(default_factory=list)

    def __post_init__(self) -> None:
        if not self.headline and self.position:
            self.headline = self.position
        elif not self.position and self.headline:
            self.position = self.headline

        if not self.skill_groups and self.skills:
            self.skill_groups = [{"category": "Skills", "items": list(self.skills)}]
        elif self.skill_groups and not self.skills:
            self.skills = [
                item for grp in self.skill_groups for item in grp.get("items", [])
            ]

        self.experiences = [_normalize_experience(exp) for exp in self.experiences]
        self.education = [_normalize_education(edu) for edu in self.education]


def _string(value: Any) -> str:
    return value.strip() if isinstance(value, str) else ""


def _string_list(value: Any) -> list[str]:
    if not isinstance(value, list):
        return []
    return [item.strip() for item in value if isinstance(item, str) and item.strip()]


def _normalize_bullet(bullet: Any) -> dict[str, str]:
    if isinstance(bullet, dict):
        lead_in = _string(bullet.get("lead_in")).rstrip(":")
        text = _string(bullet.get("text"))
        return {"lead_in": lead_in, "text": text}
    raw = _string(bullet)
    raw = re.sub(r"^[-\u2022*]\s+", "", raw)
    if ":" in raw and raw.index(":") <= 40:
        prefix, rest = raw.split(":", 1)
        if prefix and rest.strip():
            return {"lead_in": prefix.strip(), "text": rest.strip()}
    return {"lead_in": "", "text": raw}


def _normalize_experience(exp: Any) -> dict[str, Any]:
    if not isinstance(exp, dict):
        return {
            "title": "",
            "company": "",
            "dates": "",
            "location": "",
            "tech": "",
            "bullets": [],
        }
    bullets_raw = exp.get("bullets") or []
    bullets = [_normalize_bullet(b) for b in bullets_raw if b]
    bullets = [b for b in bullets if b["text"] or b["lead_in"]]
    return {
        "title": _string(exp.get("title")),
        "company": _string(exp.get("company")),
        "dates": _string(exp.get("dates")),
        "location": _string(exp.get("location")),
        "tech": _string(exp.get("tech")),
        "bullets": bullets,
    }


def _normalize_education(edu: Any) -> dict[str, str]:
    if isinstance(edu, str):
        return {"degree": edu.strip(), "institution": "", "dates": "", "location": ""}
    if not isinstance(edu, dict):
        return {"degree": "", "institution": "", "dates": "", "location": ""}
    dates = _string(edu.get("dates")) or _string(edu.get("year"))
    return {
        "degree": _string(edu.get("degree")),
        "institution": _string(edu.get("institution")),
        "dates": dates,
        "year": dates,
        "location": _string(edu.get("location")),
    }


def _parse_content(raw: dict[str, Any]) -> TailoredContent:
    raw_groups = raw.get("skill_groups")
    skill_groups: list[dict[str, Any]] = []
    if isinstance(raw_groups, list):
        for grp in raw_groups:
            if isinstance(grp, dict):
                cat = _string(grp.get("category")) or "Skills"
                items = _string_list(grp.get("items"))
                if items:
                    skill_groups.append({"category": cat, "items": items})

    return TailoredContent(
        name=_string(raw.get("name")),
        headline=_string(raw.get("headline")) or _string(raw.get("position")),
        position=_string(raw.get("position")) or _string(raw.get("headline")),
        email=_string(raw.get("email")),
        phone=_string(raw.get("phone")),
        location=_string(raw.get("location")),
        homepage=_string(raw.get("homepage")),
        linkedin=_string(raw.get("linkedin")),
        github=_string(raw.get("github")),
        links=_string_list(raw.get("links")),
        summary=_string(raw.get("summary")),
        skill_groups=skill_groups,
        skills=_string_list(raw.get("skills")),
        experiences=[
            _normalize_experience(e)
            for e in (raw.get("experiences") or [])
            if isinstance(e, dict)
        ],
        projects=[
            p for p in (raw.get("projects") or []) if isinstance(p, dict)
        ],
        leadership=_string_list(raw.get("leadership")),
        certifications=_string_list(raw.get("certifications")),
        education=[_normalize_education(e) for e in (raw.get("education") or [])],
    )


def _is_grounded_token(token: str, source_lower: str) -> bool:
    clean = token.strip().lower()
    if not clean:
        return False
    candidates = [clean, *_SKILL_SYNONYMS.get(clean, [])]
    for cand in candidates:
        if len(cand) <= 3:
            if re.search(rf"(?<![a-z0-9]){re.escape(cand)}(?![a-z0-9])", source_lower):
                return True
        elif cand in source_lower:
            return True
    return False


_SECTION_ALIASES: dict[str, tuple[str, ...]] = {
    "summary": ("summary", "profile", "professional summary", "career summary", "objective"),
    "experience": ("professional experience", "work experience", "experience", "employment history"),
    "skills": ("technical skills", "skills", "core competencies"),
    "projects": ("projects", "key projects"),
    "leadership": ("leadership & recognition", "leadership", "awards", "honors", "recognition"),
    "certifications": ("certifications & training", "certifications", "certification", "training"),
    "education": ("education", "academic background"),
}


def _match_section_header(line: str) -> str | None:
    clean = re.sub(r"[:\u2013\u2014-]+$", "", line.strip()).strip().lower()
    if not clean or len(clean.split()) > 5:
        return None
    for sec, aliases in _SECTION_ALIASES.items():
        if clean in aliases:
            return sec
    return None


def _split_sections(resume_text: str) -> dict[str, list[str]]:
    sections: dict[str, list[str]] = {k: [] for k in ("header", *_SECTION_ALIASES.keys())}
    current = "header"
    for raw_line in resume_text.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        sec = _match_section_header(line)
        if sec is not None:
            current = sec
            continue
        sections[current].append(line)
    return sections


def _extract_section_lines(resume_text: str, headings: tuple[str, ...]) -> list[str]:
    sections = _split_sections(resume_text)
    for sec, aliases in _SECTION_ALIASES.items():
        if any(h in aliases for h in headings):
            return [re.sub(r"^[-\u2022*]\s+", "", line) for line in sections[sec]]
    return []


def sanitize_tailored_content(
    content: TailoredContent, source_resume_text: str
) -> TailoredContent:
    """Strip ungrounded skills/tech and recover dropped certifications/leadership/education."""
    source_lower = source_resume_text.lower()

    # Filter skill_groups
    filtered_groups: list[dict[str, Any]] = []
    for grp in content.skill_groups:
        kept = [
            item for item in grp.get("items", []) if _is_grounded_token(item, source_lower)
        ]
        if kept:
            filtered_groups.append({"category": grp["category"], "items": kept})
    content.skill_groups = filtered_groups
    content.skills = [item for g in filtered_groups for item in g["items"]]

    # Filter tech in experiences
    for exp in content.experiences:
        tech_raw = exp.get("tech", "")
        if tech_raw:
            parts = [p.strip() for p in re.split(r"[,|]", tech_raw) if p.strip()]
            kept_tech = [p for p in parts if _is_grounded_token(p, source_lower)]
            exp["tech"] = ", ".join(kept_tech)

    # Deduplicate projects against experience bullets
    exp_texts = {
        b["text"].lower()
        for exp in content.experiences
        for b in exp.get("bullets", [])
        if b.get("text")
    }
    content.projects = [
        p
        for p in content.projects
        if _string(p.get("name"))
        and _string(p.get("description")).lower() not in exp_texts
    ]

    # Recover certifications / leadership / education if dropped
    if not content.certifications:
        content.certifications = _extract_section_lines(
            source_resume_text, ("certifications", "certifications & training", "certification")
        )
    if not content.leadership:
        content.leadership = _extract_section_lines(
            source_resume_text, ("leadership", "leadership & recognition", "awards")
        )
    if not content.education:
        edu_lines = _extract_section_lines(source_resume_text, ("education",))
        content.education = [_normalize_education(line) for line in edu_lines]

    return content


def _score_text(text: str, jd_tokens: set[str]) -> int:
    tokens = set(re.findall(r"[a-z0-9+#.]{2,}", text.lower()))
    return len(tokens & jd_tokens)


_DATE_RANGE_RE = re.compile(
    r"((?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+\d{4}|\d{4})\s*[-–—]\s*"
    r"(Present|Current|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+\d{4}|\d{4})",
    re.IGNORECASE,
)


_STANDALONE_LOC_RE = re.compile(
    r"^(?:Remote|Hybrid|On-?site|Pune|Mumbai|Bengaluru|Bangalore|Hyderabad|Delhi|"
    r"New Delhi|Noida|Gurugram|Gurgaon|Chennai|Kolkata|London|New York|San Francisco|"
    r"[A-Z][a-z]+,\s*(?:India|UK|USA|US|[A-Z]{2}))$",
    re.IGNORECASE,
)


def _clean_glued_text(text: str) -> str:
    text = re.sub(r"(?<=[A-Z])i(?=[A-Z])", "I", text)
    return re.sub(r",(?=[A-Za-z])", ", ", text)


def _parse_experiences(
    exp_lines: list[str], job_title: str, jd_tokens: set[str]
) -> list[dict[str, Any]]:
    experiences: list[dict[str, Any]] = []
    current_exp: dict[str, Any] | None = None

    for line in exp_lines:
        is_bullet = bool(re.match(r"^[-\u2022*]\s+", line))
        clean = _clean_glued_text(re.sub(r"^[-\u2022*]\s+", "", line).strip())
        if not clean:
            continue

        if not is_bullet and "|" in clean:
            if current_exp is not None:
                experiences.append(current_exp)
            date_match = _DATE_RANGE_RE.search(clean)
            dates = date_match.group(0).strip() if date_match else ""
            header_wo_dates = (
                clean[: date_match.start()].strip(" |,-") if date_match else clean
            )
            parts = [p.strip() for p in header_wo_dates.split("|") if p.strip()]
            current_exp = {
                "title": parts[0] if len(parts) > 0 else "",
                "company": parts[1] if len(parts) > 1 else "",
                "dates": dates or (parts[2] if len(parts) > 2 else ""),
                "location": parts[3] if len(parts) > 3 else "",
                "tech": "",
                "bullets": [],
            }
        elif not is_bullet and _DATE_RANGE_RE.fullmatch(clean) and current_exp is not None:
            current_exp["dates"] = clean
        elif not is_bullet and _STANDALONE_LOC_RE.fullmatch(clean) and current_exp is not None and not current_exp["location"]:
            current_exp["location"] = clean
        elif not is_bullet and clean.lower().startswith(("tech:", "focus:")) and current_exp is not None:
            val = clean.split(":", 1)[1].strip()
            current_exp["tech"] = f"{current_exp['tech']} | {val}" if current_exp["tech"] else val
        elif is_bullet or current_exp is None or not current_exp["bullets"]:
            if current_exp is None:
                current_exp = {
                    "title": job_title or "Experience",
                    "company": "",
                    "dates": "",
                    "location": "",
                    "tech": "",
                    "bullets": [],
                }
            current_exp["bullets"].append(clean)
        else:
            # Wrapped continuation line of the previous bullet
            current_exp["bullets"][-1] = f"{current_exp['bullets'][-1]} {clean}"

    if current_exp is not None:
        experiences.append(current_exp)

    for exp in experiences:
        raw_bullets = exp["bullets"]
        raw_bullets.sort(key=lambda b: _score_text(b, jd_tokens), reverse=True)
        exp["bullets"] = [_normalize_bullet(b) for b in raw_bullets]

    return experiences


def _parse_education(edu_lines: list[str]) -> list[dict[str, str]]:
    entries: list[dict[str, str]] = []
    for raw in edu_lines:
        clean = _clean_glued_text(re.sub(r"^[-\u2022*]\s+", "", raw).strip())
        if not clean:
            continue
        if entries and _DATE_RANGE_RE.fullmatch(clean):
            entries[-1]["dates"] = clean
            entries[-1]["year"] = clean
        elif (
            entries
            and not entries[-1]["location"]
            and (_STANDALONE_LOC_RE.fullmatch(clean) or (len(clean.split()) <= 2 and not re.search(r"\d", clean)))
        ):
            entries[-1]["location"] = clean
        else:
            entries.append(_normalize_education(clean))
    return entries


_TITLE_WORD_RE = re.compile(
    r"\b(?:engineer|developer|manager|architect|automation|specialist|consultant|analyst|lead|director|sdet|tester|scientist)\b",
    re.IGNORECASE,
)


def _extract_header_location(header_lines: list[str]) -> str:
    """Pick the candidate's real address/location from header lines, skipping job titles."""
    candidates: list[str] = []
    for hl in header_lines[1:6]:
        parts = [p.strip() for p in hl.split("|")] if "|" in hl else [hl.strip()]
        for p in parts:
            p = re.sub(r"^[\U0001F300-\U0001FAFF\s]+", "", p).strip()
            if not p or "@" in p or re.search(r"\d{4,}", p):
                continue
            if re.search(r"https?://|linkedin\.com|github\.com|\.com\b", p, re.IGNORECASE):
                continue
            if _TITLE_WORD_RE.search(p):
                continue
            candidates.append(p)
    for c in candidates:
        if "," in c or _STANDALONE_LOC_RE.fullmatch(c):
            return c
    return ""


def fallback_tailor_resume(
    resume_text: str,
    job_title: str,
    job_description: str,
) -> TailoredContent:
    """Deterministic offline resume tailoring without an LLM (< 50ms)."""
    sections = _split_sections(resume_text)
    header_lines = sections["header"]
    name = header_lines[0] if header_lines else "Candidate"
    email_match = re.search(r"[\w.+-]+@[\w-]+\.[\w.-]+", resume_text)
    phone_match = re.search(r"(\+?\d[\d\s\-()]{7,}\d)", resume_text)
    email = email_match.group(0) if email_match else ""
    phone = phone_match.group(1).strip() if phone_match else ""

    location = _extract_header_location(header_lines)

    jd_tokens = set(
        re.findall(r"[a-z0-9+#.]{2,}", f"{job_title} {job_description}".lower())
    )

    summary = " ".join(sections["summary"])

    skill_groups: list[dict[str, Any]] = []
    for sl in sections["skills"]:
        clean_sl = re.sub(r"^[-\u2022*]\s+", "", sl).strip()
        if ":" in clean_sl:
            cat, rest = clean_sl.split(":", 1)
            items = [i.strip() for i in re.split(r"[,|]", rest) if i.strip()]
            if items:
                skill_groups.append({"category": cat.strip(), "items": items})
        else:
            items = [i.strip() for i in re.split(r"[,|]", clean_sl) if i.strip()]
            if items:
                skill_groups.append({"category": "Skills", "items": items})
    skill_groups.sort(
        key=lambda g: _score_text(f"{g['category']} {' '.join(g['items'])}", jd_tokens),
        reverse=True,
    )

    experiences = _parse_experiences(sections["experience"], job_title, jd_tokens)
    certifications = [
        re.sub(r"^[-\u2022*]\s+", "", line) for line in sections["certifications"]
    ]
    leadership = [
        re.sub(r"^[-\u2022*]\s+", "", line) for line in sections["leadership"]
    ]
    education = _parse_education(sections["education"])

    return TailoredContent(
        name=name,
        headline=job_title,
        email=email,
        phone=phone,
        location=location,
        summary=summary,
        skill_groups=skill_groups,
        experiences=experiences,
        leadership=leadership,
        certifications=certifications,
        education=education,
    )


async def tailor_resume(
    resume_text: str,
    job_title: str,
    job_description: str,
    llm: OpenRouterClient | None,
    use_llm: bool = False,
) -> TailoredContent:
    if not use_llm or llm is None:
        return fallback_tailor_resume(resume_text, job_title, job_description)

    user_msg = (
        f"RESUME:\n{resume_text[:12000]}\n\n"
        f"JOB TITLE: {job_title}\n\n"
        f"JOB DESCRIPTION:\n{job_description[:5000]}"
    )
    raw = await llm.llm_json(
        system=SYSTEM_PROMPT,
        user=user_msg,
        max_tokens=3200,
        response_schema=RESUME_SCHEMA,
    )
    if raw.get("_error"):
        raise ResumeTailorError(
            str(raw.get("_details") or "OpenRouter returned no usable resume")
        )

    content = _parse_content(raw)
    if not content.name or not (
        content.summary or content.experiences or content.projects
    ):
        raise ResumeTailorError("OpenRouter returned an incomplete tailored resume")
    return sanitize_tailored_content(content, resume_text)


def compile_pdf(content: TailoredContent, template: str = "classic") -> bytes:
    if template not in VALID_TEMPLATES:
        raise ResumeRenderError(f"Unknown resume template: {template}")
    try:
        output = render_resume_pdf(content, template=template)
    except Exception as error:
        raise ResumeRenderError(
            f"Unable to render the tailored resume: {error}"
        ) from error

    if not output.startswith(b"%PDF"):
        raise ResumeRenderError("The resume renderer returned an invalid PDF")
    return output
