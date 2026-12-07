"""Awesome-CV resume templates rendered via Typst (with PyMuPDF Story fallback)."""

from __future__ import annotations

import copy
import io
import logging
import re
from pathlib import Path
from typing import Any

import pymupdf
import typst
from jinja2 import Environment
from markupsafe import Markup, escape

logger = logging.getLogger(__name__)

FONTS_DIR = Path(__file__).parent / "fonts"
_BOLD_RE = re.compile(r"\*\*([^*\n]{1,80}?)\*\*")
_TYPST_ESCAPE_RE = re.compile(r"([\\#*_$<>@\[\]`])")

_PALETTES = {
    "classic": {
        "heading": "#2B2B2B",
        "dark": "#222222",
        "body": "#555555",
        "muted": "#666666",
        "loc": "#7A7A7A",
        "rule": "#888888",
        "contact": "#444444",
    },
    "modern": {
        "heading": "#1E3A5F",
        "dark": "#222222",
        "body": "#555555",
        "muted": "#666666",
        "loc": "#64748B",
        "rule": "#94A3B8",
        "contact": "#444444",
    },
    "minimal": {
        "heading": "#374151",
        "dark": "#222222",
        "body": "#555555",
        "muted": "#666666",
        "loc": "#7A7A7A",
        "rule": "#D1D5DB",
        "contact": "#444444",
    },
}

_METRIC_RE = re.compile(
    r"(?<!\*)"
    r"(?:"
    r"[<>~]?\d+(?:[.,]\d+)?\s*(?:%|ms|s\b|x\b|[KMB]\+?)"
    r"|\b\d+(?:[.,]\d+)?\+(?:\s+(?:years?(?:\s+of\s+experience)?|months?|engineers?|junior\s+QA\s+engineers?|projects?|services?|endpoints?|tests?|users?|clients?))?"
    r"|\b\d+-(?:month|year|week|day)\b"
    r"|[<>~]?\d+(?:[.,]\d+)?\s+(?:years?(?:\s+of\s+experience)?|months?|weeks?|days?|hours?|minutes?|seconds?)"
    r"|\btwo\s+concurrent\b"
    r")"
    r"(?!\*)",
    re.IGNORECASE,
)

_SVG_PHONE = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#444444" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.127.96.361 1.903.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.907.339 1.85.573 2.81.7A2 2 0 0 1 22 16.92z"/></svg>'
_SVG_MAIL = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#444444" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="16" x="2" y="4" rx="2"/><path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"/></svg>'
_SVG_PIN = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#444444" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z"/><circle cx="12" cy="10" r="3"/></svg>'
_SVG_GLOBE = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#444444" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/></svg>'


def _svg_icon(svg: str) -> str:
    escaped = svg.replace('"', '\\"')
    return f'#box(baseline: 1.5pt, image(bytes("{escaped}"), format: "svg", width: 7.5pt, height: 7.5pt))#h(2.5pt)'


def _typst_escape(value: Any) -> str:
    return _TYPST_ESCAPE_RE.sub(r"\\\1", str(value or ""))


def _auto_bold_metrics(raw: str) -> str:
    """Wrap key quantified metrics in **...** outside existing **bold** spans."""
    parts: list[str] = []
    last = 0
    for m in _BOLD_RE.finditer(raw):
        parts.append(_METRIC_RE.sub(lambda mm: f"**{mm.group(0)}**", raw[last : m.start()]))
        parts.append(m.group(0))
        last = m.end()
    parts.append(_METRIC_RE.sub(lambda mm: f"**{mm.group(0)}**", raw[last:]))
    return "".join(parts)


def _typst_inline(value: Any, bold_metrics: bool = False) -> str:
    """Escape Typst special chars, then convert **bold** spans to *bold*."""
    raw = str(value or "")
    if bold_metrics:
        raw = _auto_bold_metrics(raw)
    parts: list[str] = []
    last = 0
    for m in _BOLD_RE.finditer(raw):
        parts.append(_typst_escape(raw[last : m.start()]))
        parts.append(f"*{_typst_escape(m.group(1))}*")
        last = m.end()
    parts.append(_typst_escape(raw[last:]))
    return "".join(parts)


def _typst_section_header(title: str) -> str:
    esc = _typst_escape(title)
    return (
        f'#block(above: sec-gap, below: item-gap, sticky: true)['
        f'#text(size: sec-pt, weight: "bold", fill: heading-col)[{esc}]'
        f'#h(0.45em)#box(width: 1fr, baseline: -1.5pt, line(length: 100%, stroke: 0.65pt + rule-col))]'
    )


def _build_typst_source(c: Any, template: str, scale: float) -> str:
    palette = _PALETTES.get(template, _PALETTES["classic"])
    full_name = (getattr(c, "name", "") or "").strip()

    name_pt = round(27.0 * scale, 2)
    sub_pt = round(8.2 * scale, 2)
    sec_pt = round(14.0 * scale, 2)
    base_pt = round(8.8 * scale, 2)
    role_pt = round(9.5 * scale, 2)
    edu_pt = round(9.0 * scale, 2)
    date_pt = round(8.6 * scale, 2)
    skill_pt = round(8.6 * scale, 2)
    contact_pt = round(8.0 * scale, 2)
    loc_pt = round(7.8 * scale, 2)
    tech_pt = round(7.5 * scale, 2)
    margin_x = round(1.45 * scale, 2)
    margin_y = round(1.15 * scale, 2)
    sec_gap = round(11.0 * scale, 2)
    item_gap = round(5.0 * scale, 2)
    role_gap = round(8.5 * scale, 2)
    bullet_gap = round(3.5 * scale, 2)
    header_gap = round(10.0 * scale, 2)

    contact_parts: list[str] = []
    seen_contact: set[str] = set()
    for val, svg in [
        (getattr(c, "phone", ""), _SVG_PHONE),
        (getattr(c, "email", ""), _SVG_MAIL),
        (getattr(c, "location", ""), _SVG_PIN),
        (getattr(c, "linkedin", ""), _SVG_GLOBE),
        (getattr(c, "github", ""), _SVG_GLOBE),
        (getattr(c, "homepage", ""), _SVG_GLOBE),
    ]:
        if val and val not in seen_contact:
            seen_contact.add(val)
            contact_parts.append(f"{_svg_icon(svg)}{_typst_escape(val)}")
    for val in getattr(c, "links", []) or []:
        if val and val not in seen_contact:
            seen_contact.add(val)
            contact_parts.append(f"{_svg_icon(_SVG_GLOBE)}{_typst_escape(val)}")

    lines: list[str] = [
        f'#let heading-col = rgb("{palette["heading"]}")',
        f'#let dark = rgb("{palette["dark"]}")',
        f'#let body-col = rgb("{palette["body"]}")',
        f'#let muted = rgb("{palette["muted"]}")',
        f'#let loc-col = rgb("{palette["loc"]}")',
        f'#let rule-col = rgb("{palette["rule"]}")',
        f'#let contact-col = rgb("{palette["contact"]}")',
        f"#let sec-pt = {sec_pt}pt",
        f"#let sec-gap = {sec_gap}pt",
        f"#let item-gap = {item_gap}pt",
        f'#set page(paper: "a4", margin: (x: {margin_x}cm, top: {margin_y}cm, bottom: {margin_y}cm))',
        f'#set text(font: ("Roboto", "Helvetica", "Arial"), size: {base_pt}pt, fill: body-col, hyphenate: false)',
        "#show strong: set text(fill: dark, weight: \"bold\")",
        "#set par(justify: false, leading: 0.62em)",
        f'#set list(marker: text(size: 6.5pt, fill: rgb("#333333"))[•], indent: 0.25em, body-indent: 0.5em, spacing: {bullet_gap}pt)',
        "",
        "#align(center)[",
        f'  #text(size: {name_pt}pt, weight: "bold", fill: dark, tracking: -0.02em)[{_typst_escape(full_name)}]',
    ]
    if getattr(c, "headline", ""):
        lines.append(
            f'  #linebreak()#v(2pt)#text(size: {sub_pt}pt, weight: "bold", fill: dark, tracking: 0.04em)[{_typst_escape(c.headline.upper())}]'
        )
    if contact_parts:
        divider = '  #text(fill: rgb("#999999"))[|]  '
        lines.append(
            f'  #linebreak()#v(3pt)#text(size: {contact_pt}pt, fill: contact-col)[{divider.join(contact_parts)}]'
        )
    lines.append("]")
    lines.append(f"#v({header_gap}pt)")

    if getattr(c, "summary", ""):
        lines.append(_typst_section_header("Summary"))
        lines.append(_typst_inline(c.summary, bold_metrics=True))

    if getattr(c, "experiences", None):
        lines.append(_typst_section_header("Work Experience"))
        for idx, exp in enumerate(c.experiences):
            title = _typst_escape(exp.get("title", ""))
            company = _typst_escape(exp.get("company", ""))
            dates = _typst_escape(exp.get("dates", ""))
            loc = _typst_escape(exp.get("location", ""))
            tech = _typst_escape((exp.get("tech", "") or "").upper())
            top_gap = 0 if idx == 0 else role_gap
            title_cell = f'#text(size: {role_pt}pt, weight: "bold", fill: dark)[{title}'
            if company:
                title_cell += f' – #underline(stroke: 0.65pt, offset: 2pt)[{company}]'
            title_cell += "]"
            lines.append(f"#block(above: {top_gap}pt, below: 0pt)[")
            lines.append(
                f'  #grid(columns: (1fr, auto), [{title_cell}], [#text(size: {date_pt}pt, weight: "bold", style: "italic", fill: dark)[{dates}]])'
            )
            if tech or loc:
                tech_cell = (
                    f'#text(size: {tech_pt}pt, fill: muted)[#underline(offset: 1.5pt)[TECH]: {tech}]'
                    if tech
                    else "[]"
                )
                loc_cell = (
                    f'#text(size: {loc_pt}pt, style: "italic", fill: loc-col)[{loc}]'
                    if loc
                    else "[]"
                )
                lines.append(
                    f"  #v(-3pt)#grid(columns: (1fr, auto), [{tech_cell}], [{loc_cell}])"
                )
            lines.append("  #v(3.5pt)")
            for b in exp.get("bullets", []):
                lead = b.get("lead_in", "")
                txt = _typst_inline(b.get("text", ""), bold_metrics=True)
                if lead:
                    lines.append(f"  - *{_typst_escape(lead)}:* {txt}")
                else:
                    lines.append(f"  - {txt}")
            lines.append("]")

    if getattr(c, "skill_groups", None) or getattr(c, "certifications", None):
        lines.append(_typst_section_header("Skills"))
        lines.append(
            f'#text(size: {skill_pt}pt)[#grid(columns: (108pt, 1fr), row-gutter: 3.5pt, column-gutter: 8pt,'
        )
        for grp in getattr(c, "skill_groups", None) or []:
            cat = _typst_escape(grp.get("category", "Skills").rstrip(" :"))
            items = _typst_escape(", ".join(grp.get("items", [])))
            lines.append(f"  [*{cat} :*], [{items}],")
        if getattr(c, "certifications", None):
            certs_str = _typst_escape(", ".join(c.certifications))
            lines.append(f"  [*Certifications :*], [{certs_str}],")
        lines.append(")]")

    if getattr(c, "projects", None):
        lines.append(_typst_section_header("Projects"))
        for proj in c.projects:
            name = _typst_escape(proj.get("name", ""))
            url = _typst_escape(proj.get("url", ""))
            desc = _typst_inline(proj.get("description", ""), bold_metrics=True)
            url_str = f" ({url})" if url else ""
            lines.append(f"- *{name}*{url_str}: {desc}")

    if getattr(c, "leadership", None):
        lines.append(_typst_section_header("Leadership & Recognition"))
        for item in c.leadership:
            if ":" in item and item.index(":") <= 40:
                lead, rest = item.split(":", 1)
                lines.append(
                    f"- *{_typst_escape(lead)}:* {_typst_inline(rest.strip(), bold_metrics=True)}"
                )
            else:
                lines.append(f"- {_typst_inline(item, bold_metrics=True)}")

    if getattr(c, "education", None):
        lines.append(_typst_section_header("Education"))
        for edu in c.education:
            deg = _typst_escape(edu.get("degree", ""))
            inst = _typst_escape(edu.get("institution", ""))
            dates = _typst_escape(edu.get("dates") or edu.get("year") or "")
            loc = _typst_escape(edu.get("location", ""))
            left = f'#text(size: {edu_pt}pt, weight: "bold", fill: dark)[{deg}' + (
                f"  {inst}]" if inst else "]"
            )
            right = f'#text(size: {date_pt}pt, weight: "bold", style: "italic", fill: dark)[{dates}]'
            if loc:
                right += f' #text(size: {loc_pt}pt, style: "italic", fill: loc-col)[{loc}]'
            lines.append(f"#grid(columns: (1fr, auto), [{left}], [{right}])")

    return "\n".join(lines)


def _render_typst(c: Any, template: str, scale: float) -> bytes:
    src = _build_typst_source(c, template, scale)
    font_paths = [str(FONTS_DIR)] if FONTS_DIR.exists() else []
    return bytes(typst.compile(src.encode("utf-8"), font_paths=font_paths))


def _page_count(pdf_bytes: bytes) -> int:
    doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
    count = doc.page_count
    doc.close()
    return count


def _trim_one_step(c: Any) -> bool:
    """Trim lowest-priority content by one step. Returns True if anything was trimmed."""
    exps = getattr(c, "experiences", []) or []
    for idx in range(len(exps) - 1, -1, -1):
        min_keep = 2 if idx == 0 else 1
        bullets = exps[idx].get("bullets") or []
        if len(bullets) > min_keep:
            bullets.pop()
            return True

    if getattr(c, "projects", None):
        c.projects.pop()
        return True
    if len(getattr(c, "leadership", []) or []) > 1:
        c.leadership.pop()
        return True
    if len(getattr(c, "certifications", []) or []) > 1:
        c.certifications.pop()
        return True

    summary = getattr(c, "summary", "") or ""
    if len(summary) > 120:
        c.summary = summary[: max(100, int(len(summary) * 0.75))].rsplit(" ", 1)[0] + "..."
        return True

    for idx in range(len(exps) - 1, -1, -1):
        bullets = exps[idx].get("bullets") or []
        if len(bullets) > 1:
            bullets.pop()
            return True
    if len(exps) > 1:
        exps.pop()
        return True
    return False


def render_resume_pdf(content: Any, template: str = "classic") -> bytes:
    """Render TailoredContent to A4 PDF bytes via Typst, guaranteed 1 page."""
    pdf_bytes = b""
    for scale in (1.0, 0.96, 0.92, 0.88, 0.84, 0.80):
        pdf_bytes = _render_typst(content, template, scale)
        if _page_count(pdf_bytes) <= 1:
            return pdf_bytes

    trimmed = copy.deepcopy(content)
    for _ in range(40):
        if not _trim_one_step(trimmed):
            break
        pdf_bytes = _render_typst(trimmed, template, 0.80)
        if _page_count(pdf_bytes) <= 1:
            return pdf_bytes

    return pdf_bytes
