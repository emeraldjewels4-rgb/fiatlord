#!/usr/bin/env python3
"""Read the Loveriver node API and save its height and tip to PostgreSQL."""
import json
import os
import time
import urllib.request
from urllib.parse import urlsplit, urlunsplit

API = os.environ.get("LOVERIVER_API", "http://127.0.0.1:8545/api/status")


def health_url(api_url):
    """Return the /health URL beside the node API, preserving any base path."""
    base, sep, _ = api_url.rpartition("/api/")
    if sep:
        return f"{base}/health"
    parts = urlsplit(api_url)
    return urlunsplit((parts.scheme, parts.netloc, "/health", "", ""))


HEALTH = health_url(API)


def startup_wait_seconds():
    try:
        return max(0.0, float(os.environ.get("STARTUP_WAIT_SECONDS", "0")))
    except ValueError:
        return 0.0


def wait_for_chain(timeout_seconds, poll_seconds=2.0):
    """Wait for the chain node to finish startup replay, then return its readiness."""
    if timeout_seconds <= 0:
        return False
    deadline = time.monotonic() + timeout_seconds
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return False
        try:
            with urllib.request.urlopen(HEALTH, timeout=min(2.0, max(0.1, remaining))) as response:
                body = json.load(response)
                if response.status == 200 and isinstance(body, dict) and body.get("status") == "ok":
                    return True
        except (OSError, ValueError):
            pass
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return False
        time.sleep(min(poll_seconds, remaining))


def main():
    wait_for_chain(startup_wait_seconds())
    with urllib.request.urlopen(API, timeout=10) as response:
        status = json.load(response)
    chain = status["chainId"]
    height = int(status["height"])
    tip = status["bestHash"]

    import psycopg

    with psycopg.connect(
        host="127.0.0.1",
        port=5432,
        dbname="fiatgodx_scan",
        user=os.environ["PGUSER"],
        password=os.environ["PGPASSWORD"],
    ) as db:
        db.execute(
            """CREATE TABLE IF NOT EXISTS loveriver_tips (
                chain_id text NOT NULL,
                block_height bigint NOT NULL,
                block_hash char(64) NOT NULL,
                captured_at timestamptz NOT NULL DEFAULT now(),
                PRIMARY KEY (chain_id, block_hash))"""
        )
        db.execute(
            """INSERT INTO loveriver_tips (chain_id, block_height, block_hash)
               VALUES (%s, %s, %s)
               ON CONFLICT (chain_id, block_hash) DO NOTHING""",
            (chain, height, tip),
        )
        db.commit()
        row = db.execute(
            """SELECT chain_id, block_height, block_hash, captured_at
               FROM loveriver_tips
               WHERE chain_id = %s AND block_hash = %s""",
            (chain, tip),
        ).fetchone()

    print(json.dumps({"chainId": chain, "height": height, "bestHash": tip}))
    print("stored:", row)


if __name__ == "__main__":
    main()
