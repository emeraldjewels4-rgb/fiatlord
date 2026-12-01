#!/usr/bin/env python3
"""
coins_check.py -- --coins-check implementation per 80-row table design.

Exit codes:
    0  fresh                  age <= max_age (default 86400)
    1  stale                  age > max_age
    2  unreadable-timestamp   no usable timestamp (missing, unparseable, negative)
    3  blocked                HTTP 503 + body contains "refresh is not configured"
    4  not-run                gate-level only; never produced by a single check
    64 invalid-usage          bad arguments / invalid input

Parsing order:
    1. server age field
    2. updatedAt (DB) against the response Date header -- both server-side, so
       local clock skew cannot affect the result
    3. local clock (COINS_LOCAL_AGE), last resort
    -> no usable timestamp -> exit 2
    -> a negative delta from step 2 (the two server-side clocks disagree)
       is unusable, not fresh; steps 1 and 3 merely skip on a negative value
       and let the next source answer

JSON status vocabulary:
    fresh, stale, unreadable-timestamp, blocked, harness-error,
    not-run, invalid-usage

Gate aggregation orders child exit codes by severity, low to high:
    0 fresh (PASS) < 4 not-run < 1 stale (FAIL) < 3 blocked
    < 64 invalid-usage < 2 unreadable-timestamp

The gate returns the highest-severity child code unmodified.

Duration format: always Hh Mm Ss. Millisecond durations floor to whole
seconds, and a floored 0 is compared normally, so a row written moments ago
reports fresh rather than an error.
"""

import argparse
import json
import os
import sys
from datetime import datetime, timezone

# -- Exit codes ---------------------------------------------------------------
EXIT_FRESH = 0
EXIT_STALE = 1
EXIT_UNREADABLE = 2
EXIT_BLOCKED = 3
EXIT_NOT_RUN = 4
EXIT_USAGE = 64

# -- Default max age ----------------------------------------------------------
DEFAULT_MAX_AGE = 86400  # 24 hours


def fmt_duration(seconds: int) -> str:
    """Format seconds as Hh Mm Ss (always all three components)."""
    if seconds < 0:
        seconds = 0
    h = seconds // 3600
    m = (seconds % 3600) // 60
    s = seconds % 60
    return f"{h}h {m}m {s}s"


def parse_age(server_age=None, db_updated_at=None, response_date=None):
    """
    Determine age in seconds using the parsing order above.

    Returns (age_seconds, source), or (None, None) when no source is usable.
    """
    # 1. Server-reported age is authoritative.
    if server_age is not None:
        try:
            seconds = int(server_age)
        except (ValueError, TypeError):
            pass
        else:
            # A negative age cannot be stale-checked. Skip this source and let
            # a later one answer rather than discarding a good measurement.
            if seconds >= 0:
                return seconds, "server"

    # 2. DB updatedAt against the response Date header. Both timestamps come
    #    from the server side, so the local clock is not involved. The delta is
    #    left signed: if it is negative the row was updated after the response
    #    (or the two server clocks disagree), so abs() would manufacture a
    #    plausible duration out of an untrustworthy measurement.
    if db_updated_at is not None and response_date is not None:
        try:
            if isinstance(db_updated_at, str):
                db_ts = datetime.fromisoformat(db_updated_at.replace("Z", "+00:00"))
            else:
                db_ts = db_updated_at
            if isinstance(response_date, str):
                resp_ts = datetime.strptime(response_date, "%a, %d %b %Y %H:%M:%S GMT")
                resp_ts = resp_ts.replace(tzinfo=timezone.utc)
            else:
                resp_ts = response_date
            if db_ts.tzinfo is None:
                db_ts = db_ts.replace(tzinfo=timezone.utc)
            delta = (resp_ts - db_ts).total_seconds()
            # A negative delta stops the chain: falling through to the local
            # clock would hide the disagreement between the two server clocks.
            return (int(delta), "updated_at_vs_date") if delta >= 0 else (None, None)
        except (TypeError, ValueError, AttributeError):
            pass

    # 3. Local clock, last resort. Nothing follows this source, so every
    #    unusable value returns here rather than falling out of the block.
    local_age = os.environ.get("COINS_LOCAL_AGE")
    if local_age:
        try:
            seconds = int(local_age)
        except (TypeError, ValueError):
            return None, None
        if seconds < 0:
            return None, None  # negative local age is unusable, not fresh
        return seconds, "local_clock"

    return None, None


def coins_check(
    server_age=None,
    db_updated_at=None,
    response_date=None,
    http_status=None,
    response_body=None,
    max_age=DEFAULT_MAX_AGE,
    json_output=False,
):
    """Run the coins check per the 80-row table design.

    Returns (exit_code, result_dict).
    """
    result = {
        "max_age_seconds": max_age,
        "max_age_formatted": fmt_duration(max_age),
    }

    # -- Validate max_age -----------------------------------------------------
    if not isinstance(max_age, (int, float)) or max_age < 0:
        result["status"] = "invalid-usage"
        result["exit_code"] = EXIT_USAGE
        result["error"] = "max_age must be a non-negative integer"
        if json_output:
            print(json.dumps(result, indent=2))
        return EXIT_USAGE, result

    # -- Parse age ------------------------------------------------------------
    age, source = parse_age(server_age, db_updated_at, response_date)

    if age is None:
        result["status"] = "unreadable-timestamp"
        result["exit_code"] = EXIT_UNREADABLE
        result["age_seconds"] = None
        result["age_formatted"] = None
        result["stale"] = None
        result["source"] = None
        if json_output:
            print(json.dumps(result, indent=2))
        return EXIT_UNREADABLE, result

    # Floor milliseconds to whole seconds. A zero is not an error: a row
    # written moments ago floors to 0 and is legitimately fresh.
    age = int(age)

    result["age_seconds"] = age
    result["age_formatted"] = fmt_duration(age)
    result["source"] = source

    # -- Blocked is checked before staleness ----------------------------------
    if (
        http_status == 503
        and response_body
        and "refresh is not configured" in response_body.lower()
    ):
        result["status"] = "blocked"
        result["exit_code"] = EXIT_BLOCKED
        result["stale"] = None
        result["refresh_configured"] = False
        result["blocked_reason"] = "refresh-not-configured"
        if json_output:
            print(json.dumps(result, indent=2))
        return EXIT_BLOCKED, result

    # -- Stale ----------------------------------------------------------------
    if age > max_age:
        result["status"] = "stale"
        result["exit_code"] = EXIT_STALE
        result["stale"] = True
        result["refresh_configured"] = True
        if json_output:
            print(json.dumps(result, indent=2))
        return EXIT_STALE, result

    # -- Fresh ----------------------------------------------------------------
    result["status"] = "fresh"
    result["exit_code"] = EXIT_FRESH
    result["stale"] = False
    result["refresh_configured"] = True
    if json_output:
        print(json.dumps(result, indent=2))
    return EXIT_FRESH, result


def main():
    parser = argparse.ArgumentParser(
        description="Coins check per 80-row table design",
        usage="%(prog)s --coins-check [options]",
    )
    parser.add_argument(
        "--coins-check",
        action="store_true",
        help="Run the coins check (exit codes per 80-row table design)",
    )
    parser.add_argument(
        "--max-age",
        type=int,
        default=DEFAULT_MAX_AGE,
        help=f"Max age in seconds (default {DEFAULT_MAX_AGE})",
    )
    parser.add_argument(
        "--server-age",
        type=int,
        default=None,
        help="Server-reported age in seconds",
    )
    parser.add_argument(
        "--db-updated-at",
        type=str,
        default=None,
        help="DB updatedAt timestamp (ISO 8601)",
    )
    parser.add_argument(
        "--response-date",
        type=str,
        default=None,
        help="HTTP Date response header",
    )
    parser.add_argument(
        "--http-status",
        type=int,
        default=None,
        help="HTTP status code (503 detects blocked)",
    )
    parser.add_argument(
        "--response-body",
        type=str,
        default=None,
        help="HTTP response body (503 detection)",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="Emit JSON status vocabulary",
    )

    args = parser.parse_args()

    # -- Usage validation -----------------------------------------------------
    if not args.coins_check:
        if args.json:
            print(json.dumps({
                "status": "invalid-usage",
                "exit_code": EXIT_USAGE,
                "error": "Missing --coins-check flag",
            }, indent=2))
        else:
            print("Usage: coins_check.py --coins-check [options]", file=sys.stderr)
        sys.exit(EXIT_USAGE)

    if args.max_age < 0:
        if args.json:
            print(json.dumps({
                "status": "invalid-usage",
                "exit_code": EXIT_USAGE,
                "error": "max_age must be non-negative",
            }, indent=2))
        else:
            print("Error: --max-age must be non-negative", file=sys.stderr)
        sys.exit(EXIT_USAGE)

    # -- Run check ------------------------------------------------------------
    exit_code, result = coins_check(
        server_age=args.server_age,
        db_updated_at=args.db_updated_at,
        response_date=args.response_date,
        http_status=args.http_status,
        response_body=args.response_body,
        max_age=args.max_age,
        json_output=args.json,
    )

    if not args.json:
        print(f"Status: {result.get('status', 'unknown')}")
        age_str = result.get("age_formatted")
        if age_str:
            print(f"Age: {age_str}")
        print(f"Exit code: {exit_code}")

    sys.exit(exit_code)


if __name__ == "__main__":
    main()
