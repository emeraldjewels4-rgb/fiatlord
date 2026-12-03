"""Tests for scripts/sql_reader_check.py and the reader it exists to watch.

The check's own scan is text-level, so the interesting case is the one query
that never has a table name next to FROM: `scripts/recon_check.py`'s
`live_snapshot()`, the only place in the repository that reads
`accounts`/`settings`. These tests call that function with the node-reading
helpers replaced by fakes, capture the SQL it would have sent, and then put that
SQL through the check — both as written and with the predicate removed, so a
regression in either direction fails here rather than passing quietly.

No database and no MySQL client are involved: `read_rows`, `table_exists`,
`pk_columns` and `table_columns` are patched, which is exactly the seam
`live_snapshot` uses to reach a node.

Run:  python3 -m unittest scripts.test_sql_reader_check -v
      pytest scripts/test_sql_reader_check.py
"""

import ast
import contextlib
import io
import os
import unittest

try:
    from scripts import recon_check, sql_reader_check
except ImportError:  # running from inside scripts/
    import recon_check
    import sql_reader_check

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def findings_for(source, name="case.py"):
    """Scan a Python source string the way the checker scans a file."""
    findings, notes = [], []
    tree = ast.parse(source, filename=name)
    constants = sql_reader_check.module_constants(tree)
    sql_reader_check.scan_python(tree, name, findings, notes, constants)
    return findings, notes


def scan_text(text):
    findings, notes = [], []
    sql_reader_check.scan_chunk(text, "chunk.sql", 1, findings, notes)
    return findings, notes


class Capture:
    """Stand-in for recon_check.read_rows that records the SQL it was given."""

    def __init__(self, rows=None):
        self.statements = []
        self.labels = []
        self.rows = [] if rows is None else rows

    def __call__(self, config, client, host, port, sql, label):
        self.statements.append(sql)
        self.labels.append(label)
        return self.rows


class LiveSnapshotCase(unittest.TestCase):
    """The real mutable read, captured and then handed to the check."""

    def capture(self, table):
        recorder = Capture()
        originals = (
            recon_check.read_rows,
            recon_check.table_exists,
            recon_check.pk_columns,
            recon_check.table_columns,
        )
        recon_check.read_rows = recorder
        recon_check.table_exists = lambda *args: True
        recon_check.pk_columns = lambda *args: ["id"]
        recon_check.table_columns = lambda *args: ["id", "email", "balance", "deleted_at"]
        try:
            snapshot = recon_check.live_snapshot(None, "mysql", "db1", 3306, table)
        finally:
            (
                recon_check.read_rows,
                recon_check.table_exists,
                recon_check.pk_columns,
                recon_check.table_columns,
            ) = originals
        self.assertEqual(snapshot, {})
        self.assertEqual(len(recorder.statements), 1)
        return recorder.statements[0]

    def test_mutable_read_filters_deleted_at_for_both_tables(self):
        for table in recon_check.MUTABLE_TABLES:
            with self.subTest(table=table):
                sql = self.capture(table)
                self.assertIn(f"`{table}`", sql)
                self.assertIn("deleted_at IS NULL", sql)

    def test_ledger_read_is_not_a_mutable_read(self):
        recorder = Capture(rows=[("windows", "3")])
        original = recon_check.read_rows
        recon_check.read_rows = recorder
        try:
            recon_check.ledger_counts(
                type("C", (), {"window_hours": 24})(), "mysql", "db1", 3306
            )
        finally:
            recon_check.read_rows = original
        self.assertTrue(recorder.statements)
        self.assertIn("ledger_entries", recorder.statements[0])
        for statement in recorder.statements:
            self.assertNotIn("deleted_at", statement)

    def test_check_accepts_that_read_as_written(self):
        sql = self.capture("accounts")
        findings, _ = scan_text(sql)
        self.assertEqual(findings, [], "a filtered mutable read must not be flagged")

    def test_check_flags_the_same_read_without_the_predicate(self):
        sql = self.capture("accounts")
        unfiltered = sql.replace("WHERE deleted_at IS NULL", "")
        self.assertNotEqual(unfiltered, sql)
        findings, _ = scan_text(unfiltered)
        self.assertEqual(len(findings), 1, findings)
        self.assertEqual(findings[0][2], "static")


class ReconSourceIsVisible(unittest.TestCase):
    """Scanning recon_check.py itself must surface its interpolated read."""

    def setUp(self):
        path = os.path.join(REPO_ROOT, "scripts", "recon_check.py")
        with open(path, encoding="utf-8") as handle:
            self.source = handle.read()
        self.findings, self.notes = findings_for(self.source, "scripts/recon_check.py")

    def test_no_findings_in_the_real_file(self):
        self.assertEqual(self.findings, [])

    def test_interpolated_mutable_read_is_reported_as_covered(self):
        covered = [detail for _, detail in self.notes if "deleted_at IS NULL" in detail]
        self.assertTrue(
            covered,
            "live_snapshot's interpolated read must be reported by the check, "
            f"not skipped silently; notes were {self.notes}",
        )
        self.assertTrue(any("{table}" in detail for detail in covered))

    def test_ledger_statement_is_resolved_not_reported(self):
        for _, detail in self.notes:
            self.assertNotIn("ledger_entries", detail)
        for _, detail, _kind in self.findings:
            self.assertNotIn("ledger_entries", detail)


class InterpolatedTargets(unittest.TestCase):
    """The scanner's behaviour on placeholders, with and without resolution."""

    def test_unresolved_placeholder_without_predicate_fails(self):
        findings, notes = findings_for(
            'def read(conn, table):\n'
            '    return conn.execute(f"SELECT id FROM `{table}` WHERE id > 5")\n'
        )
        self.assertEqual(len(findings), 1)
        self.assertEqual(findings[0][2], "dynamic")
        self.assertEqual(notes, [])

    def test_unresolved_placeholder_with_predicate_is_covered(self):
        findings, notes = findings_for(
            'def read(conn, table):\n'
            '    return conn.execute(f"SELECT id FROM `{table}` WHERE deleted_at IS NULL")\n'
        )
        self.assertEqual(findings, [])
        self.assertEqual(len(notes), 1)

    def test_format_argument_resolves_to_a_ledger_table(self):
        findings, notes = findings_for(
            'LEDGER = "ledger_entries"\n'
            'def counts(window):\n'
            '    return ("SELECT COUNT(*) FROM `{}` WHERE `timestamp` >= NOW() - INTERVAL {} HOUR"'
            ").format(LEDGER, window)\n"
        )
        self.assertEqual(findings, [])
        self.assertEqual(notes, [])

    def test_format_argument_resolves_to_a_mutable_table(self):
        findings, notes = findings_for(
            'sql = ("SELECT id FROM `{}` WHERE id > %s").format("accounts")\n'
        )
        self.assertEqual(len(findings), 1)
        self.assertEqual(findings[0][2], "static")

    def test_static_mutable_read_without_filter_fails(self):
        findings, _ = findings_for('sql = "SELECT id FROM settings WHERE live = 1"\n')
        self.assertEqual(len(findings), 1)

    def test_documented_inverse_predicate_is_accepted(self):
        findings, _ = findings_for(
            'sql = "SELECT COUNT(*) FROM accounts WHERE deleted_at IS NOT NULL"\n'
        )
        self.assertEqual(findings, [])


class RepositoryScan(unittest.TestCase):
    def test_repository_passes(self):
        stdout = io.StringIO()
        with contextlib.redirect_stdout(stdout):
            code = sql_reader_check.main(
                [
                    "sql_reader_check.py",
                    os.path.join(REPO_ROOT, "scripts"),
                    os.path.join(REPO_ROOT, "docs"),
                ]
            )
        self.assertEqual(code, sql_reader_check.PASS, stdout.getvalue())
        self.assertIn("interpolated-table reader", stdout.getvalue())


if __name__ == "__main__":
    unittest.main()
