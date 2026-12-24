#!/usr/bin/env python3
"""Tests for migrate_ledger.py against a throwaway local PostgreSQL server.

By default the tests use the pgserver package (test-only) to start a temporary
local PostgreSQL instance. To run against an existing throwaway database
instead, set TEST_PG_DSN to its connection string. The database name must end
in _test, otherwise the test refuses to start. Run from
database/deploy/single-server:
    .venv/bin/pip install pgserver
    .venv/bin/python -m unittest test_migrate_ledger -v
"""
import contextlib
import io
import os
import sys
import tempfile
import unittest
from decimal import Decimal
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import migrate_ledger as ml

try:
    import pgserver
    import psycopg
except ImportError:  # pragma: no cover
    pgserver = None
    psycopg = None

SAMPLE_DUMP = HERE / "testdata" / "sample_ledger.sql"
SCHEMA_SQL = (HERE / "schema.sql").read_text(encoding="utf-8")

def require_test_database_name(dbname: str) -> None:
    """Refuse an external test database unless its name ends in _test."""
    if not dbname.endswith("_test"):
        raise RuntimeError(
            "TEST_PG_DSN database name must end in _test; refusing "
            f"database {dbname!r} so a real database cannot be reset"
        )


MINI_DUMP = """-- mini dump
CREATE TABLE `ledger_entries` (
  `id` bigint(20) NOT NULL,
  `origin_node` enum('windows','linux','x10') NOT NULL,
  `amount` decimal(19,4) NOT NULL,
  `timestamp` datetime NOT NULL
);
INSERT INTO `ledger_entries` (`id`, `origin_node`, `amount`, `timestamp`) VALUES
(1, 'x10', '5.0000', '2026-12-01 00:00:00'),
(2, 'x10', '2.5000', '2026-12-01 00:00:01');
CREATE TABLE `cached_balance` (
  `origin_node` enum('windows','linux','x10') NOT NULL,
  `balance` decimal(19,4) NOT NULL,
  `updated_at` datetime NOT NULL
);
INSERT INTO `cached_balance` (`origin_node`, `balance`, `updated_at`) VALUES
('x10', '7.5000', '2026-12-01 00:00:02');
"""


@unittest.skipIf(psycopg is None, "psycopg is needed")
class MigrateLedgerTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        external_dsn = os.environ.get("TEST_PG_DSN")
        if external_dsn:
            cls.dsn = external_dsn
            cls.server = None
            cls._tmp = None
            with psycopg.connect(cls.dsn, autocommit=True) as conn:
                dbname = conn.info.dbname
            require_test_database_name(dbname)
            return
        if pgserver is None:
            raise unittest.SkipTest("set TEST_PG_DSN or install pgserver")
        cls._tmp = tempfile.TemporaryDirectory(prefix="migrate-ledger-test-")
        cls.server = pgserver.get_server(cls._tmp.name, cleanup_mode=None)
        cls.dsn = cls.server.get_uri()

    @classmethod
    def tearDownClass(cls):
        if cls.server is not None:
            cls.server.cleanup()
        if cls._tmp is not None:
            cls._tmp.cleanup()

    def setUp(self):
        with psycopg.connect(self.dsn, autocommit=True) as conn:
            conn.execute("DROP SCHEMA public CASCADE; CREATE SCHEMA public;")
            conn.execute(SCHEMA_SQL)

    def write_dump(self, text: str) -> Path:
        handle = tempfile.NamedTemporaryFile(
            "w", suffix=".sql", encoding="utf-8", delete=False
        )
        with handle:
            handle.write(text)
        path = Path(handle.name)
        self.addCleanup(path.unlink)
        return path

    def run_cli(self, dump: Path, apply: bool = True):
        argv = ["--dump", str(dump)]
        if apply:
            argv += ["--apply", "--dsn", self.dsn]
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = ml.main(argv)
        return code, out.getvalue(), err.getvalue()

    def fetch_all(self, sql: str, params=None):
        with psycopg.connect(self.dsn) as conn:
            return conn.execute(sql, params).fetchall()

    def test_external_database_name_must_end_with_test(self):
        require_test_database_name("fiatgodx_migrate_test")
        for dbname in (
            "fiatgodx_scan",
            "fiatgodx_migrate_selftest",
            "ledger_test_backup",
        ):
            with self.assertRaises(RuntimeError):
                require_test_database_name(dbname)

    def test_dry_run_sample(self):
        code, out, err = self.run_cli(SAMPLE_DUMP, apply=False)
        self.assertEqual(code, 0, err)
        self.assertIn("PASS: dry run", out)
        self.assertIn("windows: rows=2 balance=100.2500", out)
        self.assertIn("linux: rows=1 balance=25.5000", out)
        self.assertIn("x10: rows=2 balance=10.2500", out)
        self.assertEqual(self.fetch_all("SELECT count(*) FROM ledger_entries"), [(0,)])

    def test_apply_sample(self):
        code, out, err = self.run_cli(SAMPLE_DUMP)
        self.assertEqual(code, 0, err)
        self.assertIn("migration PASS", out)
        self.assertIn("identity sequence next id: 8", out)

        rows = self.fetch_all(
            "SELECT id, origin_node, amount, timestamp FROM ledger_entries ORDER BY id"
        )
        self.assertEqual([row[0] for row in rows], [1, 2, 3, 4, 7])
        self.assertEqual(
            [(row[1], row[2]) for row in rows],
            [
                ("windows", Decimal("100.0000")),
                ("linux", Decimal("25.5000")),
                ("x10", Decimal("12.5000")),
                ("x10", Decimal("-2.2500")),
                ("windows", Decimal("0.2500")),
            ],
        )

        balances = {
            origin: (balance, updated_at.strftime("%Y-%m-%d %H:%M:%S"))
            for origin, balance, updated_at in self.fetch_all(
                "SELECT origin_node, balance, updated_at FROM cached_balance"
            )
        }
        self.assertEqual(
            balances,
            {
                "windows": (Decimal("100.2500"), "2026-12-01 10:20:05"),
                "linux": (Decimal("25.5000"), "2026-12-01 10:05:01"),
                "x10": (Decimal("10.2500"), "2026-12-01 10:15:02"),
            },
        )

        # A normal insert without an id must use max(id) + 1 and still update balance.
        with psycopg.connect(self.dsn) as conn:
            new_id = conn.execute(
                "INSERT INTO ledger_entries (origin_node, amount, timestamp) "
                "VALUES ('windows', 1.0000, '2026-12-01 11:00:00') RETURNING id"
            ).fetchone()[0]
            self.assertEqual(new_id, 8)
            conn.commit()
        self.assertEqual(
            self.fetch_all(
                "SELECT balance FROM cached_balance WHERE origin_node = 'windows'"
            ),
            [(Decimal("101.2500"),)],
        )

    def test_column_order_is_respected(self):
        dump = self.write_dump(
            """CREATE TABLE `ledger_entries` (`id` bigint, `origin_node` varchar(16),
                 `amount` decimal(19,4), `timestamp` datetime);
            INSERT INTO `ledger_entries` (`timestamp`, `amount`, `origin_node`, `id`) VALUES
            ('2026-12-01 00:00:00', '3.0000', 'linux', 5);
            CREATE TABLE `cached_balance` (`origin_node` varchar(16), `balance` decimal(19,4),
                 `updated_at` datetime);
            INSERT INTO `cached_balance` VALUES ('linux', '3.0000', '2026-12-01 00:00:01');
            """
        )
        code, out, err = self.run_cli(dump)
        self.assertEqual(code, 0, err)
        self.assertEqual(
            self.fetch_all("SELECT id, origin_node, amount FROM ledger_entries"),
            [(5, "linux", Decimal("3.0000"))],
        )

    def test_balance_mismatch_rolls_back(self):
        dump = self.write_dump(MINI_DUMP.replace("'7.5000'", "'7.0000'"))
        code, out, err = self.run_cli(dump)
        self.assertEqual(code, 1)
        self.assertIn("source balance check failed", err)
        self.assertEqual(self.fetch_all("SELECT count(*) FROM ledger_entries"), [(0,)])
        self.assertEqual(self.fetch_all("SELECT count(*) FROM cached_balance"), [(0,)])

    def test_duplicate_id_is_rejected(self):
        dump = self.write_dump(
            MINI_DUMP.replace(
                "(2, 'x10', '2.5000', '2026-12-01 00:00:01')",
                "(1, 'x10', '2.5000', '2026-12-01 00:00:01')",
            )
        )
        code, out, err = self.run_cli(dump)
        self.assertEqual(code, 1)
        self.assertIn("duplicate ledger id 1", err)
        self.assertEqual(self.fetch_all("SELECT count(*) FROM ledger_entries"), [(0,)])

    def test_bad_origin_is_rejected(self):
        dump = self.write_dump(MINI_DUMP.replace("(1, 'x10'", "(1, 'solaris'"))
        code, out, err = self.run_cli(dump)
        self.assertEqual(code, 1)
        self.assertIn("origin_node", err)
        self.assertEqual(self.fetch_all("SELECT count(*) FROM ledger_entries"), [(0,)])

    def test_missing_cached_table_is_rejected(self):
        dump = self.write_dump(MINI_DUMP.split("CREATE TABLE `cached_balance`")[0])
        code, out, err = self.run_cli(dump)
        self.assertEqual(code, 1)
        self.assertIn("does not contain table", err)
        self.assertEqual(self.fetch_all("SELECT count(*) FROM ledger_entries"), [(0,)])

    def test_nonempty_target_is_rejected(self):
        with psycopg.connect(self.dsn) as conn:
            conn.execute(
                "INSERT INTO ledger_entries (origin_node, amount, timestamp) "
                "VALUES ('linux', 1.0000, '2026-01-01 00:00:00')"
            )
            conn.commit()
        dump = self.write_dump(MINI_DUMP)
        code, out, err = self.run_cli(dump)
        self.assertEqual(code, 1)
        self.assertIn("not empty", err)
        self.assertEqual(self.fetch_all("SELECT count(*) FROM ledger_entries"), [(1,)])
        self.assertEqual(
            self.fetch_all("SELECT balance FROM cached_balance WHERE origin_node = 'linux'"),
            [(Decimal("1.0000"),)],
        )

    def test_repeat_apply_is_rejected(self):
        code, out, err = self.run_cli(SAMPLE_DUMP)
        self.assertEqual(code, 0, err)
        code, out, err = self.run_cli(SAMPLE_DUMP)
        self.assertEqual(code, 1)
        self.assertIn("not empty", err)
        self.assertEqual(self.fetch_all("SELECT count(*) FROM ledger_entries"), [(5,)])


if __name__ == "__main__":
    unittest.main()
