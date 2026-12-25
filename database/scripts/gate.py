#!/usr/bin/env python3
"""
Pre-deploy gate.

Runs selftests and coins_check in sequence and exits with the highest-severity
child exit code.

Severity ordering (from coins_check.py):
    0 fresh (PASS) < 4 not-run < 1 stale (FAIL) < 3 blocked
    < 64 invalid-usage < 2 unreadable-timestamp

The gate exits with the code that is highest in this ordering.

The coins step reads the live endpoint named by COINS_URL (default
https://fiatgod.x10.mx/api/web9999/coins.php) and hands its HTTP status and
response body to coins_check.py with --http-status and --response-body. It also
reads the reported age from the body and passes --server-age when one is
present. A live endpoint that cannot be reached is BLOCKED (3), not a harness
error. COINS_HTTP_STATUS and COINS_RESPONSE_BODY can supply the same input
without a network request (used by the offline decision-table tests).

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

import argparse
import http.client
import json
import math
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone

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

DEFAULT_COINS_URL = "https://fiatgod.x10.mx/api/web9999/coins.php"
DEFAULT_COINS_TIMEOUT = 10.0
MAX_RESPONSE_BYTES = 256 * 1024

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


def resolve_coins_url(cli_value=None):
    """Return the live coins URL, from the CLI, COINS_URL, or documented default."""
    if cli_value:
        return cli_value.strip()
    value = os.environ.get("COINS_URL", "").strip()
    return value or DEFAULT_COINS_URL


def resolve_timeout(cli_value=None):
    """Return the live request timeout in seconds."""
    if cli_value is not None:
        if cli_value <= 0:
            raise ValueError("coins timeout must be positive")
        return float(cli_value)
    value = os.environ.get("COINS_TIMEOUT", "").strip()
    if value:
        try:
            seconds = float(value)
        except ValueError as exc:
            raise ValueError("coins timeout must be a number") from exc
        if seconds <= 0:
            raise ValueError("coins timeout must be positive")
        return seconds
    return DEFAULT_COINS_TIMEOUT


def _decode_body(raw, headers):
    charset = None
    if headers is not None:
        try:
            charset = headers.get_content_charset()
        except (AttributeError, LookupError):
            charset = None
    try:
        return raw.decode(charset or "utf-8", "replace")
    except LookupError:
        return raw.decode("utf-8", "replace")


def fetch_live_coins(url, timeout):
    """Fetch the live coins endpoint and return its status and body.

    HTTP error responses (including the documented 503) are inputs for
    coins_check.py, not transport failures. A transport failure raises
    RuntimeError so the caller can report BLOCKED.
    """
    request = urllib.request.Request(
        url,
        headers={
            "Accept": "application/json",
            "User-Agent": "fiatlord-pre-deploy-gate/1",
        },
    )
    headers = None
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            status = getattr(response, "status", None)
            if status is None:
                status = response.getcode()
            if status is None:
                status = 200
            headers = response.headers
            raw = response.read(MAX_RESPONSE_BYTES)
    except urllib.error.HTTPError as exc:
        status = exc.code
        headers = exc.headers
        try:
            raw = exc.read(MAX_RESPONSE_BYTES)
        finally:
            exc.close()
    except (urllib.error.URLError, OSError, ValueError, http.client.HTTPException) as exc:
        reason = getattr(exc, "reason", None) or str(exc)
        raise RuntimeError(reason) from exc

    response_date = headers.get("Date") if headers is not None else None
    return {
        "url": url,
        "status": int(status),
        "body": _decode_body(raw, headers),
        "response_date": response_date,
    }


def get_live_coins_input(url=None, timeout=None):
    """Return live status/body input, or supplied COINS_* input for offline tests."""
    url = resolve_coins_url(url)
    timeout = resolve_timeout(timeout)

    status_value = os.environ.get("COINS_HTTP_STATUS") or None
    body_value = os.environ.get("COINS_RESPONSE_BODY") or None
    if status_value is not None or body_value is not None:
        if status_value is None:
            status = 200
        else:
            try:
                status = int(status_value.strip())
            except ValueError as exc:
                raise RuntimeError("COINS_HTTP_STATUS must be an integer") from exc
        return {
            "url": url,
            "status": status,
            "body": body_value or "",
            "supplied": True,
        }

    return fetch_live_coins(url, timeout)


def _number(value):
    """Parse a finite non-negative number, or return None."""
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        number = float(value)
    elif isinstance(value, str):
        text = value.strip()
        if not text:
            return None
        try:
            number = float(text)
        except ValueError:
            return None
    else:
        return None
    if not math.isfinite(number) or number < 0:
        return None
    return number


def _response_date_epoch(value):
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        parsed = datetime.strptime(
            value.strip(), "%a, %d %b %Y %H:%M:%S GMT"
        ).replace(tzinfo=timezone.utc)
    except ValueError:
        return None
    return parsed.timestamp()


def extract_server_age(live):
    """Read coins age in seconds from a live response body, or return None.

    Accepts a top-level age_seconds, or coin rows with age_seconds or read_at
    epoch seconds measured against the body ts (or the Date header, or local
    time). When several rows are present the oldest reading is used, so one
    stale chain marks the coins input stale. A bare stale flag is not an age.
    """
    body = live.get("body")
    if not isinstance(body, str):
        return None
    try:
        payload = json.loads(body)
    except (TypeError, ValueError):
        return None
    if not isinstance(payload, dict):
        return None

    top_age = _number(payload.get("age_seconds"))
    if top_age is not None:
        return int(top_age)

    rows = payload.get("coins")
    if not isinstance(rows, list):
        return None
    base = _number(payload.get("ts"))
    if base is None:
        base = _response_date_epoch(live.get("response_date"))
    if base is None:
        base = time.time()

    ages = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        row_age = _number(row.get("age_seconds"))
        if row_age is None:
            read_at = _number(row.get("read_at"))
            if read_at is not None:
                row_age = max(0.0, base - read_at)
        if row_age is not None:
            ages.append(row_age)
    return int(max(ages)) if ages else None


def coins_check_command(base_cmd, live):
    """Build the coins_check command with the live status/body and any age."""
    cmd = list(base_cmd)
    cmd.extend(["--http-status", str(live.get("status", 200))])
    cmd.extend(["--response-body", str(live.get("body", ""))])
    age = extract_server_age(live)
    if age is not None:
        cmd.extend(["--server-age", str(age)])
    return cmd


def _log_safe_command(cmd):
    """Return argv for logging with the response body value omitted."""
    display = []
    hide_next = False
    for arg in cmd:
        if hide_next:
            display.append("<response-body>")
            hide_next = False
        elif arg == "--response-body":
            display.append(arg)
            hide_next = True
        else:
            display.append(arg)
    return display


def run_check(label, cmd):
    """Run a check via subprocess and return its exit code."""
    print(f"  [{label}] running: {' '.join(_log_safe_command(cmd))}", file=sys.stderr)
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


def main(argv=None):
    parser = argparse.ArgumentParser(description="Pre-deploy gate")
    parser.add_argument(
        "--coins-url",
        dest="coins_url",
        default=None,
        help="Live coins endpoint (default: COINS_URL or %s)" % DEFAULT_COINS_URL,
    )
    parser.add_argument(
        "--coins-timeout",
        type=float,
        default=None,
        help="Live coins endpoint timeout in seconds (default: %s)"
        % DEFAULT_COINS_TIMEOUT,
    )
    args = parser.parse_args(argv)

    try:
        coins_url = resolve_coins_url(args.coins_url)
        coins_timeout = resolve_timeout(args.coins_timeout)
    except ValueError as exc:
        print(f"Pre-deploy gate: BLOCKED: {exc}", file=sys.stderr)
        sys.exit(BLOCKED)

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

        if label == "coins_check":
            print(f"  [{label}] live input: {coins_url}", file=sys.stderr)
            try:
                live = get_live_coins_input(coins_url, coins_timeout)
            except RuntimeError as exc:
                print(
                    f"  [{label}] BLOCKED: live status/body unavailable from "
                    f"{coins_url}: {exc}",
                    file=sys.stderr,
                )
                codes.append(BLOCKED)
                continue
            if live.get("supplied"):
                print(f"  [{label}] using supplied HTTP status/body", file=sys.stderr)
            cmd = coins_check_command(cmd, live)

        codes.append(run_check(label, cmd))

    exit_code = highest_severity(*codes)
    print(f"Pre-deploy gate: exiting with code {exit_code} (highest severity)", file=sys.stderr)
    sys.exit(exit_code)


if __name__ == "__main__":
    main()
