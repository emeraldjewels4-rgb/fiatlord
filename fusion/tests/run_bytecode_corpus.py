"""Run the shared Fusion bytecode corpus on one or more VM runners.

The corpus lives in ``fusion/tests/bytecode_corpus``.  ``manifest.json`` lists
valid files with their exact expected stdout and broken files with the expected
error text.  Every runner must run each valid file and reject each broken file
before it writes any stdout.

Usage:
    python fusion/tests/run_bytecode_corpus.py --runner all --require-all
    python fusion/tests/run_bytecode_corpus.py --runner python --runner cpp
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CORPUS_DIR = Path(__file__).resolve().parent / "bytecode_corpus"
MANIFEST = CORPUS_DIR / "manifest.json"
RUNNERS = ("python", "bun", "cpp", "csharp", "visualbasic")


def load_manifest(path: Path = MANIFEST) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


def find_runner(name: str) -> Path | None:
    if name == "python":
        return Path(sys.executable)
    if name == "bun":
        runner = shutil.which("bun")
        return Path(runner) if runner else None
    if name == "cpp":
        explicit = os.environ.get("FUSION_CPP_RUNNER")
        candidates = [Path(explicit)] if explicit else []
        candidates += [
            ROOT / "build" / "fusion-bytecode-cpp.exe",
            ROOT / "build" / "fusion-bytecode-cpp",
            ROOT / "build" / "fusion-bytecode",
            ROOT / "build" / "native" / "fusion-bytecode-cpp.exe",
            ROOT / "fusion" / "native" / "cpp" / "build" / "fusion-bytecode.exe",
            ROOT / "fusion" / "native" / "cpp" / "build" / "fusion-bytecode",
        ]
        return next((path for path in candidates if path.is_file()), None)
    if name == "csharp":
        explicit = os.environ.get("FUSION_CSHARP_RUNNER")
        candidates = [Path(explicit)] if explicit else []
        for configuration in ("Debug", "Release"):
            for filename in ("Fusion.Bytecode.CSharp.exe", "Fusion.Bytecode.CSharp.dll"):
                candidates.append(
                    ROOT
                    / "fusion"
                    / "native"
                    / "managed"
                    / "CSharp"
                    / "bin"
                    / configuration
                    / "net8.0"
                    / filename
                )
        return next((path for path in candidates if path.is_file()), None)
    if name == "visualbasic":
        explicit = os.environ.get("FUSION_VISUALBASIC_RUNNER")
        candidates = [Path(explicit)] if explicit else []
        for configuration in ("Debug", "Release"):
            for filename in (
                "Fusion.Bytecode.VisualBasic.exe",
                "Fusion.Bytecode.VisualBasic.dll",
            ):
                candidates.append(
                    ROOT
                    / "fusion"
                    / "native"
                    / "managed"
                    / "VisualBasic"
                    / "bin"
                    / configuration
                    / "net8.0"
                    / filename
                )
        return next((path for path in candidates if path.is_file()), None)
    raise ValueError(f"unknown runner: {name}")


def runner_command(name: str, runner: Path, fixture: Path) -> list[str]:
    if name == "python":
        return [str(runner), "-m", "fusion", "--run-bytecode", str(fixture)]
    if name == "bun":
        return [str(runner), str(ROOT / "fusion" / "js" / "fus1-vm.ts"), str(fixture)]
    if runner.suffix.lower() == ".dll":
        return ["dotnet", str(runner), str(fixture)]
    return [str(runner), str(fixture)]


def run_fixture(name: str, runner: Path, fixture: Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        runner_command(name, runner, fixture),
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=False,
    )


def check_runner(
    name: str,
    runner: Path,
    manifest: dict,
    verbose: bool = False,
) -> tuple[int, int, list[str]]:
    failures: list[str] = []
    for case in manifest["valid"]:
        fixture = CORPUS_DIR / case["file"]
        if not fixture.is_file():
            failures.append(f"{case['file']}: missing file")
            continue
        completed = run_fixture(name, runner, fixture)
        if completed.returncode != 0:
            failures.append(
                f"{case['file']}: expected exit 0, got {completed.returncode}: "
                f"{completed.stderr.strip()}"
            )
        elif completed.stdout != case["stdout"]:
            failures.append(
                f"{case['file']}: expected stdout {case['stdout']!r}, "
                f"got {completed.stdout!r}"
            )
        elif verbose:
            print(f"ok   {name:11} {case['file']}")

    for case in manifest["invalid"]:
        fixture = CORPUS_DIR / case["file"]
        if not fixture.is_file():
            failures.append(f"{case['file']}: missing file")
            continue
        completed = run_fixture(name, runner, fixture)
        output = completed.stderr + completed.stdout
        if completed.returncode == 0:
            failures.append(
                f"{case['file']}: expected a nonzero exit, got 0 (stdout {completed.stdout!r})"
            )
        elif completed.stdout:
            failures.append(
                f"{case['file']}: broken file printed stdout before failing: "
                f"{completed.stdout!r}"
            )
        elif case["error"] not in output:
            failures.append(
                f"{case['file']}: expected error {case['error']!r} in {output!r}"
            )
        elif verbose:
            print(f"ok   {name:11} {case['file']}")

    return len(manifest["valid"]), len(manifest["invalid"]), failures


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--runner",
        action="append",
        choices=(*RUNNERS, "all"),
        help="runner to check; repeat the option or use 'all' (default: all)",
    )
    parser.add_argument(
        "--require-all",
        action="store_true",
        help="fail instead of skipping when a requested runner is not available",
    )
    parser.add_argument("--verbose", action="store_true", help="print each passing fixture")
    args = parser.parse_args(argv)

    selected: list[str] = []
    for requested in args.runner or ["all"]:
        for name in RUNNERS if requested == "all" else (requested,):
            if name not in selected:
                selected.append(name)

    manifest = load_manifest()
    if not manifest.get("valid") or not manifest.get("invalid"):
        print("bytecode corpus manifest must list valid and invalid files", file=sys.stderr)
        return 1

    failed = False
    for name in selected:
        runner = find_runner(name)
        if runner is None:
            message = f"{name}: runner is not available"
            if args.require_all:
                print(f"ERROR: {message}", file=sys.stderr)
                failed = True
            else:
                print(f"{name}: skipped ({message})")
            continue
        valid_count, invalid_count, failures = check_runner(
            name, runner, manifest, verbose=args.verbose
        )
        if failures:
            failed = True
            for failure in failures:
                print(f"FAIL {name}: {failure}", file=sys.stderr)
        else:
            print(f"{name}: {valid_count} valid and {invalid_count} broken files passed")

    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
