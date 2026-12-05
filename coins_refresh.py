#!/usr/bin/env python3
"""Ask the fiatlord host to refresh its coin telemetry.

The caller is intentionally small and dependency-free: it POSTs to
`/api/web9999/coins.php` with the shared refresh token in the raw
X-Web9999-Token header. The endpoint does not read a request body, so none is
sent. It never reads or writes the coin cache itself.

    WEB9999_REFRESH_TOKEN=... python3 coins_refresh.py
    WEB9999_REFRESH_TOKEN=... python3 coins_refresh.py --chain=bitcoin
    python3 coins_refresh.py --url http://127.0.0.1:9000/api/web9999/coins.php

A missing token is a hard refusal before any network request. The token is
never printed, including in HTTP or transport errors.

Exit codes: 0 refreshed, 1 request/response failure, 2 missing token or usage.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

TOKEN_ENV = "WEB9999_REFRESH_TOKEN"
TOKEN_HEADER = "X-Web9999-Token"
DEFAULT_URL = "https://fiatgod.x10.mx/api/web9999/coins.php"
# A full refresh walks 17 chains with a two-second pause between calls.
DEFAULT_TIMEOUT_SECONDS = 120.0


def _error_body(raw: bytes) -> str:
    text = raw.decode("utf-8", errors="replace").strip()
    return text[:500] if text else "(empty response)"


def _with_chain(url: str, chain: str) -> str:
    """Add the endpoint's single-chain query parameter to a URL."""
    if "?" not in url:
        separator = "?"
    elif url.endswith(("?", "&")):
        separator = ""
    else:
        separator = "&"
    return f"{url}{separator}chain={urllib.parse.quote(chain, safe='')}"


def refresh(
    url: str,
    token: str,
    *,
    timeout: float = DEFAULT_TIMEOUT_SECONDS,
) -> int:
    """POST the refresh request; return a process exit code."""
    request = urllib.request.Request(
        url,
        method="POST",
        headers={
            TOKEN_HEADER: token,
            "Accept": "application/json",
            "User-Agent": "fiatlord-coins-refresh/1.0",
        },
    )

    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            status = response.status
            raw = response.read()
    except urllib.error.HTTPError as error:
        print(
            f"coin refresh failed: HTTP {error.code} from {url}: {_error_body(error.read())}",
            file=sys.stderr,
        )
        return 1
    except (urllib.error.URLError, TimeoutError, OSError) as error:
        print(f"coin refresh failed: could not POST {url}: {error}", file=sys.stderr)
        return 1

    try:
        payload = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        print(
            f"coin refresh failed: HTTP {status} but the response was not JSON: "
            f"{_error_body(raw)}",
            file=sys.stderr,
        )
        return 1

    if not isinstance(payload, dict) or payload.get("ok") is not True:
        detail = payload.get("error") if isinstance(payload, dict) else payload
        if (
            detail is None
            and isinstance(payload, dict)
            and isinstance(payload.get("refused"), int)
        ):
            detail = f"{payload['refused']} chain(s) refused"
        print(
            f"coin refresh failed: HTTP {status} reported {detail!r}",
            file=sys.stderr,
        )
        return 1

    summary = []
    if isinstance(payload.get("refreshed"), int):
        summary.append(f"{payload['refreshed']} refreshed")
    if isinstance(payload.get("refused"), int):
        summary.append(f"{payload['refused']} refused")
    if isinstance(payload.get("count"), int):
        summary.append(f"{payload['count']} rows")
    detail = ", ".join(summary) or "accepted"
    print(f"coin refresh accepted: HTTP {status} ({detail})")
    return 0


def main(argv: list[str] | None = None, environ: dict[str, str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Refresh fiatlord coin telemetry.")
    parser.add_argument(
        "--url",
        default=DEFAULT_URL,
        help=f"refresh endpoint (default: {DEFAULT_URL})",
    )
    parser.add_argument(
        "--timeout",
        type=float,
        default=DEFAULT_TIMEOUT_SECONDS,
        help=f"request timeout in seconds (default: {DEFAULT_TIMEOUT_SECONDS:g})",
    )
    parser.add_argument(
        "--chain",
        metavar="SLUG",
        help="refresh only this chain (adds ?chain=SLUG to the endpoint URL)",
    )
    args = parser.parse_args(argv)

    env = os.environ if environ is None else environ
    token = (env.get(TOKEN_ENV) or "").strip()
    if not token:
        print(
            f"{TOKEN_ENV} is not set; refusing to POST {args.url} without a refresh token",
            file=sys.stderr,
        )
        return 2
    if args.timeout <= 0:
        print("--timeout must be greater than zero", file=sys.stderr)
        return 2

    url = args.url
    if args.chain is not None:
        chain = args.chain.strip()
        if not chain:
            print("--chain must not be empty", file=sys.stderr)
            return 2
        url = _with_chain(url, chain)
    return refresh(url, token, timeout=args.timeout)


if __name__ == "__main__":
    sys.exit(main())
