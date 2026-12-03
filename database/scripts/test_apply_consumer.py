"""pytest suite for scripts/apply_consumer.py — the monotonic apply guard.

Run:  pytest scripts/test_apply_consumer.py

No database is involved: a fake connection records what would have been
executed, so the assertions are on the statements and on APPLIED_AT. The
behaviour under test is which records reach the database at all — the upsert
itself is MariaDB's `ON DUPLICATE KEY UPDATE`, which this suite does not
re-implement.
"""

import pytest

try:
    from scripts import apply_consumer
    from scripts.apply_consumer import APPLIED_AT, apply_record, record_identity
except ImportError:  # running from inside scripts/
    import apply_consumer
    from apply_consumer import APPLIED_AT, apply_record, record_identity


LIVE_ROW = {"id": 1, "email": "a@example.com", "deleted_at": None}
SOFT_DELETED_ROW = {"id": 1, "email": "a@example.com", "deleted_at": "2026-12-01 10:00:00"}


class FakeCursor:
    def __init__(self, conn):
        self.conn = conn

    def execute(self, sql, params=None):
        self.conn.executed.append((sql, list(params) if params is not None else None))
        if self.conn.fail_on is not None and self.conn.fail_on in sql:
            raise RuntimeError("simulated driver failure")

    def close(self):
        pass


class FakeConn:
    def __init__(self, fail_on=None):
        self.executed = []
        self.commits = 0
        self.rollbacks = 0
        self.fail_on = fail_on

    def cursor(self):
        return FakeCursor(self)

    def commit(self):
        self.commits += 1

    def rollback(self):
        self.rollbacks += 1


@pytest.fixture(autouse=True)
def clean_guard():
    """Every test starts with no watermark: the guard is process state."""
    APPLIED_AT.clear()
    yield
    APPLIED_AT.clear()


class TestStaleEventsCannotRevive:
    def test_replayed_live_event_after_delete_is_skipped(self):
        """The headline case: delete at offset 5, replay of offset 3."""
        conn = FakeConn()
        assert apply_record(conn, "accounts", SOFT_DELETED_ROW, position=(0, 5))
        assert apply_record(conn, "accounts", LIVE_ROW, position=(0, 3)) is True

        assert len(conn.executed) == 1, "the stale live row must not be written"
        assert conn.commits == 1
        assert APPLIED_AT[("accounts", "1")] == (0, 5)

    def test_out_of_order_live_event_cannot_clear_deleted_at(self):
        """A live row whose offset is older than the applied delete stays out."""
        conn = FakeConn()
        apply_record(conn, "accounts", SOFT_DELETED_ROW, key={"id": 1}, position=(0, 9))
        apply_record(conn, "accounts", LIVE_ROW, key={"id": 1}, position=(0, 8))

        assert len(conn.executed) == 1
        assert APPLIED_AT[record_identity("accounts", LIVE_ROW, {"id": 1})] == (0, 9)

    def test_redelivered_offset_is_not_reapplied(self):
        """At-least-once delivery: the same offset twice applies once."""
        conn = FakeConn()
        assert apply_record(conn, "settings", LIVE_ROW, position=(2, 4))
        assert apply_record(conn, "settings", LIVE_ROW, position=(2, 4)) is True
        assert len(conn.executed) == 1

    def test_older_offset_in_another_partition_is_not_stale(self):
        """Ordering is per partition; a lower offset in a different one is new."""
        conn = FakeConn()
        apply_record(conn, "accounts", LIVE_ROW, key={"id": 1}, position=(0, 9))
        apply_record(conn, "accounts", LIVE_ROW, key={"id": 1}, position=(1, 2))
        assert len(conn.executed) == 2

    def test_stale_row_does_not_block_another_row(self):
        """The watermark is per record key, not global."""
        conn = FakeConn()
        apply_record(conn, "accounts", {"id": 1, "deleted_at": "ts"}, key={"id": 1}, position=(0, 9))
        apply_record(conn, "accounts", LIVE_ROW, key={"id": 1}, position=(0, 2))
        apply_record(conn, "accounts", {"id": 2, "deleted_at": None}, key={"id": 2}, position=(0, 2))
        assert len(conn.executed) == 2


class TestNewerEventsApply:
    def test_newer_revival_is_applied(self):
        """A revival is legitimate when it is the newer record."""
        conn = FakeConn()
        apply_record(conn, "accounts", SOFT_DELETED_ROW, position=(0, 5))
        assert apply_record(conn, "accounts", LIVE_ROW, position=(0, 7)) is True

        assert len(conn.executed) == 2
        sql, params = conn.executed[1]
        assert sql.startswith("INSERT INTO accounts")
        assert "ON DUPLICATE KEY UPDATE" in sql
        assert None in params, "the revival writes deleted_at = NULL"

    def test_newer_delete_is_applied(self):
        conn = FakeConn()
        apply_record(conn, "accounts", LIVE_ROW, position=(0, 5))
        apply_record(conn, "accounts", SOFT_DELETED_ROW, position=(0, 6))
        assert len(conn.executed) == 2
        sql, params = conn.executed[1]
        assert "ON DUPLICATE KEY UPDATE" in sql
        assert "2026-12-01 10:00:00" in params


class TestUnorderedAndFailedApplies:
    def test_missing_position_fails_closed(self):
        """No offset means no ordering, so a mutable row is not written."""
        conn = FakeConn()
        assert apply_record(conn, "accounts", LIVE_ROW) is False
        assert conn.executed == []
        assert conn.commits == 0

    def test_failed_upsert_does_not_advance_the_watermark(self):
        conn = FakeConn(fail_on="ON DUPLICATE KEY UPDATE")
        assert apply_record(conn, "accounts", LIVE_ROW, position=(0, 5)) is False
        assert conn.rollbacks == 1
        assert conn.commits == 0
        assert APPLIED_AT == {}
        # The same offset is retried once the driver recovers.
        conn.fail_on = None
        assert apply_record(conn, "accounts", LIVE_ROW, position=(0, 5)) is True
        assert APPLIED_AT[("accounts", "1")] == (0, 5)

    def test_upsert_params_match_placeholders(self):
        """Regression: the old code passed one extra parameter to the driver."""
        conn = FakeConn()
        apply_record(conn, "accounts", LIVE_ROW, position=(0, 1))
        sql, params = conn.executed[0]
        assert sql.count("%s") == len(params)


class TestUnchangedBehaviour:
    def test_ledger_entries_stay_insert_only_and_order_free(self):
        conn = FakeConn()
        assert apply_record(conn, "ledger_entries", {"id": 7, "amount": 5}) is True
        sql, _ = conn.executed[0]
        assert sql.startswith("INSERT IGNORE INTO ledger_entries")
        assert APPLIED_AT == {}

    def test_immutable_columns_are_not_written(self):
        conn = FakeConn()
        fields = dict(LIVE_ROW, origin_node="linux", created_at="2026-01-01 00:00:00")
        apply_record(conn, "accounts", fields, position=(0, 1))
        sql, params = conn.executed[0]
        assert "origin_node" not in sql
        assert "created_at" not in sql
        assert sql.count("%s") == len(params)

    def test_unknown_table_is_refused(self):
        conn = FakeConn()
        assert apply_record(conn, "invoices", LIVE_ROW, position=(0, 1)) is False
        assert conn.executed == []
