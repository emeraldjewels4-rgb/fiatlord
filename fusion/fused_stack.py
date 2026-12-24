#!/usr/bin/env python3
"""Fused status for the Loveriver Entangle + ZipChain stack.

Reads status from both nodes and evaluates `fusion/examples/fused_chains.fusion`
with the values. Fusion has no network builtins, so this script is the bridge
between the HTTP APIs and the language.

    python3 fusion/fused_stack.py
    python3 fusion/fused_stack.py --loveriver-url http://127.0.0.1:8545 \
        --zipchain-url http://127.0.0.1:5000
    python3 fusion/fused_stack.py --demo
"""
from __future__ import annotations

import argparse
import json
import pathlib
import subprocess
import sys
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parents[1]
PROGRAM = ROOT / "fusion" / "examples" / "fused_chains.fusion"


def get_json(url: str, timeout: float) -> dict:
    with urllib.request.urlopen(url, timeout=timeout) as response:
        return json.loads(response.read().decode("utf-8"))


def collect(loveriver_url: str, zipchain_url: str, timeout: float) -> list[str]:
    lr = get_json(loveriver_url.rstrip("/") + "/api/status", timeout)
    info = get_json(zipchain_url.rstrip("/") + "/info", timeout)
    price = get_json(zipchain_url.rstrip("/") + "/price", timeout)
    chain = lr.get("chain") if isinstance(lr.get("chain"), dict) else lr
    coins = lr.get("coins") if isinstance(lr.get("coins"), list) else []
    native = next((c for c in coins if c.get("native")), {})
    return [
        str(chain.get("height", 0)),
        str(chain.get("bestHash", chain.get("head", ""))),
        str(native.get("supply", lr.get("supply", "0"))),
        str(info.get("height", 0)),
        str(info.get("coin_symbol", "ZPC")),
        str(price.get("mined_supply", 0)),
    ]


def demo() -> list[str]:
    return ["0", "genesis", "999999705005658", "0", "ZPC", "0"]


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--loveriver-url", default="http://127.0.0.1:8545")
    parser.add_argument("--zipchain-url", default="http://127.0.0.1:5000")
    parser.add_argument("--timeout", type=float, default=5.0)
    parser.add_argument("--demo", action="store_true", help="use sample values without nodes")
    args = parser.parse_args(argv)

    if args.demo:
        values = demo()
    else:
        try:
            values = collect(args.loveriver_url, args.zipchain_url, args.timeout)
        except Exception as error:  # noqa: BLE001 - report the failed endpoint plainly
            print(f"fused stack: cannot read both chains: {error}", file=sys.stderr)
            return 1

    done = subprocess.run(
        [sys.executable, "-m", "fusion", str(PROGRAM)],
        input="\n".join(values) + "\n",
        text=True,
        cwd=ROOT,
        capture_output=True,
    )
    sys.stdout.write(done.stdout)
    sys.stderr.write(done.stderr)
    return done.returncode


if __name__ == "__main__":
    raise SystemExit(main())
