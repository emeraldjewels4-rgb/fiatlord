#!/usr/bin/env python3
"""Build the local fused stack bundle.

Stages the merged Loveriver Entangle, ZipChain and Fusion sources from the
tracked files in this checkout, then packs them into a tarball.

    python3 build/make_fused_stack_bundle.py [--allow-dirty]

The build refuses a dirty stack worktree by default, so BUILD.json names a
clean commit. Pass --allow-dirty or set FUSED_STACK_ALLOW_DIRTY=1 to build from
local changes; BUILD.json then records "dirty": true.

Outputs (build products, not tracked):
    build/fused-stack/                  staged tree, ready to inspect
    build/loveriver-fused-stack.tar.gz  tarball to copy to the Debian host
"""
from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import os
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


def dirty_files() -> list[str]:
    done = subprocess.run(
        ["git", "status", "--porcelain", "--untracked-files=all", "--", *PATHSPECS],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=True,
    )
    return [line for line in done.stdout.splitlines() if line.strip()]


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Build the local fused stack bundle.")
    parser.add_argument(
        "--allow-dirty",
        action="store_true",
        help="allow a dirty stack worktree and record dirty: true in BUILD.json",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    env_allow = os.environ.get("FUSED_STACK_ALLOW_DIRTY", "").strip().lower()
    allow_dirty = args.allow_dirty or env_allow in ("1", "true", "yes", "on")
    dirty = dirty_files()
    if dirty and not allow_dirty:
        sample = "; ".join(dirty[:5])
        more = f" (+{len(dirty) - 5} more)" if len(dirty) > 5 else ""
        raise SystemExit(
            f"dirty stack worktree: {sample}{more}. Commit the changes or pass --allow-dirty "
            "(or set FUSED_STACK_ALLOW_DIRTY=1) to build with dirty: true in BUILD.json."
        )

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
        "dirty": bool(dirty),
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
    if dirty:
        print(f"note dirty stack worktree ({len(dirty)} path(s)); BUILD.json records dirty: true", flush=True)
    print(f"wrote {TARBALL.relative_to(ROOT)} ({TARBALL.stat().st_size} bytes)")
    print(f"sha256 {sha256(TARBALL)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
