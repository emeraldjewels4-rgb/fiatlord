#!/usr/bin/env python3.12
"""Build the self-hosted VPS bundle.

The bundle is the pinned Worker (copied verbatim, never edited here), the Node
host and its two shims, the staged dashboard from build/web, and the install
files from deploy/vps. `install.sh` expects this exact layout.

    ${PY:-python3.12} build/make_vps_bundle.py

Outputs:
    build/vps-stage/            the installed tree, ready to inspect
    build/loveriver-entangle-vps.tar.gz   the tarball to copy to the VPS

Both are build products and are not tracked. The Worker's own stamp and every
pinned shell byte are checked first, so a bundle cannot be built from a
half-updated checkout.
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
SOURCE = ROOT / "deploy" / "vps"
STAGE = ROOT / "build" / "vps-stage"
TARBALL = ROOT / "build" / "loveriver-entangle-vps.tar.gz"
WORKER = ROOT / "build" / "site-loveriver-entangle.worker.js"
# The Worker imports @supabase/supabase-js, so the host cannot run its source
# without node_modules. Ship the esbuild bundle `npm run build:worker` writes,
# which is the same file the Sites manifest deploys.
WORKER_BUNDLE = ROOT / "build" / "site-loveriver-entangle.worker.bundle.js"
SHIPPED = WORKER_BUNDLE if WORKER_BUNDLE.is_file() else WORKER
WEB = ROOT / "build" / "web"

FILES = [
    "server.mjs",
    "assets.mjs",
    "sqlite-store.mjs",
    "package.json",
    "env.example",
    "loveriver-entangle.service",
    "loveriver-entangle-alert.service",
    "report-failure.sh",
    # The live check runs from its own timer, because GitHub's schedule fires only
    # a small fraction of its ticks. Both units and the script must ship together.
    "live-check.sh",
    "loveriver-entangle-live-check.service",
    "loveriver-entangle-live-check.timer",
    # The daily backup runs from its own timer, and install.sh runs the same
    # script before a switch. The script and both units must ship together.
    "backup.sh",
    "loveriver-entangle-backup.service",
    "loveriver-entangle-backup.timer",
    "nginx.conf",
    "README.md",
    "install.sh",
    "migrate.sh",
]


def run(*args: str) -> None:
    done = subprocess.run(args, cwd=ROOT)
    if done.returncode != 0:
        raise SystemExit("failed: " + " ".join(args))


def sha256(path: pathlib.Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main() -> int:
    print(f"python {sys.version.split()[0]}", flush=True)
    if sys.version_info[:2] != (3, 12):
        print(
            f"FAIL requires Python 3.12, got "
            f"{sys.version_info.major}.{sys.version_info.minor}"
        )
        return 1
    run("node", "build/worker-id.mjs", "--check")
    run(sys.executable, ".github/check_shell_bytes.py")

    for name in FILES:
        if not (SOURCE / name).is_file():
            raise SystemExit("missing " + str(SOURCE / name))
    if not WORKER.is_file():
        raise SystemExit("missing " + str(WORKER))
    if not WEB.is_dir():
        raise SystemExit("missing " + str(WEB))

    shutil.rmtree(STAGE, ignore_errors=True)
    STAGE.mkdir(parents=True)

    for name in FILES:
        shutil.copy2(SOURCE / name, STAGE / name)
    (STAGE / "install.sh").chmod(0o755)
    (STAGE / "backup.sh").chmod(0o755)

    # Copied, not referenced: the VPS must run exactly the file the Sites
    # deployment uploads, and the bundle is the record of which file that was.
    shutil.copy2(SHIPPED, STAGE / "worker.js")
    shutil.copytree(WEB, STAGE / "public")

    index = STAGE / "public" / "index.html"
    build = {
        "worker": subprocess.run(
            ["node", "build/worker-id.mjs"],
            cwd=ROOT, capture_output=True, text=True, check=True,
        ).stdout.strip(),
        "assets": sha256(index)[:12],
        "indexSha256": sha256(index),
        "builtAt": dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat(),
        "node": ">=22.13",
    }
    (STAGE / "BUILD.json").write_text(json.dumps(build, indent=2) + "\n")

    def normalize(info: tarfile.TarInfo) -> tarfile.TarInfo:
        # Root-owned on extraction; mtimes are kept so an asset ETag changes
        # when its bytes do. install.sh re-owns the tree for the service.
        info.uid = 0
        info.gid = 0
        info.uname = "root"
        info.gname = "root"
        return info

    with tarfile.open(TARBALL, "w:gz") as tar:
        for path in sorted(STAGE.rglob("*")):
            tar.add(path, arcname=str(path.relative_to(STAGE)), filter=normalize)

    digest = sha256(TARBALL)
    files = sum(1 for p in STAGE.rglob("*") if p.is_file())
    print()
    print(f"bundle   {TARBALL.relative_to(ROOT)}  {files} files")
    print(f"size     {TARBALL.stat().st_size:,} bytes")
    print(f"sha256   {digest}")
    print(f"worker   {build['worker']}")
    print(f"assets   {build['assets']}")
    print("install  sudo tar -xzf loveriver-entangle-vps.tar.gz -C /tmp/loveriver-entangle && sudo /tmp/loveriver-entangle/install.sh")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
