"""Verify the exact supplied archive and extract into a new private snapshot.

Symlink records are preserved as target-text files, never followed; inspect
before restoring any link needed by a selected reference component.
"""
import argparse
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import sqlite3
import tempfile
import zipfile

EXPECTED = "a045805cc5711428c26d959f2c9cf40cd551d941612ba126d650b7891bdfec35"
ROOT = Path(__file__).resolve().parents[1]
PROTOTYPE = Path("sources/original-workflow/can-x20")
DB = Path("outputs/job_dashboard/applications.sqlite")
_WINDOWS_DRIVE_RE = re.compile(r"^[A-Za-z]:")


def normalize_archive_path(name):
    """Normalize archive paths to POSIX forward slashes."""
    if not isinstance(name, str):
        raise ValueError(f"Unsafe archive path: {name!r}")
    return name.replace("\\", "/")


def safe_path(name):
    normalized = normalize_archive_path(name)
    p = PurePosixPath(normalized)
    if (
        not normalized
        or _WINDOWS_DRIVE_RE.match(normalized)
        or p.is_absolute()
        or ".." in p.parts
        or p.as_posix() != normalized
    ):
        raise ValueError(f"Unsafe archive path: {name!r}")
    return p


def recover(archive, private, expected=EXPECTED):
    with archive.open("rb") as f:
        actual = hashlib.file_digest(f, "sha256").hexdigest()
    if actual != expected:
        raise ValueError("Archive SHA-256 mismatch")
    private.mkdir(mode=0o700, parents=True, exist_ok=True)
    target = private / "handoff"
    working = private / "prototype"
    backup = private / "historical.sqlite"
    if any(p.exists() or p.is_symlink() for p in (target, working, backup)):
        raise FileExistsError("Refusing to overwrite existing recovery data")
    stage = Path(tempfile.mkdtemp(prefix="recover-", dir=private))
    try:
        snapshot = stage / "handoff"
        snapshot.mkdir()
        with zipfile.ZipFile(archive) as z:
            raw_members = z.namelist()
            member_by_posix = {}
            for raw in raw_members:
                norm_member = normalize_archive_path(raw)
                if norm_member in member_by_posix:
                    raise ValueError("Duplicate archive paths")
                member_by_posix[norm_member] = raw
            if "MANIFEST.json" not in member_by_posix:
                raise ValueError("Unexpected or missing archive members")
            manifest_raw_name = member_by_posix["MANIFEST.json"]
            manifest = json.loads(z.read(manifest_raw_name))
            entries = manifest["entries"]
            names = [normalize_archive_path(i["path"]) for i in entries]
            if len(set(names)) != len(names) or len(member_by_posix) != len(raw_members):
                raise ValueError("Duplicate archive paths")
            if set(member_by_posix.keys()) != set(names) | {"MANIFEST.json"}:
                raise ValueError("Unexpected or missing archive members")
            for entry in entries:
                name = normalize_archive_path(entry["path"])
                path = safe_path(name)
                if entry["kind"] not in ("file", "symlink"):
                    raise ValueError("Unsupported archive entry kind")
                data = z.read(member_by_posix[name])
                if len(data) != entry["bytes"] or hashlib.sha256(data).hexdigest() != entry["sha256"]:
                    raise ValueError(f"Manifest mismatch: {name}")
                dest = snapshot.joinpath(*path.parts)
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_bytes(data)
            (snapshot / "MANIFEST.json").write_bytes(z.read(manifest_raw_name))
        copy = stage / "prototype"
        shutil.copytree(snapshot / PROTOTYPE, copy)
        with closing(
            sqlite3.connect((copy / DB).resolve().as_uri() + "?mode=ro", uri=True)
        ) as source:
            if source.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
                raise ValueError("Historical database integrity check failed")
            with closing(sqlite3.connect(stage / "historical.sqlite")) as out:
                source.backup(out)
        for item in (snapshot, copy, stage / "historical.sqlite"):
            item.rename(private / item.name)
        print(json.dumps({"entries_verified": len(entries), "archive_sha256": actual,
                          "database_integrity": "ok", "symlinks_as_text": True}))
    finally:
        shutil.rmtree(stage)


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    parser.add_argument("archive", type=Path)
    args = parser.parse_args()
    recover(args.archive, ROOT / "private")
