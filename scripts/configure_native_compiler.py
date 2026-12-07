"""Apply only the native Tectonic configuration change to the recovered working copy.

The original archive remains unchanged. Requires the exact known source block;
refuses unknown variants. Does not start the dashboard or compile a résumé.
"""
from pathlib import Path
import argparse
import ast
import hashlib
import json
import os
import tempfile

OLD = """            env['TECTONIC_CACHE_DIR'] = str(engine_dir)
            command = [str(engine_dir / 'tectonic.exe'), '-X', 'compile', '--untrusted',
                       '--only-cached', '--outdir', '.', 'resume.tex']
"""
NEW = """            configured_compiler = os.environ.get('JOB_DASHBOARD_TECTONIC')
            configured_cache = os.environ.get('JOB_DASHBOARD_TECTONIC_CACHE')
            if configured_compiler:
                compiler = Path(configured_compiler)
                if not compiler.is_absolute() or not compiler.is_file():
                    raise ValueError('JOB_DASHBOARD_TECTONIC must name an existing absolute executable path.')
                if not os.access(compiler, os.X_OK):
                    raise ValueError('Configured Tectonic executable is not executable.')
            else:
                compiler = engine_dir / 'tectonic.exe'
            cache = Path(configured_cache) if configured_cache else engine_dir
            if not cache.is_absolute() or not cache.is_dir():
                raise ValueError('Tectonic cache must be an existing absolute directory.')
            env['TECTONIC_CACHE_DIR'] = str(cache)
            command = [str(compiler), '-X', 'compile', '--untrusted',
                       '--only-cached', '--outdir', '.', 'resume.tex']
"""
REL = Path("outputs/job_dashboard/server.py")


def patched_source(source):
    if source.count(OLD) != 1:
        raise ValueError("Expected exactly one original compiler block; inspect current source")
    updated = source.replace(OLD, NEW, 1)
    ast.parse(updated)
    return updated


def patch_working_copy(private):
    snapshot = private / "handoff/sources/original-workflow/can-x20" / REL
    working = private / "prototype" / REL
    if snapshot.resolve() == working.resolve() or working.is_symlink():
        raise ValueError("Refusing to modify source snapshot or symlink")
    original = snapshot.read_bytes()
    current = working.read_bytes()
    updated = patched_source(original.decode("utf-8")).encode("utf-8")
    if current == updated:
        return {"changed": False}
    if current != original:
        raise ValueError("Working copy diverged; inspect changes manually")
    fd, name = tempfile.mkstemp(prefix=".compiler-patch-", dir=working.parent)
    temp = Path(name)
    try:
        with os.fdopen(fd, "wb") as out:
            out.write(updated)
        if working.read_bytes() != current:
            raise ValueError("Working copy changed during patch")
        os.replace(temp, working)
    finally:
        temp.unlink(missing_ok=True)
    return {"changed": True, "original_sha256": hashlib.sha256(original).hexdigest(),
            "patched_sha256": hashlib.sha256(updated).hexdigest()}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--private", type=Path, default=Path(__file__).resolve().parents[1] / "private")
    args = parser.parse_args()
    print(json.dumps(patch_working_copy(args.private)))
