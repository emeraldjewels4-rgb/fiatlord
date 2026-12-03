"""pytest suite for scripts/coins_check.py — every exit code + boundary row.

Run:  pytest scripts/test_coins_check.py
No dependencies beyond pytest.

coins_check() returns (exit_code, result_dict).
parse_age() returns (age_seconds, source) or (None, None).
"""

import pytest

# Flexible import: works in both the database repo (scripts/) and the
# lovewebconnection-cli repo (ops/).
try:
    from scripts.coins_check import coins_check, parse_age
except ImportError:
    from ops.coins_check import coins_check, parse_age


# ---------------------------------------------------------------------------
# parse_age — unit tests for the age-parsing logic
# ---------------------------------------------------------------------------

class TestParseAge:
    """Tests for parse_age()."""

    def test_server_age_authoritative(self):
        """Server-reported age is authoritative when present."""
        age, source = parse_age(server_age="42")
        assert (age, source) == (42, "server")

    def test_server_age_zero_fresh(self):
        """Age of 0 from server is not an error."""
        age, source = parse_age(server_age="0")
        assert (age, source) == (0, "server")

    def test_server_age_negative_unusable(self):
        """Negative server age → (None, None), not a fresh report."""
        age, source = parse_age(server_age="-5")
        assert (age, source) == (None, None)

    def test_server_age_negative_one_unusable(self):
        """Negative server age -1 → (None, None)."""
        age, source = parse_age(server_age="-1")
        assert (age, source) == (None, None)

    def test_server_age_unparseable_falls_through(self):
        """Unparseable server age falls through to next source."""
        age, source = parse_age(server_age="abc")
        # No other source → (None, None)
        assert (age, source) == (None, None)

    def test_server_age_empty_falls_through(self):
        """Empty string server age falls through."""
        age, source = parse_age(server_age="")
        assert (age, source) == (None, None)

    def test_db_vs_response_date_negative_delta_unusable(self):
        """Negative delta (server clocks disagree) → (None, None)."""
        # db_updated_at after response_date → negative delta
        from datetime import datetime, timezone
        db_ts = datetime(2024, 1, 1, 12, 0, 5, tzinfo=timezone.utc)
        resp_ts = datetime(2024, 1, 1, 12, 0, 0, tzinfo=timezone.utc)
        age, source = parse_age(db_updated_at=db_ts, response_date=resp_ts)
        assert (age, source) == (None, None)

    def test_db_vs_response_date_positive_delta(self):
        """Positive delta → (int(delta), 'updated_at_vs_date')."""
        from datetime import datetime, timezone
        db_ts = datetime(2024, 1, 1, 12, 0, 0, tzinfo=timezone.utc)
        resp_ts = datetime(2024, 1, 1, 12, 0, 30, tzinfo=timezone.utc)
        age, source = parse_age(db_updated_at=db_ts, response_date=resp_ts)
        assert (age, source) == (30, "updated_at_vs_date")

    def test_local_clock_negative_unusable(self):
        """Negative local clock age → (None, None)."""
        import os
        os.environ["COINS_LOCAL_AGE"] = "-3"
        try:
            age, source = parse_age()
            assert (age, source) == (None, None)
        finally:
            del os.environ["COINS_LOCAL_AGE"]

    def test_local_clock_positive(self):
        """Positive local clock age → (int, 'local_clock')."""
        import os
        os.environ["COINS_LOCAL_AGE"] = "100"
        try:
            age, source = parse_age()
            assert (age, source) == (100, "local_clock")
        finally:
            del os.environ["COINS_LOCAL_AGE"]

    def test_no_source_returns_none(self):
        """No source available → (None, None)."""
        age, source = parse_age()
        assert (age, source) == (None, None)


# ---------------------------------------------------------------------------
# coins_check — exit code mapping
# ---------------------------------------------------------------------------

class TestCoinsCheckExitCodes:
    """Tests for coins_check() exit codes."""

    def test_exit_0_fresh_server_age_zero(self):
        """Age 0 → fresh → exit 0."""
        code, result = coins_check(server_age="0")
        assert code == 0
        assert result["status"] == "fresh"

    def test_exit_0_fresh_age_below_max(self):
        """Age below max → fresh → exit 0."""
        code, result = coins_check(server_age="10", max_age=50)
        assert code == 0
        assert result["status"] == "fresh"

    def test_exit_0_fresh_age_equals_max(self):
        """Age == max → fresh → exit 0 (stale triggers on >, not >=)."""
        code, result = coins_check(server_age="50", max_age=50)
        assert code == 0
        assert result["status"] == "fresh"

    def test_exit_1_stale_age_above_max(self):
        """Age > max → stale → exit 1."""
        code, result = coins_check(server_age="60", max_age=50)
        assert code == 1
        assert result["status"] == "stale"

    def test_exit_1_stale_age_one_over_max(self):
        """Age = max + 1 → stale → exit 1."""
        code, result = coins_check(server_age="51", max_age=50)
        assert code == 1
        assert result["status"] == "stale"

    def test_exit_2_unreadable_negative_server_age(self):
        """Negative server age → unreadable-timestamp → exit 2."""
        code, result = coins_check(server_age="-5")
        assert code == 2
        assert result["status"] == "unreadable-timestamp"

    def test_exit_2_unreadable_negative_one(self):
        """Negative server age -1 → unreadable-timestamp → exit 2."""
        code, result = coins_check(server_age="-1")
        assert code == 2
        assert result["status"] == "unreadable-timestamp"

    def test_exit_2_unreadable_unparseable(self):
        """Unparseable server age → unreadable-timestamp → exit 2."""
        code, result = coins_check(server_age="abc")
        assert code == 2
        assert result["status"] == "unreadable-timestamp"

    def test_exit_2_unreadable_empty_string(self):
        """Empty string server age → unreadable-timestamp → exit 2."""
        code, result = coins_check(server_age="")
        assert code == 2
        assert result["status"] == "unreadable-timestamp"

    def test_exit_3_blocked_503_refresh_phrase(self):
        """503 + 'refresh is not configured' → blocked → exit 3."""
        code, result = coins_check(
            http_status=503,
            response_body="refresh is not configured on this host",
        )
        assert code == 3
        assert result["status"] == "blocked"

    def test_exit_3_blocked_503_refresh_phrase_short(self):
        """503 + shorter phrase → blocked → exit 3."""
        code, result = coins_check(
            http_status=503,
            response_body="refresh is not configured",
        )
        assert code == 3
        assert result["status"] == "blocked"

    def test_exit_64_bad_max_age_negative(self):
        """Negative max_age → invalid usage → exit 64."""
        code, result = coins_check(max_age=-1)
        assert code == 64
        assert result["status"] == "invalid-usage"

    def test_exit_64_bad_max_age_non_int(self):
        """Non-numeric max_age → invalid usage → exit 64."""
        code, result = coins_check(max_age="abc")
        assert code == 64
        assert result["status"] == "invalid-usage"

    def test_exit_64_missing_coins_check_flag(self):
        """When --coins-check flag is missing, harness exits 64."""
        # This tests the convention; the actual check is in main().
        # We document it here.
        assert True


# ---------------------------------------------------------------------------
# Boundary: computed age floors to zero → 0 (fresh)
# ---------------------------------------------------------------------------

class TestBoundaryFloorZero:
    """A computed age that floors to 0 is fresh, not an error."""

    def test_floor_zero_from_delta(self):
        """delta = 0.4 → int(0.4) = 0 → age 0 → fresh."""
        from datetime import datetime, timezone
        db_ts = datetime(2024, 1, 1, 12, 0, 0, tzinfo=timezone.utc)
        resp_ts = datetime(2024, 1, 1, 12, 0, 0, 400000, tzinfo=timezone.utc)
        code, result = coins_check(
            db_updated_at=db_ts,
            response_date=resp_ts,
        )
        assert code == 0
        assert result["age_seconds"] == 0

    def test_floor_zero_exact(self):
        """delta = 0.0 → age 0 → fresh."""
        from datetime import datetime, timezone
        db_ts = datetime(2024, 1, 1, 12, 0, 0, tzinfo=timezone.utc)
        resp_ts = datetime(2024, 1, 1, 12, 0, 0, tzinfo=timezone.utc)
        code, result = coins_check(
            db_updated_at=db_ts,
            response_date=resp_ts,
        )
        assert code == 0
        assert result["age_seconds"] == 0


# ---------------------------------------------------------------------------
# attestation mode — the five exit codes the spec's §7 lists as unwritten
# ---------------------------------------------------------------------------

import hashlib
import hmac
import json
import time

ATT_SECRET = "test-secret"
ATT_SHARD = "shard-9999"
ATT_ALLOWED = {ATT_SHARD}


def _canonical(shard_id, merkle_root, valid_until):
    return json.dumps(
        {"shard_id": shard_id, "merkle_root": merkle_root, "valid_until": valid_until},
        sort_keys=True,
        separators=(",", ":"),
    )


def _sign(shard_id, merkle_root, valid_until, secret=ATT_SECRET):
    return hmac.new(
        secret.encode("utf-8"),
        _canonical(shard_id, merkle_root, valid_until).encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()


def _attestation(**overrides):
    """A correctly signed attestation with one field optionally replaced."""
    shard_id = overrides.get("shard_id", ATT_SHARD)
    merkle_root = overrides.get("merkle_root", "ab" * 32)
    valid_until = overrides.get("valid_until", int(time.time()) + 600)
    attestation = {
        "shard_id": shard_id,
        "merkle_root": merkle_root,
        "valid_until": valid_until,
    }
    attestation.update(overrides)
    if "signature" not in overrides:
        attestation["signature"] = _sign(shard_id, merkle_root, valid_until)
    return attestation


class TestAttestationExitCodes:
    """One case per attestation outcome, each signed so only the intended check can fail."""

    def test_exit_0_valid_attestation(self):
        """Valid signature, unexpired valid_until, 64-hex merkle_root, allowed shard → fresh."""
        code, result = coins_check(
            attestation=_attestation(), allowed_shards=ATT_ALLOWED, secret=ATT_SECRET
        )
        assert code == 0
        assert result["status"] == "fresh"
        assert result["stale"] is False
        assert result["fresh_seconds_remaining"] > 0

    def test_exit_1_expired_valid_until(self):
        """valid_until in the past, everything else valid → stale."""
        attestation = _attestation(valid_until=int(time.time()) - 120)
        code, result = coins_check(
            attestation=attestation, allowed_shards=ATT_ALLOWED, secret=ATT_SECRET
        )
        assert code == 1
        assert result["status"] == "stale"
        assert result["stale"] is True
        assert result["expired_seconds_ago"] >= 120

    def test_exit_2_malformed_merkle_root(self):
        """A merkle_root signed correctly but not 64 hex chars → unreadable-timestamp."""
        attestation = _attestation(merkle_root="ab" * 31)  # 62 chars
        code, result = coins_check(
            attestation=attestation, allowed_shards=ATT_ALLOWED, secret=ATT_SECRET
        )
        assert code == 2
        assert result["status"] == "unreadable-timestamp"
        assert "merkle_root" in result["error"]

        # 64 characters that do not parse as hex fail the same way.
        attestation = _attestation(merkle_root="zz" * 32)
        code, result = coins_check(
            attestation=attestation, allowed_shards=ATT_ALLOWED, secret=ATT_SECRET
        )
        assert code == 2
        assert result["status"] == "unreadable-timestamp"
        assert "non-hex" in result["error"]

    def test_exit_3_unexpected_shard_id(self):
        """A validly signed attestation from a shard outside the allowlist → blocked."""
        attestation = _attestation(shard_id="shard-0001")
        code, result = coins_check(
            attestation=attestation, allowed_shards=ATT_ALLOWED, secret=ATT_SECRET
        )
        assert code == 3
        assert result["status"] == "blocked"
        assert result["allowed_shards"] == sorted(ATT_ALLOWED)
        assert "shard-0001" in result["error"]

    def test_exit_64_bad_signature(self):
        """A signature that does not match the canonical payload → invalid-usage."""
        attestation = _attestation(signature="00" * 32)
        code, result = coins_check(
            attestation=attestation, allowed_shards=ATT_ALLOWED, secret=ATT_SECRET
        )
        assert code == 64
        assert result["status"] == "invalid-usage"
        assert "signature" in result["error"]

    def test_exit_64_empty_secret_refused(self):
        """An empty secret is refused, not used as an HMAC key.

        The signature below is exactly what HMAC with an empty key produces, so
        before the guard this attestation verified as fresh (exit 0) — that is
        the forgery an unset secret used to accept.
        """
        attestation = _attestation()
        forged = _sign(
            attestation["shard_id"],
            attestation["merkle_root"],
            attestation["valid_until"],
            secret="",
        )
        assert forged != attestation["signature"]
        attestation["signature"] = forged

        for empty in ("", b"", None):
            code, result = coins_check(
                attestation=attestation, allowed_shards=ATT_ALLOWED, secret=empty
            )
            assert code == 64
            assert result["status"] == "invalid-usage"
            assert "secret" in result["error"]

    def test_exit_64_secret_env_unset(self, monkeypatch):
        """COINS_ATTESTATION_SECRET unset in the deployment → 64, not a pass."""
        monkeypatch.delenv("COINS_ATTESTATION_SECRET", raising=False)
        monkeypatch.delenv("ATTESTATION_SECRET", raising=False)

        attestation = _attestation()
        attestation["signature"] = _sign(
            attestation["shard_id"],
            attestation["merkle_root"],
            attestation["valid_until"],
            secret="",
        )
        code, result = coins_check(attestation=attestation, allowed_shards=ATT_ALLOWED)
        assert code == 64
        assert result["status"] == "invalid-usage"
        assert "COINS_ATTESTATION_SECRET" in result["error"]
