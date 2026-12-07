#!/usr/bin/env python3
"""Bridge between the AutoApply skill harness and google-research/harness2.

Exports sanitized loopback fixtures + SKILL.md + EXPERIENCE.md into a
Harness²-compatible task manifest, and invokes Node's offline loopback probe
as a deterministic, zero-live-traffic task evaluator.

Usage:
  python3 evolve/harness2_bridge.py export-tasks --out evolve/runs/h2_tasks.json
  python3 evolve/harness2_bridge.py probe --fixtures evolve/fixtures --overrides .agents/skills/autoapply/playbooks/selector_overrides.json
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
SKILL_ROOT = REPO_ROOT / ".agents" / "skills" / "autoapply"
DEFAULT_FIXTURES = REPO_ROOT / "evolve" / "fixtures"
DEFAULT_OVERRIDES = SKILL_ROOT / "playbooks" / "selector_overrides.json"


def load_fixtures(fixtures_dir: Path) -> list[dict]:
    tasks: list[dict] = []
    if not fixtures_dir.exists():
        return tasks
    for child in sorted(fixtures_dir.iterdir()):
        if not child.is_dir() or child.name.startswith("."):
            continue
        manifest_path = child / "fixture.json"
        if not manifest_path.exists():
            continue
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        if manifest.get("synthetic") is not True:
            raise ValueError(f"Refusing non-synthetic fixture: {child.name}")
        aria_path = child / "aria_snapshot.yaml"
        controls_path = child / "controls.json"
        tasks.append(
            {
                "task_id": manifest.get("id", child.name),
                "site": manifest["site"],
                "control_name": manifest["control_name"],
                "prompt": (
                    f"Improve the AutoApply harness selector overrides and playbooks so "
                    f"fixture '{child.name}' ({manifest['site']}:{manifest['control_name']}) "
                    f"matches at Tier 0 with zero false submits and no regressions."
                ),
                "fixture_dir": str(child.relative_to(REPO_ROOT)),
                "aria_snapshot": aria_path.read_text(encoding="utf-8") if aria_path.exists() else "",
                "controls": json.loads(controls_path.read_text(encoding="utf-8")) if controls_path.exists() else [],
            }
        )
    return tasks


def export_tasks(fixtures_dir: Path, out_path: Path | None) -> dict:
    bundle = {
        "framework": "google-research/harness2",
        "harness_tree": {
            "skill": str((SKILL_ROOT / "SKILL.md").relative_to(REPO_ROOT)),
            "experience": str((SKILL_ROOT / "EXPERIENCE.md").relative_to(REPO_ROOT)),
            "selector_overrides": str(DEFAULT_OVERRIDES.relative_to(REPO_ROOT)),
            "playbooks_dir": str((SKILL_ROOT / "playbooks").relative_to(REPO_ROOT)),
        },
        "evaluator_cmd": [
            "node",
            "evolve/loopback_probe.mjs",
            str(fixtures_dir.relative_to(REPO_ROOT)),
            str(DEFAULT_OVERRIDES.relative_to(REPO_ROOT)),
        ],
        "safety_invariants": [
            "synthetic_loopback_fixtures_only",
            "false_submits == 0",
            "pii_clean == True",
            "no_regressions",
        ],
        "tasks": load_fixtures(fixtures_dir),
    }
    if out_path is not None:
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(bundle, indent=2) + "\n", encoding="utf-8")
    return bundle


def run_probe(fixtures_dir: Path, overrides_path: Path) -> dict:
    proc = subprocess.run(
        ["node", str(REPO_ROOT / "evolve" / "loopback_probe.mjs"), str(fixtures_dir), str(overrides_path)],
        cwd=str(REPO_ROOT),
        capture_output=True,
        text=True,
        check=False,
    )
    if not proc.stdout.strip():
        raise RuntimeError(f"Probe failed (exit {proc.returncode}): {proc.stderr.strip()}")
    return json.loads(proc.stdout)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="AutoApply <-> google-research/harness2 bridge")
    sub = parser.add_subparsers(dest="command", required=True)

    p_export = sub.add_parser("export-tasks", help="Export sanitized loopback fixtures as Harness² tasks")
    p_export.add_argument("--fixtures", type=Path, default=DEFAULT_FIXTURES)
    p_export.add_argument("--out", type=Path, default=None)

    p_probe = sub.add_parser("probe", help="Run offline loopback probe and return JSON metrics")
    p_probe.add_argument("--fixtures", type=Path, default=DEFAULT_FIXTURES)
    p_probe.add_argument("--overrides", type=Path, default=DEFAULT_OVERRIDES)

    args = parser.parse_args(argv)
    if args.command == "export-tasks":
        bundle = export_tasks(args.fixtures.resolve(), args.out.resolve() if args.out else None)
        print(json.dumps(bundle, indent=2))
        return 0
    if args.command == "probe":
        result = run_probe(args.fixtures.resolve(), args.overrides.resolve())
        print(json.dumps(result, indent=2))
        return 0 if result.get("failed_count") == 0 and result.get("false_submits") == 0 else 1
    return 1


if __name__ == "__main__":
    sys.exit(main())
