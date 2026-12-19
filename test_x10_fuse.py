#!/usr/bin/env python3
"""Focused regression test for x10_fuse build_sql label renaming.

    python test_x10_fuse.py
    python -m pytest -q test_x10_fuse.py

The feed is local data only. No database connection or deployment is touched.
"""

import x10_fuse


def test_build_sql_uses_renamed_labels_and_fallback_contract_name():
    """Renamed labels and the fallback contract name must reach the SQL."""
    feed = {
        "mined": {"deployments": {}, "solutions": []},
        "bridged": [
            {
                "chain": "LoveriverEntangle/AUD",
                "chainId": 1234,
                "contract": "0x" + "1" * 40,
                "contractName": "",
                "mintedPerChain": "1000",
                "block": 7,
                "tx": "a" * 64,
                "mints": ["b" * 64],
            }
        ],
        "sha256": "0" * 64,
        "generatedAt": 0,
    }

    sql = x10_fuse.build_sql(feed)

    assert "-- x10_fuse mirror: the LoveriverEntangle/AUD chain records as MySQL rows." in sql
    assert (
        "series VARCHAR(32) NOT NULL DEFAULT 'LoveriverEntangleBridged'" in sql
    ), "new tables must use the renamed series default"
    assert (
        "ALTER TABLE x10_bridged_deployments MODIFY COLUMN series VARCHAR(32) "
        "NOT NULL DEFAULT 'LoveriverEntangleBridged';" in sql
    ), "existing tables must get the renamed series default"
    assert (
        '"LoveriverEntangle/AUD", 1234, "0x' + "1" * 40 + '", '
        '"LoveriverEntangleBridgedSeries", 1000, 7, "' + "a" * 64 + '", 1)'
    ) in sql, "missing contract name must use the renamed fallback contract name"
    assert (
        "UPDATE x10_bridged_deployments SET series = 'LoveriverEntangleBridged' "
        "WHERE series = 'LWCBridged';" in sql
    )
    assert (
        "UPDATE x10_bridged_deployments SET contract_name = "
        "'LoveriverEntangleBridgedSeries' WHERE contract_name = 'LWCBridgedSeries';"
        in sql
    )
    assert (
        "UPDATE x10_bridged_deployments SET chain = 'LoveriverEntangle/AUD' "
        "WHERE chain = 'LWC/AUD';" in sql
    )


if __name__ == "__main__":
    test_build_sql_uses_renamed_labels_and_fallback_contract_name()
    print("ok: build_sql uses renamed labels and the fallback contract name")
