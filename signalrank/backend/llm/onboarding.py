from llm.resume_parser import ResumeParseResult

TIER_OPTIONS = [
    "S-tier (exceptional reputation)",
    "A-tier (strong reputation)",
    "B-tier (established reputation)",
    "C-tier (limited reputation evidence)",
    "Any company",
]

LOCATION_OPTIONS = [
    "Remote only",
    "Bangalore",
    "Hyderabad",
    "Mumbai",
    "Delhi/NCR",
    "Pune",
    "Any India",
    "Open to relocation",
]


def generate_onboarding_questions(profile: ResumeParseResult) -> list[dict]:
    questions = []

    years = next(
        (
            v
            for v in (
                profile.years_of_experience,
                profile.declared_years_of_experience,
                profile.computed_years_of_experience,
            )
            if v is not None
        ),
        None,
    )
    titles_str = (
        ", ".join(profile.recent_titles[:3])
        if profile.recent_titles
        else "your recent roles"
    )
    skills_str = ", ".join(profile.skills[:5]) if profile.skills else "your skills"

    if years is None:
        exp_intro = f"I see your experience with {skills_str}"
    elif years == 0:
        exp_intro = f"I see you're starting out with {skills_str}"
    elif years == 1:
        exp_intro = f"I see 1 year of experience with {skills_str}"
    else:
        exp_intro = f"I see {years} years of experience with {skills_str}"

    aliases = (
        profile.intent_suggestions.get("role_aliases", [])
        if isinstance(profile.intent_suggestions, dict)
        else []
    )
    seen_roles: set[str] = set()
    role_suggestions: list[str] = []
    for candidate in [*aliases, *profile.recent_titles]:
        text = str(candidate or "").strip()
        if not text:
            continue
        key = text.casefold()
        if key not in seen_roles:
            seen_roles.add(key)
            role_suggestions.append(text)
        if len(role_suggestions) >= 8:
            break

    role_question = {
        "id": "target_roles",
        "text": f"{exp_intro} (recent: {titles_str}). What roles are you targeting?",
        "type": "multiselect" if role_suggestions else "text",
    }
    if role_suggestions:
        role_question["options"] = role_suggestions
    questions.append(role_question)

    questions.append(
        {
            "id": "preferred_locations",
            "text": "Preferred locations? Open to remote?",
            "type": "multiselect",
            "options": LOCATION_OPTIONS,
        }
    )

    questions.append(
        {
            "id": "company_tiers",
            "text": "Which AI-assessed company reputation tiers should be eligible?",
            "type": "multiselect",
            "options": TIER_OPTIONS,
        }
    )

    questions.append(
        {
            "id": "preferred_companies",
            "text": "Any companies you especially want to see? Separate names with commas.",
            "type": "text",
        }
    )

    questions.append(
        {
            "id": "excluded_companies",
            "text": "Any companies to exclude? Separate names with commas.",
            "type": "text",
        }
    )

    questions.append(
        {
            "id": "excluded_titles",
            "text": "Any job titles to exclude? Separate titles with commas.",
            "type": "text",
        }
    )

    return questions
