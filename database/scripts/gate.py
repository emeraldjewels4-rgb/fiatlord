#!/usr/bin/env python3
"""
Pre-deploy gate.

Runs selftests and coins_check in sequence and exits with the highest-severity
child exit code.

Severity ordering (from coins_check.py):
    0 fresh (PASS) < 4 not-run < 1 stale (FAIL) < 3 blocked
    < 64 invalid-usage < 2 unreadable-timestamp

The gate exits with the code that is highest in this ordering.

Two conditions are reported as 2 HARNESS ERROR rather than 4 NOT RUN, because
neither is a check that can start running once the machine is reachable:

  * a step whose script is absent from this repository. The gate names the
    missing path itself instead of letting the interpreter's own "can't open
    file" traceback stand in for it, and never lets the step count as merely
    not-run -- a 4 ranks below a failure, so the gate could otherwise pass
    without that check ever existing.
  * a step that could not be launched at all (no interpreter, no permission).
    A 4 there would report "not run" for a check the gate never attempted.

The explorer probe is not a step. This repository carries no explorer endpoint,
payload shape or credential, so a probe written here could only be a stub that
always passes -- worse than no check, because the gate would then report a
verdict nothing produced. It stays an operator-supplied machine command, and
deploy/DEPOSIT.md records the decision. The shell gate in
deploy/bootstrap-deploy.sh runs the same two steps, so the two implementations
cannot disagree about which checks the gate is.
"""

import os
import subprocess
import sys

# Exit codes shared with coins_check.py and the shell gate.
PASS = 0
FAIL = 1
HARNESS_ERROR = 2
BLOCKED = 3
NOT_RUN = 4
USAGE = 64

# Severity ordering: index = severity rank, higher index = more severe
SEVERITY = [PASS, NOT_RUN, FAIL, BLOCKED, USAGE, HARNESS_ERROR]

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# (label, script the step needs, command to run). The script is checked for
# existence before the step runs; None means the step has no script of its own.
STEPS = (
    (
        "selftests",
        None,
        [sys.executable, "-m", "pytest", "scripts/test_coins_check.py", "-v"],
    ),
    (
        "coins_check",
        "scripts/coins_check.py",
        [sys.executable, "scripts/coins_check.py", "--coins-check"],
    ),
)


def rank(code):
    """Return the severity rank of an exit code; lower rank = less severe."""
    try:
        return SEVERITY.index(code)
    except ValueError:
        return len(SEVERITY)  # unknown codes go after known ones


def highest_severity(*codes):
    """Return the exit code with the highest severity among the given codes."""
    if not codes:
        return PASS
    return max(codes, key=rank)


def find_missing_script(script):
    """Return the absolute path of a step's script when it is absent, else None."""
    if script is None:
        return None
    path = os.path.join(REPO_ROOT, script)
    return None if os.path.isfile(path) else path


def run_check(label, cmd):
    """Run a check via subprocess and return its exit code."""
    print(f"  [{label}] running: {' '.join(cmd)}", file=sys.stderr)
    try:
        result = subprocess.run(cmd, capture_output=True, text=True)
        code = result.returncode
        print(f"  [{label}] exit code: {code}", file=sys.stderr)
        return code
    except OSError as e:
        # The check never started: no interpreter, no permission, no path.
        # That is a broken gate, not a check that is merely not-run.
        print(f"  [{label}] HARNESS ERROR: could not be launched: {e}", file=sys.stderr)
        return HARNESS_ERROR


def main():
    codes = []

    for label, script, cmd in STEPS:
        missing = find_missing_script(script)
        if missing is not None:
            print(
                f"  [{label}] HARNESS ERROR: {script} is not in this repository "
                f"(looked for {missing}); the gate cannot verify this step, and "
                f"reporting it as not-run would let the gate pass without it",
                file=sys.stderr,
            )
            codes.append(HARNESS_ERROR)
            continue
        codes.append(run_check(label, cmd))

    exit_code = highest_severity(*codes)
    print(f"Pre-deploy gate: exiting with code {exit_code} (highest severity)", file=sys.stderr)
    sys.exit(exit_code)


if __name__ == "__main__":
    main()
