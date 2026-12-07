"""Verify the exact supplied archive and extract into a new private snapshot.

Symlink records are preserved as target-text files, never followed; inspect
before restoring any link needed by a selected reference component.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import shutil
import sqlite3
import tempfile
import zipfile

EXPECTED = "a045805cc5711428c26d959f2c9cf40cd551d941612ba126d650b7891bdfec35"
ROOT = Path(__file__).resolve().parents[1]
PROTOTYPE = Path("sources/original-workflow/can-x20")
DB = Path("outputs/job_dashboard/applications.sqlite")


def safe_path(name):
    p = PurePosixPath(name)
    if not name or p.is_absolute() or ".." in p.parts or "\\" in name or p.as_posix() != name:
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
            manifest = json.loads(z.read("MANIFEST.json"))
            entries = manifest["entries"]
            names = [i["path"] for i in entries]
            if len(set(names)) != len(names) or len(set(z.namelist())) != len(z.namelist()):
                raise ValueError("Duplicate archive paths")
            if set(z.namelist()) != set(names) | {"MANIFEST.json"}:
                raise ValueError("Unexpected or missing archive members")
            for entry in entries:
                name = entry["path"]
                path = safe_path(name)
                if entry["kind"] not in ("file", "symlink"):
                    raise ValueError("Unsupported archive entry kind")
                data = z.read(name)
                if len(data) != entry["bytes"] or hashlib.sha256(data).hexdigest() != entry["sha256"]:
                    raise ValueError(f"Manifest mismatch: {name}")
                dest = snapshot.joinpath(*path.parts)
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_bytes(data)
            (snapshot / "MANIFEST.json").write_bytes(z.read("MANIFEST.json"))
        copy = stage / "prototype"
        shutil.copytree(snapshot / PROTOTYPE, copy)
        with sqlite3.connect((copy / DB).resolve().as_uri() + "?mode=ro", uri=True) as source:
            if source.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
                raise ValueError("Historical database integrity check failed")
            with sqlite3.connect(stage / "historical.sqlite") as out:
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
