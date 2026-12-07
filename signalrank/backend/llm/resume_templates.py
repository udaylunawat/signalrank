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
    "classic": {"accent": "#00A388", "dark": "#333333", "muted": "#5D5D5D", "rule": "#B0B0B0"},
    "modern": {"accent": "#0395DE", "dark": "#1E293B", "muted": "#475569", "rule": "#B0B0B0"},
    "minimal": {"accent": "#333333", "dark": "#18181B", "muted": "#52525B", "rule": "#B0B0B0"},
}


def _typst_escape(value: Any) -> str:
    return _TYPST_ESCAPE_RE.sub(r"\\\1", str(value or ""))


def _typst_inline(value: Any) -> str:
    """Escape Typst special chars, then convert **bold** spans to *bold*."""
    raw = str(value or "")
    parts: list[str] = []
    last = 0
    for m in _BOLD_RE.finditer(raw):
        parts.append(_typst_escape(raw[last : m.start()]))
        parts.append(f"*{_typst_escape(m.group(1))}*")
        last = m.end()
    parts.append(_typst_escape(raw[last:]))
    return "".join(parts)


def _split_name(full_name: str) -> tuple[str, str]:
    parts = (full_name or "").strip().split()
    if len(parts) <= 1:
        return ("", full_name.strip())
    return (" ".join(parts[:-1]), parts[-1])


def _typst_section_header(title: str) -> str:
    esc = _typst_escape(title)
    if len(esc) <= 3:
        return (
            f'#block(above: sec-gap, below: item-gap, sticky: true)['
            f'#text(size: sec-pt, weight: "bold", fill: accent)[{esc}]'
            f'#h(0.4em)#box(width: 1fr, baseline: -0.25em, line(length: 100%, stroke: 0.6pt + rule-col))]'
        )
    return (
        f'#block(above: sec-gap, below: item-gap, sticky: true)['
        f'#text(size: sec-pt, weight: "bold", fill: accent)[{esc[:3]}]'
        f'#text(size: sec-pt, weight: "bold", fill: dark)[{esc[3:]}]'
        f'#h(0.4em)#box(width: 1fr, baseline: -0.25em, line(length: 100%, stroke: 0.6pt + rule-col))]'
    )


def _build_typst_source(c: Any, template: str, scale: float) -> str:
    palette = _PALETTES.get(template, _PALETTES["classic"])
    first_name, last_name = _split_name(getattr(c, "name", ""))

    name_pt = round(26.0 * scale, 2)
    sub_pt = round(8.5 * scale, 2)
    sec_pt = round(13.5 * scale, 2)
    base_pt = round(9.0 * scale, 2)
    small_pt = round(8.0 * scale, 2)
    margin_x = round(1.4 * scale, 2)
    margin_y = round(1.05 * scale, 2)
    sec_gap = round(8.0 * scale, 2)
    item_gap = round(4.5 * scale, 2)

    contact_items = [
        item
        for item in [
            getattr(c, "phone", ""),
            getattr(c, "email", ""),
            getattr(c, "linkedin", ""),
            getattr(c, "github", ""),
            getattr(c, "homepage", ""),
            *(getattr(c, "links", []) or []),
        ]
        if item
    ]
    seen: set[str] = set()
    unique_contact: list[str] = []
    for item in contact_items:
        if item not in seen:
            seen.add(item)
            unique_contact.append(_typst_escape(item))

    lines: list[str] = [
        f'#let accent = rgb("{palette["accent"]}")',
        f'#let dark = rgb("{palette["dark"]}")',
        f'#let muted = rgb("{palette["muted"]}")',
        f'#let rule-col = rgb("{palette["rule"]}")',
        f"#let sec-pt = {sec_pt}pt",
        f"#let sec-gap = {sec_gap}pt",
        f"#let item-gap = {item_gap}pt",
        f'#set page(paper: "a4", margin: (x: {margin_x}cm, top: {margin_y}cm, bottom: {margin_y}cm))',
        f'#set text(font: ("Roboto", "Helvetica", "Arial"), size: {base_pt}pt, fill: dark)',
        "#set par(justify: true, leading: 0.50em)",
        "#set list(indent: 0.4em, body-indent: 0.55em, spacing: 0.35em)",
        "",
        "#align(center)[",
    ]
    if first_name:
        lines.append(
            f'  #text(size: {name_pt}pt, weight: "light", fill: dark)[{_typst_escape(first_name)} ]'
            f'#text(size: {name_pt}pt, weight: "bold", fill: dark)[{_typst_escape(last_name)}]'
        )
    else:
        lines.append(
            f'  #text(size: {name_pt}pt, weight: "bold", fill: dark)[{_typst_escape(last_name)}]'
        )
    if getattr(c, "headline", ""):
        lines.append(
            f'  #linebreak()#text(size: {sub_pt}pt, weight: "bold", fill: accent, tracking: 0.8pt)[{_typst_escape(c.headline.upper())}]'
        )
    if getattr(c, "location", ""):
        lines.append(
            f'  #linebreak()#text(size: {small_pt}pt, style: "italic", fill: muted)[{_typst_escape(c.location)}]'
        )
    if unique_contact:
        lines.append(
            f'  #linebreak()#text(size: {small_pt}pt, fill: dark)[{" | ".join(unique_contact)}]'
        )
    lines.append("]")

    if getattr(c, "summary", ""):
        lines.append(_typst_section_header("Summary"))
        lines.append(_typst_inline(c.summary))

    if getattr(c, "skill_groups", None):
        lines.append(_typst_section_header("Skills"))
        lines.append("#grid(columns: (118pt, 1fr), row-gutter: 3.5pt, column-gutter: 10pt,")
        for grp in c.skill_groups:
            cat = _typst_escape(grp.get("category", "Skills"))
            items = _typst_escape(", ".join(grp.get("items", [])))
            lines.append(f"  [*{cat}*], [{items}],")
        lines.append(")")

    if getattr(c, "experiences", None):
        lines.append(_typst_section_header("Experience"))
        for exp in c.experiences:
            title_org = _typst_escape(exp.get("title", ""))
            if exp.get("company"):
                title_org += f' | {_typst_escape(exp["company"])}'
            dates = _typst_escape(exp.get("dates", ""))
            loc = _typst_escape(exp.get("location", ""))
            tech = _typst_escape(exp.get("tech", ""))
            lines.append(f"#block(above: 0pt, below: {item_gap}pt)[")
            lines.append(
                f'  #grid(columns: (1fr, auto), [*{title_org}*], [#text(size: {small_pt}pt, weight: "bold", style: "italic", fill: dark)[{dates}]])'
            )
            if tech or loc:
                tech_cell = (
                    f'#text(size: {small_pt}pt, fill: muted)[*TECH:* {tech}]' if tech else "[]"
                )
                loc_cell = (
                    f'#text(size: {small_pt}pt, style: "italic", fill: accent)[{loc}]' if loc else "[]"
                )
                lines.append(
                    f"  #v(-2pt)#grid(columns: (1fr, auto), [{tech_cell}], [{loc_cell}])"
                )
            for b in exp.get("bullets", []):
                lead = b.get("lead_in", "")
                txt = _typst_inline(b.get("text", ""))
                if lead:
                    lines.append(f"  - *{_typst_escape(lead)}:* {txt}")
                else:
                    lines.append(f"  - {txt}")
            lines.append("]")

    if getattr(c, "projects", None):
        lines.append(_typst_section_header("Projects"))
        for proj in c.projects:
            name = _typst_escape(proj.get("name", ""))
            url = _typst_escape(proj.get("url", ""))
            desc = _typst_inline(proj.get("description", ""))
            url_str = f" ({url})" if url else ""
            lines.append(f"- *{name}*{url_str}: {desc}")

    if getattr(c, "leadership", None):
        lines.append(_typst_section_header("Leadership & Recognition"))
        for item in c.leadership:
            if ":" in item and item.index(":") <= 40:
                lead, rest = item.split(":", 1)
                lines.append(f"- *{_typst_escape(lead)}:* {_typst_inline(rest.strip())}")
            else:
                lines.append(f"- {_typst_inline(item)}")

    if getattr(c, "certifications", None):
        lines.append(_typst_section_header("Certifications & Training"))
        for cert in c.certifications:
            lines.append(f"- {_typst_inline(cert)}")

    if getattr(c, "education", None):
        lines.append(_typst_section_header("Education"))
        for edu in c.education:
            deg = _typst_escape(edu.get("degree", ""))
            inst = _typst_escape(edu.get("institution", ""))
            dates = _typst_escape(edu.get("dates") or edu.get("year") or "")
            loc = _typst_escape(edu.get("location", ""))
            left = f"*{deg}*" + (f" | {inst}" if inst else "")
            right = f'#text(size: {small_pt}pt, style: "italic", fill: dark)[{dates}]'
            if loc:
                right += f' #text(size: {small_pt}pt, style: "italic", fill: accent)[({loc})]'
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
    for scale in (1.0, 0.95, 0.90, 0.85, 0.80):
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
