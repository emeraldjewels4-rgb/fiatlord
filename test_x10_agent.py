#!/usr/bin/env python3
"""Focused regression test for x10_agent drift reporting.

    python test_x10_agent.py
    python -m pytest -q test_x10_agent.py

The drift row is forced locally, and push is replaced by a mock. No cPanel
request, database connection, or live file is touched.
"""

import json
from unittest import mock

import x10_agent


NOW = 1_700_000_000


def coins_payload(read_at: int, *, stale: bool = False) -> str:
    return json.dumps(
        {"ok": True, "stale": stale, "coins": [{"read_at": read_at}]}
    )


def test_check_drift_reports_fault_without_push():
    """A drifted file is a fault, and check_drift must never upload it."""
    drift = [{"file": "web9999.php", "state": "different"}]

    with mock.patch.object(x10_agent.x10_deploy, "compare", return_value=drift), \
            mock.patch.object(x10_agent.x10_deploy, "push") as push:
        ok, detail = x10_agent.check_drift()

    assert ok is False
    assert "web9999.php" in detail
    assert "not repaired" in detail
    push.assert_not_called()


def test_check_coins_reports_a_fresh_reading():
    with mock.patch.object(
        x10_agent.x10_deploy,
        "probe",
        return_value=(200, coins_payload(NOW - 60)),
    ) as probe:
        ok, detail = x10_agent.check_coins(now=NOW)

    assert ok is True
    assert "fresh" in detail
    assert "60" in detail
    assert probe.call_args.kwargs["limit"] == 1_000_000


def test_check_coins_reports_an_old_reading():
    with mock.patch.object(
        x10_agent.x10_deploy,
        "probe",
        return_value=(
            200,
            coins_payload(NOW - x10_agent.COINS_MAX_AGE_SECONDS - 1),
        ),
    ):
        ok, detail = x10_agent.check_coins(now=NOW)

    assert ok is False
    assert "stale" in detail


def test_check_coins_honors_the_endpoint_stale_flag():
    with mock.patch.object(
        x10_agent.x10_deploy,
        "probe",
        return_value=(200, coins_payload(NOW - 10, stale=True)),
    ):
        ok, detail = x10_agent.check_coins(now=NOW)

    assert ok is False
    assert "stale" in detail


def test_check_coins_rejects_a_response_without_read_at():
    with mock.patch.object(
        x10_agent.x10_deploy,
        "probe",
        return_value=(200, json.dumps({"ok": True, "coins": []})),
    ):
        ok, detail = x10_agent.check_coins(now=NOW)

    assert ok is False
    assert "read_at" in detail


if __name__ == "__main__":
    test_check_drift_reports_fault_without_push()
    test_check_coins_reports_a_fresh_reading()
    test_check_coins_reports_an_old_reading()
    test_check_coins_honors_the_endpoint_stale_flag()
    test_check_coins_rejects_a_response_without_read_at()
    print("ok: agent drift and coin freshness checks passed")
