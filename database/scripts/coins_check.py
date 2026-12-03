#!/usr/bin/env python3
"""
coins_check.py — coins freshness check.

Supports two modes:
  1. Attestation mode (preferred): verifies a signed freshness attestation
     carrying shard_id, merkle_root, valid_until, and signature.
  2. Legacy mode (backward compat): computes numeric age from server_age,
     db_updated_at, response_date, or COINS_LOCAL_AGE env var.

Exit codes:
    0  fresh        attestation valid / age <= max_age
    1  stale        valid_until expired / age > max_age
    2  unreadable-timestamp  missing fields / malformed merkle_root / no usable timestamp
    3  blocked      HTTP 503 + body contains "refresh is not configured"
                   / shard_id not in allowed set
    4  not-run     gate-level only: produced by the gate, never by this script
    64 invalid-usage  bad arguments / invalid input / signature failure
                   / no attestation secret configured (an empty HMAC key is
                     publicly computable, so it is refused, not used)

Attestation verification order (first failure wins):
    0. Secret is present and non-empty (else an empty key would happily
       verify a forged signature)                  -> 64
    1. Signature (HMAC-SHA256 over canonical JSON)  -> 64
    2. valid_until >= now                            -> 1
    3. merkle_root is 64-char hex                    -> 2
    4. shard_id in allowed set                      -> 3
    All pass                                        -> 0

JSON status vocabulary:
    fresh, stale, unreadable-timestamp, blocked, invalid-usage

Gate aggregation orders child exit codes by severity, low to high:
    0 fresh (PASS) < 4 not-run < 1 stale (FAIL) < 3 blocked
    < 64 invalid-usage < 2 unreadable-timestamp
The gate returns the highest-severity child code unmodified.
"""

import argparse
import hashlib
import hmac
import json
import os
import sys
from datetime import datetime, timezone

# --- Exit codes ---------------------------------------------------------------
EXIT_FRESH = 0
EXIT_STALE = 1
EXIT_UNREADABLE = 2
EXIT_BLOCKED = 3
EXIT_NOT_RUN = 4  # gate-level only: produced by the gate, never by this script
EXIT_USAGE = 64

# --- Default max age ----------------------------------------------------------
DEFAULT_MAX_AGE = 86400  # 24 hours

# --- Attestation constants ----------------------------------------------------
ATTESTATION_FIELDS = ("shard_id", "merkle_root", "valid_until", "signature")
MERKLE_ROOT_HEX_LEN = 64  # 256-bit hex string


def fmt_duration(seconds: int) -> str:
    """Format seconds as Hh Mm Ss (always all three components)."""
    if seconds < 0:
        seconds = 0
    h = seconds // 3600
    m = (seconds % 3600) // 60
    s = seconds % 60
    return f"{h}h {m}m {s}s"


def _canonical_attestation_json(shard_id, merkle_root, valid_until):
    """Canonical JSON form of the signed attestation fields."""
    return json.dumps(
        {"shard_id": shard_id, "merkle_root": merkle_root, "valid_until": valid_until},
        sort_keys=True,
        separators=(",", ":"),
    )


def verify_attestation(attestation, allowed_shards, secret):
    """
    Verify a signed freshness attestation.

    Returns (exit_code, result_dict).
    """
    result = {}

    # Check all required fields are present and non-null
    for field in ATTESTATION_FIELDS:
        if not isinstance(attestation, dict) or field not in attestation or attestation[field] is None:
            result["status"] = "unreadable-timestamp"
            result["exit_code"] = EXIT_UNREADABLE
            result["error"] = f"missing or null attestation field: {field}"
            return EXIT_UNREADABLE, result

    shard_id = attestation["shard_id"]
    merkle_root = attestation["merkle_root"]
    valid_until = attestation["valid_until"]
    signature = attestation["signature"]

    result["shard_id"] = shard_id
    result["merkle_root"] = merkle_root
    result["valid_until"] = valid_until

    # Step 1: Signature verification (HMAC-SHA256)
    try:
        # A missing secret must never act as a key: HMAC with b"" is a valid,
        # publicly computable signature, so every forged attestation would pass.
        # Refuse to verify instead, so an unset COINS_ATTESTATION_SECRET fails
        # closed with the usage error rather than accepting the forgery.
        if secret is None or secret == "" or secret == b"":
            result["status"] = "invalid-usage"
            result["exit_code"] = EXIT_USAGE
            result["error"] = (
                "attestation secret is not configured; set COINS_ATTESTATION_SECRET "
                "(an empty HMAC key is refused)"
            )
            return EXIT_USAGE, result

        canonical = _canonical_attestation_json(shard_id, merkle_root, valid_until)
        key = secret.encode("utf-8") if isinstance(secret, str) else (secret or b"")
        expected_sig = hmac.new(key, canonical.encode("utf-8"), hashlib.sha256).hexdigest()
        if not hmac.compare_digest(str(expected_sig), str(signature)):
            result["status"] = "invalid-usage"
            result["exit_code"] = EXIT_USAGE
            result["error"] = "attestation signature verification failed"
            return EXIT_USAGE, result
    except (TypeError, ValueError, AttributeError, UnicodeEncodeError) as exc:
        result["status"] = "invalid-usage"
        result["exit_code"] = EXIT_USAGE
        result["error"] = f"signature verification error: {exc}"
        return EXIT_USAGE, result

    # Step 2: valid_until freshness
    try:
        now = int(datetime.now(timezone.utc).timestamp())
        vu = int(valid_until)
        if vu < now:
            result["status"] = "stale"
            result["exit_code"] = EXIT_STALE
            result["stale"] = True
            result["expired_seconds_ago"] = now - vu
            return EXIT_STALE, result
    except (TypeError, ValueError) as exc:
        result["status"] = "unreadable-timestamp"
        result["exit_code"] = EXIT_UNREADABLE
        result["error"] = f"valid_until parse error: {exc}"
        return EXIT_UNREADABLE, result

    # Step 3: merkle_root well-formedness
    if not isinstance(merkle_root, str) or len(merkle_root) != MERKLE_ROOT_HEX_LEN:
        result["status"] = "unreadable-timestamp"
        result["exit_code"] = EXIT_UNREADABLE
        got = len(merkle_root) if isinstance(merkle_root, str) else type(merkle_root).__name__
        result["error"] = f"merkle_root must be {MERKLE_ROOT_HEX_LEN} hex chars, got {got}"
        return EXIT_UNREADABLE, result
    try:
        int(merkle_root, 16)
    except ValueError:
        result["status"] = "unreadable-timestamp"
        result["exit_code"] = EXIT_UNREADABLE
        result["error"] = "merkle_root contains non-hex characters"
        return EXIT_UNREADABLE, result

    # Step 4: shard identity
    allowed = allowed_shards if isinstance(allowed_shards, (set, list, tuple, frozenset)) else set()
    if shard_id not in allowed:
        result["status"] = "blocked"
        result["exit_code"] = EXIT_BLOCKED
        result["error"] = f"shard_id '{shard_id}' not in allowed set"
        result["allowed_shards"] = sorted(allowed)
        return EXIT_BLOCKED, result

    # All checks pass
    now = int(datetime.now(timezone.utc).timestamp())
    result["status"] = "fresh"
    result["exit_code"] = EXIT_FRESH
    result["stale"] = False
    result["fresh_seconds_remaining"] = int(valid_until) - now
    return EXIT_FRESH, result


def parse_age(server_age=None, db_updated_at=None, response_date=None):
    """
    Legacy: Determine age in seconds using the parsing order above.

    Returns (age_seconds, source) or (None, None) when no usable timestamp.
    """
    # 1. Server-reported age is authoritative.
    if server_age is not None:
        try:
            seconds = int(server_age)
        except (ValueError, TypeError):
            pass
        else:
            return (seconds, "server") if seconds >= 0 else (None, None)

    # 2. DB updatedAt against the response Date header.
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
            return (int(delta), "updated_at_vs_date") if delta >= 0 else (None, None)
        except (TypeError, ValueError, AttributeError):
            pass

    # 3. Local clock, last resort.
    local_age = os.environ.get("COINS_LOCAL_AGE")
    if local_age:
        try:
            seconds = int(local_age)
        except (ValueError, TypeError):
            pass
        else:
            return (seconds, "local_clock") if seconds >= 0 else (None, None)

    return None, None


def coins_check(
    attestation=None,
    server_age=None,
    db_updated_at=None,
    response_date=None,
    http_status=None,
    response_body=None,
    max_age=DEFAULT_MAX_AGE,
    json_output=False,
    allowed_shards=None,
    secret=None,
):
    """
    Run the coins check.

    Returns (exit_code, result_dict).
    """
    # --- Validate max_age first: fmt_duration below compares it to an int -----
    if not isinstance(max_age, (int, float)) or max_age < 0:
        result = {
            "max_age_seconds": max_age,
            "status": "invalid-usage",
            "exit_code": EXIT_USAGE,
            "error": "max_age must be a non-negative integer",
        }
        if json_output:
            print(json.dumps(result, indent=2))
        return EXIT_USAGE, result

    result = {
        "max_age_seconds": max_age,
        "max_age_formatted": fmt_duration(max_age),
    }

    # --- Blocked check (before freshness) ------------------------------------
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

    # --- Determine mode: attestation vs legacy -------------------------------
    use_attestation = False
    if isinstance(attestation, dict):
        sid = attestation.get("shard_id")
        if sid is not None and sid != "legacy":
            use_attestation = True
        elif sid == "legacy":
            use_attestation = False
        elif any(k in attestation for k in ("merkle_root", "valid_until", "signature")):
            use_attestation = True

    if use_attestation:
        # Resolve allowed_shards and secret from env if not provided
        if allowed_shards is None:
            allowed_shards = set()
            env_shards = os.environ.get("ALLOWED_SHARDS", "")
            if env_shards:
                allowed_shards = set(s.strip() for s in env_shards.split(",") if s.strip())
        if secret is None:
            secret = os.environ.get("COINS_ATTESTATION_SECRET", os.environ.get("ATTESTATION_SECRET", ""))
        exit_code, att_result = verify_attestation(attestation, allowed_shards, secret)
        result.update(att_result)
        if json_output:
            print(json.dumps(result, indent=2))
        return exit_code, result

    # --- Legacy numeric age mode (backward compat) ----------------------------
    if attestation is not None and isinstance(attestation, dict) and attestation.get("shard_id") == "legacy":
        result["deprecation_warning"] = "legacy attestation mode is deprecated; migrate to signed attestation"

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

    # Floor milliseconds to whole seconds. A zero is not an error.
    age = int(age)

    result["age_seconds"] = age
    result["age_formatted"] = fmt_duration(age)
    result["source"] = source

    if age > max_age:
        result["status"] = "stale"
        result["exit_code"] = EXIT_STALE
        result["stale"] = True
        if json_output:
            print(json.dumps(result, indent=2))
        return EXIT_STALE, result

    result["status"] = "fresh"
    result["exit_code"] = EXIT_FRESH
    result["stale"] = False
    if json_output:
        print(json.dumps(result, indent=2))
    return EXIT_FRESH, result


def main():
    parser = argparse.ArgumentParser(
        description="Coins freshness check",
        usage="%(prog)s --coins-check [options]",
    )
    parser.add_argument(
        "--coins-check",
        action="store_true",
        help="Run the coins check (see the module docstring for exit codes)",
    )
    parser.add_argument(
        "--max-age",
        type=int,
        default=DEFAULT_MAX_AGE,
        help=f"Max age in seconds (default {DEFAULT_MAX_AGE})",
    )
    # Attestation args (new)
    parser.add_argument(
        "--attestation",
        type=str,
        default=None,
        help="JSON string with shard_id, merkle_root, valid_until, signature",
    )
    parser.add_argument(
        "--shard-id",
        type=str,
        default=None,
        help="Shard ID for attestation",
    )
    parser.add_argument(
        "--merkle-root",
        type=str,
        default=None,
        help="Merkle root (64 hex chars) for attestation",
    )
    parser.add_argument(
        "--valid-until",
        type=int,
        default=None,
        help="valid_until epoch seconds for attestation",
    )
    parser.add_argument(
        "--signature",
        type=str,
        default=None,
        help="Signature (hex) for attestation",
    )
    parser.add_argument(
        "--allowed-shards",
        type=str,
        default=None,
        help="Comma-separated list of allowed shard IDs (or set ALLOWED_SHARDS env var)",
    )
    parser.add_argument(
        "--attestation-secret",
        type=str,
        default=None,
        help="HMAC secret for attestation verification (or set COINS_ATTESTATION_SECRET env var)",
    )
    # Legacy args (backward compat)
    parser.add_argument(
        "--server-age",
        type=int,
        default=None,
        help="Server-reported age in seconds (legacy)",
    )
    parser.add_argument(
        "--db-updated-at",
        type=str,
        default=None,
        help="DB updatedAt timestamp (ISO 8601) (legacy)",
    )
    parser.add_argument(
        "--response-date",
        type=str,
        default=None,
        help="HTTP Date response header (legacy)",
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
        help="HTTP response body (503 detects blocked)",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="Emit JSON status vocabulary",
    )

    args = parser.parse_args()

    # --- Usage validation -----------------------------------------------------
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

    # --- Build attestation from args ------------------------------------------
    attestation = None
    if args.attestation:
        try:
            attestation = json.loads(args.attestation)
        except json.JSONDecodeError as exc:
            if args.json:
                print(json.dumps({
                    "status": "invalid-usage",
                    "exit_code": EXIT_USAGE,
                    "error": f"invalid attestation JSON: {exc}",
                }, indent=2))
            else:
                print(f"Error: invalid attestation JSON: {exc}", file=sys.stderr)
            sys.exit(EXIT_USAGE)
    elif any(v is not None for v in (args.shard_id, args.merkle_root, args.valid_until, args.signature)):
        attestation = {
            "shard_id": args.shard_id,
            "merkle_root": args.merkle_root,
            "valid_until": args.valid_until,
            "signature": args.signature,
        }

    # --- Resolve allowed_shards and secret ------------------------------------
    allowed_shards = None
    if args.allowed_shards:
        allowed_shards = set(s.strip() for s in args.allowed_shards.split(",") if s.strip())

    secret = args.attestation_secret

    # --- Run check -----------------------------------------------------------
    exit_code, result = coins_check(
        attestation=attestation,
        server_age=args.server_age,
        db_updated_at=args.db_updated_at,
        response_date=args.response_date,
        http_status=args.http_status,
        response_body=args.response_body,
        max_age=args.max_age,
        json_output=args.json,
        allowed_shards=allowed_shards,
        secret=secret,
    )

    if not args.json:
        status = result.get("status", "unknown")
        print(f"Status: {status}")
        if "age_formatted" in result and result["age_formatted"]:
            print(f"Age: {result['age_formatted']}")
        if "source" in result and result["source"]:
            print(f"Source: {result['source']}")
        if "shard_id" in result and result["shard_id"] is not None:
            print(f"Shard: {result['shard_id']}")
        if "fresh_seconds_remaining" in result:
            print(f"Fresh for: {fmt_duration(result['fresh_seconds_remaining'])}")
        if "expired_seconds_ago" in result:
            print(f"Expired: {fmt_duration(result['expired_seconds_ago'])} ago")
        print(f"Exit code: {exit_code}")

    sys.exit(exit_code)


if __name__ == "__main__":
    main()