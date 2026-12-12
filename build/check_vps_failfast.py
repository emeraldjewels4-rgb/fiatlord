#!/usr/bin/env python3.12
"""Boot the host with an unusable DATA_DIR and require a fast, clear exit.

`check_vps_host.py` proves the host serves the contract when its snapshot store
opens. This check is the other half: the state an operator is actually in at
failover time, when the data directory is corrupt or not writable. A process
that hangs there is worse than one that dies, because systemd keeps it "active"
while every request times out, and nobody sees why.

    python build/check_vps_failfast.py

It starts `build/vps-stage/server.mjs` twice:

  * `DATA_DIR` holding a garbage `prices.sqlite`;
  * `DATA_DIR` read-only (skipped only when the check runs as root, where the
    permission bits do not deny the write).

Each boot must exit within the timeout with status 1 and print one line naming
the store it could not open:

    fatal: cannot open the snapshot store at <DATA_DIR>: <reason>

Exit 0 only when both cases fail closed instead of hanging.
"""

from __future__ import annotations

import os
import pathlib
import shutil
import subprocess
import sys
import tempfile

ROOT = pathlib.Path(__file__).resolve().parents[1]
BUILD = ROOT / "build"
STAGE = BUILD / "vps-stage"
SERVER = STAGE / "server.mjs"

BOOT_TIMEOUT = 20.0
FATAL_PREFIX = "fatal: cannot open the snapshot store at "

failures: list[str] = []


def fail(message: str) -> None:
    failures.append(message)
    print(f"FAIL {message}")


def ok(message: str) -> None:
    print(f"ok   {message}")


def tail(text: str, lines: int = 20) -> str:
    kept = [line for line in text.strip().splitlines() if line.strip()][-lines:]
    return "\n".join("     " + line for line in kept)


def build_stage() -> bool:
    """Rebuild from the checkout: an existing stage can predate a shim edit."""
    done = subprocess.run(
        [sys.executable, str(BUILD / "make_vps_bundle.py")],
        cwd=ROOT,
        capture_output=True,
        text=True,
    )
    if done.returncode != 0:
        fail("bundle build failed")
        print(tail(done.stdout + done.stderr))
        return False
    return True


def boot(data_dir: pathlib.Path) -> tuple[bool, int | None, str]:
    """Start the host; return (exited, code, combined output)."""
    env = dict(os.environ)
    env.update(
        {
            "HOST": "127.0.0.1",
            "PORT": "0",
            "DATA_DIR": str(data_dir),
            "PUBLIC_DIR": str(STAGE / "public"),
        }
    )
    proc = subprocess.Popen(
        ["node", str(SERVER)],
        cwd=str(STAGE),
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    try:
        output, _ = proc.communicate(timeout=BOOT_TIMEOUT)
        return True, proc.returncode, output
    except subprocess.TimeoutExpired:
        proc.kill()
        output, _ = proc.communicate()
        return False, proc.returncode, output


def check_case(label: str, data_dir: pathlib.Path, exited: bool, code: int | None, output: str) -> None:
    if not exited:
        fail(f"{label}: host was still running after {BOOT_TIMEOUT:.0f}s instead of failing")
        print(tail(output))
        return
    ok(f"{label}: host exited instead of hanging")

    if code != 1:
        fail(f"{label}: host exited {code}, expected 1")
    else:
        ok(f"{label}: exit status 1")

    expected = f"{FATAL_PREFIX}{data_dir}: "
    start = output.find(expected)
    if start == -1:
        fail(f"{label}: no clear fatal line naming {data_dir}")
        print(tail(output))
        return
    reason = output[start + len(expected):].splitlines()[0].strip()
    if not reason:
        fail(f"{label}: fatal line gives no reason")
    else:
        ok(f"{label}: reports the cause ({reason[:90]})")


def main() -> int:
    print(f"python {sys.version.split()[0]}", flush=True)
    if sys.version_info[:2] != (3, 12):
        print(
            f"FAIL requires Python 3.12, got "
            f"{sys.version_info.major}.{sys.version_info.minor}"
        )
        return 1
    if shutil.which("node") is None:
        fail("node is not on PATH; the host cannot be booted")
        return 1
    if not build_stage():
        return 1
    if not SERVER.is_file():
        fail(f"{SERVER.relative_to(ROOT)} is missing")
        return 1

    workdir = pathlib.Path(tempfile.mkdtemp(prefix="loveriver-entangle-failfast-check-"))
    try:
        corrupt = workdir / "corrupt-data"
        corrupt.mkdir()
        (corrupt / "prices.sqlite").write_bytes(b"this is not a sqlite database\n" * 256)
        exited, code, output = boot(corrupt)
        check_case("corrupt snapshot store", corrupt, exited, code, output)

        readonly = workdir / "readonly-data"
        readonly.mkdir()
        readonly.chmod(0o500)
        try:
            if os.access(readonly, os.W_OK):
                print(
                    "note read-only DATA_DIR: skipped because this user (root) can write "
                    "to a 0500 directory; CI runs unprivileged and exercises it"
                )
            else:
                exited, code, output = boot(readonly)
                check_case("read-only DATA_DIR", readonly, exited, code, output)
        finally:
            readonly.chmod(0o700)

        if failures:
            print(f"\n{len(failures)} check(s) failed: an unusable DATA_DIR does not fail closed.")
            return 1
        print("\nall VPS fail-fast checks passed")
        return 0
    finally:
        shutil.rmtree(workdir, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
