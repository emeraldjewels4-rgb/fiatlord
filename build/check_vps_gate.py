#!/usr/bin/env python3
"""Prove the README's sha256sum gate stops the VPS install on a bad tarball.

`deploy/vps/README.md` tells the operator to run this chain from the directory
holding the tarball and its `.sha256`:

    sha256sum -c fiatlord-vps.tar.gz.sha256 \\
      && sudo mkdir -p /tmp/fiatlord \\
      && sudo tar -xzf fiatlord-vps.tar.gz -C /tmp/fiatlord \\
      && sudo /tmp/fiatlord/install.sh

This check extracts that chain from the README and runs it in a temporary
directory. `/tmp/fiatlord` is rewritten into that directory, and `sudo` is a
shim on PATH, so the real host is never touched. The tarball's `install.sh` is
a marker that writes a sentinel file in the work directory when it runs.

    python build/check_vps_gate.py

Exit 0 only when:
  * a matching checksum extracts the tarball and runs install.sh;
  * a mismatched checksum exits non-zero, extracts nothing and never runs
    install.sh.
"""

from __future__ import annotations

import hashlib
import io
import os
import pathlib
import re
import subprocess
import sys
import tarfile
import tempfile

ROOT = pathlib.Path(__file__).resolve().parents[1]
README = ROOT / "deploy" / "vps" / "README.md"
SENTINEL = "install-ran.marker"


# The exact shape of the documented gate. Any other change to the README's
# chain fails here instead of matching a different command by accident.
EXPECTED_CHAIN = [
    "sha256sum -c fiatlord-vps.tar.gz.sha256 \\",
    "  && sudo mkdir -p /tmp/fiatlord \\",
    "  && sudo tar -xzf fiatlord-vps.tar.gz -C /tmp/fiatlord \\",
    "  && sudo /tmp/fiatlord/install.sh",
]


def documented_chain() -> str:
    text = README.read_text(encoding="utf-8")
    blocks = re.findall(r"```bash\n(.*?)```", text, re.S)
    chains = [b for b in blocks if "sha256sum -c fiatlord-vps.tar.gz.sha256" in b]
    if len(chains) != 1:
        raise SystemExit(
            f"gate: expected exactly one sha256sum chain in deploy/vps/README.md, found {len(chains)}"
        )
    lines = [line.rstrip() for line in chains[0].strip().splitlines()]
    if lines != EXPECTED_CHAIN:
        raise SystemExit(
            "gate: documented chain changed shape; update EXPECTED_CHAIN and the "
            "README together\n" + "\n".join(lines)
        )
    return "\n".join(lines) + "\n"


def make_bundle(workdir: pathlib.Path) -> None:
    """Write a tarball whose install.sh drops SENTINEL in the work directory."""
    script = f'#!/bin/sh\ntouch "$(dirname "$0")/../{SENTINEL}"\n'.encode()
    tar_path = workdir / "fiatlord-vps.tar.gz"
    with tarfile.open(tar_path, "w:gz") as tar:
        info = tarfile.TarInfo("install.sh")
        info.size = len(script)
        info.mode = 0o755
        tar.addfile(info, io.BytesIO(script))
    digest = hashlib.sha256(tar_path.read_bytes()).hexdigest()
    (workdir / "fiatlord-vps.tar.gz.sha256").write_text(f"{digest}  fiatlord-vps.tar.gz\n")


def run_chain(workdir: pathlib.Path, chain: str, shim_dir: pathlib.Path) -> int:
    shim = shim_dir / "sudo"
    shim.write_text('#!/bin/sh\nexec "$@"\n')
    shim.chmod(0o755)
    command = chain.replace("/tmp/fiatlord", str(workdir / "fiatlord"))
    env = dict(os.environ, PATH=f"{shim_dir}{os.pathsep}{os.environ['PATH']}")
    result = subprocess.run(["bash", "-c", command], cwd=workdir, env=env,
                            capture_output=True, text=True)
    if result.stderr:
        print(result.stderr.rstrip())
    return result.returncode


def main() -> int:
    chain = documented_chain()
    with tempfile.TemporaryDirectory(prefix="vps-gate-") as tmp:
        base = pathlib.Path(tmp)
        shim_dir = base / "bin"
        shim_dir.mkdir()

        good = base / "good"
        good.mkdir()
        make_bundle(good)
        code = run_chain(good, chain, shim_dir)
        if code != 0 or not (good / SENTINEL).exists():
            print(f"gate: matching checksum did not run install.sh (exit {code})")
            return 1

        bad = base / "bad"
        bad.mkdir()
        make_bundle(bad)
        with (bad / "fiatlord-vps.tar.gz").open("ab") as fh:
            fh.write(b"tampered")
        code = run_chain(bad, chain, shim_dir)
        if code == 0:
            print("gate: mismatched checksum exited 0")
            return 1
        if (bad / "fiatlord").exists():
            print("gate: mismatched checksum still extracted the tarball")
            return 1
        if (bad / SENTINEL).exists():
            print("gate: mismatched checksum still ran install.sh")
            return 1

    print(f"gate: sha256sum chain stops before extraction on a bad checksum (exit {code})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
