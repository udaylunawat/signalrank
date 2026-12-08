from contextlib import closing
import hashlib
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
import zipfile

from scripts.recover_handoff import (
    DB,
    PROTOTYPE,
    normalize_archive_path,
    recover,
    safe_path,
)


class RecoveryTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        db = self.root / "seed.sqlite"
        with closing(sqlite3.connect(db)) as conn:
            with conn:
                conn.execute("CREATE TABLE jobs(id INTEGER PRIMARY KEY)")
                conn.execute("INSERT INTO jobs VALUES (42)")
        self.db_rel_posix = (PROTOTYPE / DB).as_posix()
        self.entries = {self.db_rel_posix: db.read_bytes(), "START_HERE.md": b"synthetic"}
        self.archive = self.root / "test.zip"
        self.private = self.root / "private"

    def build(self, entries=None, corrupt_manifest=False, preserve_raw_keys=False):
        entries = self.entries if entries is None else entries
        normalized_entries = (
            dict(entries)
            if preserve_raw_keys
            else {normalize_archive_path(k): v for k, v in entries.items()}
        )
        manifest = {"entries": [{"path": k, "kind": "file", "bytes": len(v),
                                 "sha256": hashlib.sha256(v).hexdigest()}
                                for k, v in normalized_entries.items()]}
        if corrupt_manifest:
            manifest["entries"][0]["sha256"] = "0" * 64
        with zipfile.ZipFile(self.archive, "w") as z:
            for k, v in normalized_entries.items():
                z.writestr(k, v)
            z.writestr("MANIFEST.json", json.dumps(manifest))
        return hashlib.sha256(self.archive.read_bytes()).hexdigest()

    def test_valid_snapshot_and_backup(self):
        digest = self.build()
        recover(self.archive, self.private, digest)
        self.assertEqual((self.private / "handoff" / PROTOTYPE / DB).read_bytes(),
                         self.entries[self.db_rel_posix])
        with closing(sqlite3.connect(self.private / "historical.sqlite")) as conn:
            self.assertEqual(conn.execute("SELECT id FROM jobs").fetchall(), [(42,)])
        with self.assertRaises(FileExistsError):
            recover(self.archive, self.private, digest)

    def test_windows_backslash_archive_paths_normalized_and_drive_paths_rejected(self):
        win_key = self.db_rel_posix.replace("/", "\\")
        digest = self.build(
            {win_key: self.entries[self.db_rel_posix], "START_HERE.md": b"synthetic"},
            preserve_raw_keys=True,
        )
        recover(self.archive, self.private, digest)
        self.assertEqual(
            (self.private / "handoff" / PROTOTYPE / DB).read_bytes(),
            self.entries[self.db_rel_posix],
        )
        with closing(sqlite3.connect(self.private / "historical.sqlite")) as conn:
            self.assertEqual(conn.execute("SELECT id FROM jobs").fetchall(), [(42,)])

    def test_wrong_hash_rejected(self):
        self.build()
        with self.assertRaisesRegex(ValueError, "SHA-256"):
            recover(self.archive, self.private, "0" * 64)
        self.assertFalse(self.private.exists())

    def test_bad_manifest_rejected(self):
        digest = self.build(corrupt_manifest=True)
        with self.assertRaisesRegex(ValueError, "Manifest mismatch"):
            recover(self.archive, self.private, digest)
        self.assertFalse((self.private / "handoff").exists())

    def test_traversal_rejected(self):
        digest = self.build({**self.entries, "../escape": b"bad"})
        with self.assertRaisesRegex(ValueError, "Unsafe archive path"):
            recover(self.archive, self.private, digest)
        self.assertFalse((self.root / "escape").exists())

    def test_invalid_paths(self):
        for path in ("", "/tmp/foo", "a/../b", "a//b", "./a", "C:\\Windows\\win.ini", "C:/evil", "..\\escape"):
            with self.subTest(path=path), self.assertRaises(ValueError):
                safe_path(path)


if __name__ == "__main__":
    unittest.main()
