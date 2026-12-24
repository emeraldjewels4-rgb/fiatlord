#!/usr/bin/env python3
"""Read the Loveriver node API and save its height and tip to PostgreSQL."""
import json
import os
import urllib.request

import psycopg

API = os.environ.get("LOVERIVER_API", "http://127.0.0.1:8545/api/status")


def main():
    with urllib.request.urlopen(API, timeout=10) as response:
        status = json.load(response)
    chain = status["chainId"]
    height = int(status["height"])
    tip = status["bestHash"]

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
