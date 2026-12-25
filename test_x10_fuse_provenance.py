#!/usr/bin/env python3
"""Focused regression test for the x10_fuse provenance checks.

    python3 test_x10_fuse_provenance.py
    python3 -m pytest -q test_x10_fuse_provenance.py

Each case writes small temporary record files and points x10_fuse at them.
No live build files, database connection, or network call is touched.
"""

import copy
import json
import os
import tempfile
from unittest import mock

import x10_fuse

TX = "a" * 64
DEPLOY_TX = "b" * 64
MINT_TX = "c" * 64
ADDRESS = "0x" + "1" * 40
MINER = "0x" + "2" * 40

MINED = {
    "deployments": {
        "optimism": {
            "address": ADDRESS,
            "tx": "0x" + DEPLOY_TX,
            "block": 100,
            "deployedAt": 1000,
            "target": 2 ** 256 - 1,
            "halvingInterval": 210000,
            "retargetEvery": 2016,
            "targetSeconds": 600,
        }
    },
    "solutions": [
        {
            "chain": "optimism",
            "tx": TX,
            "block": 101,
            "miner": MINER,
            "nonce": "1",
            "hash": "1" * 64,
            "prevHash": "0" * 64,
            "reward": "1000000000000000000",
            "gasUsed": 1000,
            "at": 1001,
        }
    ],
}

MULTI = {
    "deployments": [
        {
            "chain": "optimism",
            "chainId": 10,
            "predicted": ADDRESS,
            "contract": "LWC (separate series)",
            "mintedPerChain": "1000000000000000000",
            "block": 102,
            "txHash": "0x" + DEPLOY_TX,
            "mints": ["0x" + MINT_TX],
        }
    ]
}

PROVENANCE = {
    "format": "x10-fuse-provenance/1",
    "collectedAt": 2000,
    "collectedAtUtc": "2026-01-01T00:00:00Z",
    "method": "test fixture",
    "records": {"mined": "build/mined.json", "bridged": "build/multichain.json"},
    "mined": {
        "optimism": {
            "chainId": 10,
            "contract": ADDRESS,
            "contractName": "LWC",
            "deployment": {
                "tx": "0x" + DEPLOY_TX,
                "block": 100,
                "timestamp": 1000,
                "deployer": MINER,
            },
            "solutions": [
                {
                    "tx": "0x" + TX,
                    "block": 101,
                    "timestamp": 1001,
                    "miner": MINER,
                    "nonce": "1",
                    "hash": "1" * 64,
                    "prevHash": "0" * 64,
                    "reward": "1000000000000000000",
                    "gasUsed": 1000,
                }
            ],
        }
    },
    "bridged": [
        {
            "chain": "optimism",
            "chainId": 10,
            "contract": ADDRESS,
            "contractName": "LWC (separate series)",
            "deployment": {
                "tx": "0x" + DEPLOY_TX,
                "block": 102,
                "timestamp": 1002,
                "deployer": MINER,
            },
            "mints": [{"tx": "0x" + MINT_TX, "block": 103, "timestamp": 1003}],
        }
    ],
}


def run_check(mined=MINED, multi=MULTI, provenance=PROVENANCE, write_provenance=True, feed=None):
    """Run x10_fuse.check against temporary copies of the records."""
    with tempfile.TemporaryDirectory() as tmp:
        mined_path = os.path.join(tmp, "mined.json")
        multi_path = os.path.join(tmp, "multichain.json")
        provenance_path = os.path.join(tmp, "provenance.json")
        with open(mined_path, "w", encoding="utf-8") as fh:
            json.dump(mined, fh)
        with open(multi_path, "w", encoding="utf-8") as fh:
            json.dump(multi, fh)
        if write_provenance:
            with open(provenance_path, "w", encoding="utf-8") as fh:
                json.dump(provenance, fh)
        patches = [
            mock.patch.object(x10_fuse, "BUILD", tmp),
            mock.patch.object(x10_fuse, "MINED", mined_path),
            mock.patch.object(x10_fuse, "MULTI", multi_path),
            mock.patch.object(x10_fuse, "PROVENANCE", provenance_path),
        ]
        if feed is not None:
            patches.append(mock.patch.object(x10_fuse, "build_feed", return_value=feed))
        with patches[0], patches[1], patches[2], patches[3]:
            if feed is not None:
                with patches[4]:
                    return x10_fuse.check()
            return x10_fuse.check()


def messages(findings, ok):
    return [message for passed, message in findings if passed is ok]


def test_valid_temporary_records_pass_provenance_checks():
    findings = run_check()
    failed = messages(findings, False)
    assert failed == []
    assert any("provenance: format x10-fuse-provenance/1" in message for message in messages(findings, True))
    assert any("feed: provenance block is present" in message for message in messages(findings, True))


def test_mismatched_transaction_fails():
    provenance = copy.deepcopy(PROVENANCE)
    provenance["mined"]["optimism"]["solutions"][0]["tx"] = "0x" + "d" * 64
    findings = run_check(provenance=provenance)
    failed = messages(findings, False)
    assert any("is not in build/mined.json" in message for message in failed)
    assert any("covers all 1 recorded solution transactions" in message for message in failed)


def test_missing_provenance_file_fails():
    findings = run_check(write_provenance=False)
    failed = messages(findings, False)
    assert "build/provenance.json is missing" in failed
    assert "feed: provenance block is present" in failed


def test_missing_feed_provenance_block_fails():
    findings = run_check(feed={"format": "x10-fuse/1", "sha256": "0" * 64})
    failed = messages(findings, False)
    assert "feed: provenance block is present" in failed


if __name__ == "__main__":
    test_valid_temporary_records_pass_provenance_checks()
    test_mismatched_transaction_fails()
    test_missing_provenance_file_fails()
    test_missing_feed_provenance_block_fails()
    print("ok: x10_fuse provenance checks")
