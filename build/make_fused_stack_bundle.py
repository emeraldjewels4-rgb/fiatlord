#!/usr/bin/env python3
"""Build the local fused stack bundle.

Stages the merged Loveriver Entangle, ZipChain and Fusion sources from the
tracked files in this checkout, then packs them into a tarball.

    python3 build/make_fused_stack_bundle.py

Outputs (build products, not tracked):
    build/fused-stack/                  staged tree, ready to inspect
    build/loveriver-fused-stack.tar.gz  tarball to copy to the Debian host
"""
from __future__ import annotations

import datetime as dt
import hashlib
import json
import pathlib
import shutil
import subprocess
import sys
import tarfile

ROOT = pathlib.Path(__file__).resolve().parents[1]
STAGE = ROOT / "build" / "fused-stack"
TARBALL = ROOT / "build" / "loveriver-fused-stack.tar.gz"
ARCNAME = "loveriver-fused-stack"

PATHSPECS = [
    "fusion",
    "chain",
    "zipchain",
    "zipchain-worker",
    "deploy/x10hosting/api/zipchain",
    "scripts/templates",
]


def tracked_files() -> list[pathlib.Path]:
    done = subprocess.run(
        ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", *PATHSPECS],
        cwd=ROOT,
        capture_output=True,
        check=True,
    )
    files = []
    for raw in done.stdout.split(b"\0"):
        if not raw:
            continue
        rel = pathlib.Path(raw.decode("utf-8"))
        if "__pycache__" in rel.parts or rel.suffix == ".pyc":
            continue
        if not (ROOT / rel).is_file():
            raise SystemExit(f"missing tracked file: {rel}")
        files.append(rel)
    return sorted(files)


def sha256(path: pathlib.Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main() -> int:
    files = tracked_files()
    if not files:
        raise SystemExit("no tracked files found for the fused stack")

    shutil.rmtree(STAGE, ignore_errors=True)
    STAGE.mkdir(parents=True)

    digests: dict[str, str] = {}
    for rel in files:
        target = STAGE / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(ROOT / rel, target)
        digests[rel.as_posix()] = sha256(target)

    shutil.copy2(ROOT / "fusion" / "FUSED_STACK.md", STAGE / "README.md")
    (STAGE / "fusion" / "fused_stack.py").chmod(0o755)
    (STAGE / "zipchain" / "node.py").chmod(0o755)

    commit = subprocess.run(
        ["git", "rev-parse", "HEAD"], cwd=ROOT, capture_output=True, text=True, check=True
    ).stdout.strip()
    build = {
        "stack": "loveriver-entangle+zipchain+fusion",
        "commit": commit,
        "builtAt": dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat(),
        "files": len(digests),
        "sha256": digests,
    }
    (STAGE / "BUILD.json").write_text(json.dumps(build, indent=2) + "\n")

    def normalize(info: tarfile.TarInfo) -> tarfile.TarInfo:
        info.uid = 0
        info.gid = 0
        info.uname = "root"
        info.gname = "root"
        return info

    TARBALL.parent.mkdir(parents=True, exist_ok=True)
    with tarfile.open(TARBALL, "w:gz") as tar:
        tar.add(STAGE, arcname=ARCNAME, filter=normalize)

    print(f"staged {len(digests)} files in {STAGE.relative_to(ROOT)}")
    print(f"wrote {TARBALL.relative_to(ROOT)} ({TARBALL.stat().st_size} bytes)")
    print(f"sha256 {sha256(TARBALL)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
