#!/usr/bin/env python3
"""Read-only reconciliation check for ledger_entries and cached_balance.

Exit codes:
    0  PASS          every origin's cached balance matches its ledger sum
    1  FAIL          at least one origin drifted
    2  HARNESS ERROR the check could not run (driver/query/config error)
    3  BLOCKED       the database could not be reached
    64 usage         bad or missing arguments

Nothing in this file writes to the database.
"""

import argparse
import json
import os
import sys
from datetime import datetime, timezone
from decimal import Decimal

EXIT_PASS = 0
EXIT_FAIL = 1
EXIT_HARNESS = 2
EXIT_BLOCKED = 3
EXIT_USAGE = 64

DEFAULT_DATABASE = "fiatgodx_scan"


def parse_args(argv=None):
    parser = argparse.ArgumentParser(
        description="Read-only ledger/cached_balance drift check",
    )
    parser.add_argument("--host", default=os.environ.get("MYSQL_HOST", ""))
    parser.add_argument("--port", type=int, default=int(os.environ.get("MYSQL_PORT", "3306")))
    parser.add_argument("--user", default=os.environ.get("MYSQL_USER", ""))
    parser.add_argument("--password", default=os.environ.get("MYSQL_PASSWORD", ""))
    parser.add_argument(
        "--database",
        default=os.environ.get("MYSQL_DATABASE", DEFAULT_DATABASE),
    )
    parser.add_argument("--json", action="store_true", help="emit machine-readable output")
    return parser.parse_args(argv)


def load_driver():
    try:
        import mysql.connector  # type: ignore
    except ImportError as error:
        raise RuntimeError(
            "mysql-connector-python is required (pip install mysql-connector-python)"
        ) from error
    return mysql.connector


def collect(conn):
    """Return (origins, cached, ledger) using SELECTs only."""
    cursor = conn.cursor()
    try:
        cursor.execute("SELECT origin_node, balance FROM cached_balance")
        cached = {
            str(origin): Decimal(str(balance))
            for origin, balance in cursor.fetchall()
        }

        cursor.execute(
            """
            SELECT origin_node, COALESCE(SUM(amount), 0)
            FROM ledger_entries
            GROUP BY origin_node
            """
        )
        ledger = {
            str(origin): Decimal(str(total))
            for origin, total in cursor.fetchall()
        }
    finally:
        cursor.close()

    return sorted(set(cached) | set(ledger)), cached, ledger


def compare(cached, ledger):
    return [
        {
            "origin_node": origin,
            "cached_balance": str(cached.get(origin, Decimal("0"))),
            "ledger_sum": str(ledger.get(origin, Decimal("0"))),
        }
        for origin in sorted(set(cached) | set(ledger))
        if cached.get(origin, Decimal("0")) != ledger.get(origin, Decimal("0"))
    ]


def emit(result, as_json):
    if as_json:
        print(json.dumps(result, indent=2))
        return

    print(f"status: {result['status']}")
    print(f"checked_at: {result['checked_at']}")
    if not result["drift"]:
        print("no drift")
        return
    print("drift:")
    for row in result["drift"]:
        print(
            "  {origin_node}: cached={cached_balance} ledger={ledger_sum}".format(**row)
        )


def main(argv=None):
    args = parse_args(argv)
    result = {
        "status": "harness-error",
        "exit_code": EXIT_HARNESS,
        "checked_at": datetime.now(timezone.utc).isoformat(),
        "drift": [],
    }

    if not args.host or not args.user:
        print("MYSQL_HOST and MYSQL_USER are required", file=sys.stderr)
        return EXIT_USAGE

    try:
        mysql = load_driver()
    except RuntimeError as error:
        result["error"] = str(error)
        emit(result, args.json)
        return EXIT_HARNESS

    try:
        conn = mysql.connector.connect(
            host=args.host,
            port=args.port,
            user=args.user,
            password=args.password,
            database=args.database,
            connection_timeout=10,
        )
    except Exception as error:  # driver-specific connection errors
        result["status"] = "blocked"
        result["exit_code"] = EXIT_BLOCKED
        result["error"] = f"database unreachable: {error}"
        emit(result, args.json)
        return EXIT_BLOCKED

    try:
        origins, cached, ledger = collect(conn)
        drift = compare(cached, ledger)
    except Exception as error:
        result["error"] = f"query failed: {error}"
        emit(result, args.json)
        return EXIT_HARNESS
    finally:
        conn.close()

    result["origins"] = origins
    result["drift"] = drift
    if drift:
        result["status"] = "drift"
        result["exit_code"] = EXIT_FAIL
    else:
        result["status"] = "pass"
        result["exit_code"] = EXIT_PASS

    emit(result, args.json)
    return result["exit_code"]


if __name__ == "__main__":
    sys.exit(main())
