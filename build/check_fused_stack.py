#!/usr/bin/env python3
"""Build the fused stack tarball, extract it, and verify it runs on its own.

    python3 build/check_fused_stack.py

The check uses the shipped artefact, not the repo tree. Exit 0 means every
focused check passed from the extracted bundle.

PHP lint runs on every shipped PHP file. Local checks keep PHP optional: when
the PHP CLI is missing the lint is skipped with a note. The automated release
check requires PHP: in CI (CI or GITHUB_ACTIONS is set) or with --require-php,
a missing PHP CLI fails the check. Set PHP_BIN to use a specific PHP binary.
"""
from __future__ import annotations

import argparse
import os
import pathlib
import shutil
import subprocess
import sys
import tarfile
import tempfile

ROOT = pathlib.Path(__file__).resolve().parents[1]
TARBALL = ROOT / "build" / "loveriver-fused-stack.tar.gz"
ARCNAME = "loveriver-fused-stack"

failures: list[str] = []


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Check the fused stack bundle.")
    parser.add_argument(
        "--require-php",
        action="store_true",
        help="fail when the PHP CLI is missing; the automated release check passes this",
    )
    parser.add_argument(
        "--allow-dirty",
        action="store_true",
        help="pass --allow-dirty to the bundle build and record dirty: true in BUILD.json",
    )
    return parser.parse_args(argv)


def in_ci() -> bool:
    for name in ("CI", "GITHUB_ACTIONS"):
        value = os.environ.get(name, "").strip().lower()
        if value and value not in ("0", "false", "no", "off"):
            return True
    return False


def php_binary() -> str | None:
    php = os.environ.get("PHP_BIN") or shutil.which("php")
    if php and shutil.which(php) is None and not pathlib.Path(php).is_file():
        return None
    return php


def lint_php(base: pathlib.Path, require_php: bool) -> None:
    php = php_binary()
    if not php:
        message = "php CLI not found on PATH; install php-cli or set PHP_BIN"
        if require_php:
            fail("php lint", message)
        else:
            print(f"skip php lint ({message}; local checks keep PHP optional)", flush=True)
        return
    php_files = sorted(list(base.glob("deploy/x10hosting/api/zipchain/**/*.php")) + list(base.glob("scripts/templates/*.php")))
    bad = []
    for path in php_files:
        done = subprocess.run([php, "-l", str(path)], capture_output=True, text=True)
        if done.returncode != 0:
            bad.append(done.stdout + done.stderr)
    if bad:
        fail("php lint", "\n".join(bad))
    else:
        ok(f"php lint ({len(php_files)} files)")


def ok(message: str) -> None:
    print(f"ok   {message}", flush=True)


def fail(message: str, detail: str = "") -> None:
    failures.append(message)
    print(f"FAIL {message}", flush=True)
    if detail.strip():
        print("\n".join("     " + line for line in detail.strip().splitlines()[-25:]), flush=True)


def run(label: str, args: list[str], cwd: pathlib.Path, stdin: str | None = None,
        env: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
    done = subprocess.run(args, cwd=cwd, input=stdin, text=True, capture_output=True, env=env)
    if done.returncode == 0:
        ok(label)
    else:
        fail(label, done.stdout + "\n" + done.stderr)
    return done


def extract_bundle(tar: tarfile.TarFile, dest: pathlib.Path) -> None:
    """Extract the bundle; Python before 3.12 needs a manual member check."""
    try:
        tar.extractall(dest, filter="data")
    except TypeError:
        # Python before 3.12 has no extraction filter; refuse unsafe members first.
        for member in tar.getmembers():
            name = pathlib.PurePosixPath(member.name)
            if name.is_absolute() or ".." in name.parts or member.issym() or member.islnk():
                raise SystemExit(f"unsafe tar member: {member.name}")
        tar.extractall(dest)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(sys.argv[1:] if argv is None else argv)
    require_php = args.require_php or in_ci()
    build_args = [sys.executable, str(ROOT / "build" / "make_fused_stack_bundle.py")]
    if args.allow_dirty:
        build_args.append("--allow-dirty")
    built = subprocess.run(
        build_args,
        cwd=ROOT, capture_output=True, text=True,
    )
    if built.returncode != 0:
        fail("build fused stack bundle", built.stdout + "\n" + built.stderr)
        return 1
    ok("build fused stack bundle")

    temp = pathlib.Path(tempfile.mkdtemp(prefix="fused-stack-check-"))
    try:
        with tarfile.open(TARBALL, "r:gz") as tar:
            extract_bundle(tar, temp)
        base = temp / ARCNAME
        if not base.is_dir():
            fail("extract bundle root", f"missing {ARCNAME}/")
            return 1
        ok("extract bundle")

        run("python compile", [sys.executable, "-m", "compileall", "-q", "fusion", "zipchain"], base)

        sample = "0\ngenesis\n999999705005658\n0\nZPC\n0\n"
        fused = run(
            "fusion fused_chains example",
            [sys.executable, "-m", "fusion", "fusion/examples/fused_chains.fusion"],
            base, stdin=sample,
        )
        for needle in ("Fused stack: Loveriver Entangle + ZipChain", "Loveriver height: 0", "ZipChain height: 0"):
            if needle not in fused.stdout:
                fail("fusion fused_chains output", fused.stdout)
                break
        else:
            ok("fusion fused_chains output")

        demo = run("fused_stack --demo", [sys.executable, "fusion/fused_stack.py", "--demo"], base)
        for needle in ("Loveriver height:", "ZipChain ZPC mined supply:"):
            if needle not in demo.stdout:
                fail("fused_stack --demo output", demo.stdout)
                break
        else:
            ok("fused_stack --demo output")

        zc = base / "zipchain"
        run("zipchain python tests", [sys.executable, "-m", "unittest", "discover", "-s", "tests"], zc)
        env = {"PATH": "/usr/local/bin:/usr/bin:/bin", "PYTHONPATH": "."}
        run("zipchain bridge tests", [sys.executable, "-m", "unittest", "tests.test_bridge"], zc, env=env)

        run("worker secp256k1 check", ["node", "zipchain-worker/test/secp256k1.check.mjs"], base)
        run("worker bridge check", ["node", "zipchain-worker/test/bridge.check.mjs"], base)

        chain = base / "chain"
        deps = ROOT / "chain" / "node_modules"
        if deps.is_dir() and not (chain / "node_modules").exists():
            (chain / "node_modules").symlink_to(deps, target_is_directory=True)
            print("note chain dependencies linked from the checkout", flush=True)
        chain_env = os.environ.copy()
        chain_env["CONFIG_PINS_FALLBACK_ROOT"] = str(ROOT)
        run(
            "chain coins/config/state/pin tests",
            [
                "node",
                "--test",
                "--test-concurrency=1",
                "test/coins.test.ts",
                "test/config.test.ts",
                "test/state.test.ts",
                "test/config-pins.test.ts",
            ],
            chain,
            env=chain_env,
        )

        lint_php(base, require_php)
    finally:
        shutil.rmtree(temp, ignore_errors=True)

    if failures:
        print(f"FAILED {len(failures)} check(s): " + "; ".join(failures))
        return 1
    print("all fused stack checks passed")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
