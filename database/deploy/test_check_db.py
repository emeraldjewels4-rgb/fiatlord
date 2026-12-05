#!/usr/bin/env python3
"""Unit tests for the read-only database probe; no server or credentials needed."""

from __future__ import annotations

import contextlib
import io
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import mock

from database.deploy import check_db


class SecretParsing(unittest.TestCase):
    def test_quotes_and_last_value_wins(self) -> None:
        values = check_db.parse_secrets(
            "\n".join(
                [
                    "# comment",
                    "MYSQL_HOST__LINUX=127.0.0.1",
                    'MYSQL_PASSWORD__LINUX="  p a s s  "',
                    "MYSQL_PASSWORD__LINUX=abc\"def",
                    "EMPTY='   '",
                    "",
                ]
            )
        )
        self.assertEqual(values["MYSQL_HOST__LINUX"], "127.0.0.1")
        self.assertEqual(values["MYSQL_PASSWORD__LINUX"], 'abc"def')
        self.assertEqual(values["EMPTY"], "")

    def test_suffix_wins_over_bare_and_unknown_node_fails_closed(self) -> None:
        values = {"MYSQL_HOST": "bare", "MYSQL_HOST__LINUX": "suffixed"}
        self.assertEqual(check_db.resolve_secret(values, "MYSQL_HOST", "linux"), "suffixed")
        self.assertEqual(check_db.resolve_secret(values, "MYSQL_HOST", "windows"), "bare")
        with self.assertRaises(check_db.ConfigError):
            check_db.ensure_node_suffix(values, "windows")

    def test_missing_key_message_never_includes_a_value(self) -> None:
        values = {"MYSQL_HOST__LINUX": "127.0.0.1", "MYSQL_PASSWORD__LINUX": "do-not-print"}
        with self.assertRaises(check_db.ConfigError) as raised:
            check_db.endpoint_for(values, "linux", "mysql", "MYSQL_")
        message = str(raised.exception)
        self.assertIn("MYSQL_PORT", message)
        self.assertNotIn("do-not-print", message)


class SchemaValidation(unittest.TestCase):
    def inventory(self) -> check_db.Inventory:
        enum = "enum('windows','linux','x10')"
        return check_db.Inventory(
            columns={
                "ledger_entries": {
                    "id": "bigint",
                    "origin_node": enum,
                    "amount": "decimal(19,4)",
                    "timestamp": "datetime",
                },
                "cached_balance": {
                    "origin_node": enum,
                    "balance": "decimal(19,4)",
                    "updated_at": "datetime",
                },
                "accounts": {"deleted_at": "datetime"},
                "settings": {"deleted_at": "datetime"},
            },
            triggers={
                "ledger_entries": {"balance_after_insert", "ledger_entries_no_delete"},
            },
            indexes={
                "ledger_entries": {"PRIMARY", "idx_origin", "idx_ts"},
                "cached_balance": {"PRIMARY"},
                "accounts": {"idx_accounts_deleted_at"},
                "settings": {"idx_settings_deleted_at"},
            },
        )

    def test_complete_schema_passes(self) -> None:
        self.assertEqual(check_db.validate_schema(self.inventory()), [])

    def test_missing_soft_delete_and_trigger_are_reported(self) -> None:
        inventory = self.inventory()
        del inventory.columns["accounts"]["deleted_at"]
        del inventory.indexes["accounts"]
        inventory.triggers["ledger_entries"].remove("ledger_entries_no_delete")
        problems = check_db.validate_schema(inventory)
        self.assertTrue(any("accounts.deleted_at" in item for item in problems))
        self.assertTrue(any("idx_accounts_deleted_at" in item for item in problems))
        self.assertTrue(any("ledger_entries_no_delete" in item for item in problems))

    def test_optional_accounts_and_settings_may_be_absent(self) -> None:
        inventory = self.inventory()
        del inventory.columns["accounts"]
        del inventory.columns["settings"]
        del inventory.indexes["accounts"]
        del inventory.indexes["settings"]
        self.assertEqual(check_db.validate_schema(inventory), [])
        self.assertEqual(
            check_db.soft_delete_gaps(inventory), ["accounts", "settings"]
        )

    def test_origin_enum_must_cover_every_node(self) -> None:
        inventory = self.inventory()
        inventory.columns["ledger_entries"]["origin_node"] = "enum('windows','linux')"
        problems = check_db.validate_schema(inventory)
        self.assertTrue(any("x10" in item for item in problems))

    def test_wrong_amount_type_is_reported(self) -> None:
        inventory = self.inventory()
        inventory.columns["ledger_entries"]["amount"] = "int"
        problems = check_db.validate_schema(inventory)
        self.assertTrue(any("ledger_entries.amount" in item for item in problems))


class ResultCodes(unittest.TestCase):
    def test_fail_outranks_harness_and_blocked(self) -> None:
        result = check_db.RoleResult(
            "linux",
            "mysql",
            None,
            [
                check_db.Check("login", check_db.BLOCKED),
                check_db.Check("version", check_db.HARNESS),
                check_db.Check("schema", check_db.FAIL),
            ],
        )
        self.assertEqual(result.code(), check_db.FAIL)


class Redaction(unittest.TestCase):
    def test_resolved_secret_is_removed_from_errors(self) -> None:
        message = check_db.safe_error(
            RuntimeError("login failed for password=do-not-print; other text"),
            ["do-not-print"],
        )
        self.assertNotIn("do-not-print", message)
        self.assertIn("***", message)

    def test_user_name_is_removed_from_errors(self) -> None:
        message = check_db.safe_error(
            RuntimeError("Access denied for user 'scan_ws'@'host'"),
            ["scan_ws"],
        )
        self.assertNotIn("scan_ws", message)
        self.assertIn("***", message)


class FakeCursor:
    def __init__(self, complete: bool = True, optional: bool = True) -> None:
        self.complete = complete
        self.optional = optional
        self.rows: list[tuple] = []

    def execute(self, sql: str) -> None:
        if "VERSION()" in sql:
            self.rows = [("11.4.2-MariaDB", "mariadb.org binary distribution")]
        elif "information_schema.COLUMNS" in sql:
            enum = "enum('windows','linux','x10')"
            self.rows = [
                ("ledger_entries", "id", "bigint"),
                ("ledger_entries", "origin_node", enum),
                ("ledger_entries", "amount", "decimal(19,4)"),
                ("ledger_entries", "timestamp", "datetime"),
                ("cached_balance", "origin_node", enum),
                ("cached_balance", "balance", "decimal(19,4)"),
                ("cached_balance", "updated_at", "datetime"),
                ("accounts", "deleted_at", "datetime"),
                ("settings", "deleted_at", "datetime"),
            ] if self.complete else [("ledger_entries", "id", "bigint")]
            if not self.optional:
                self.rows = [row for row in self.rows if row[0] not in ("accounts", "settings")]
        elif "information_schema.TRIGGERS" in sql:
            self.rows = [
                ("balance_after_insert", "ledger_entries"),
                ("ledger_entries_no_delete", "ledger_entries"),
            ] if self.complete else []
            if not self.optional:
                self.rows = [row for row in self.rows if row[0] not in ("accounts", "settings")]
        elif "information_schema.STATISTICS" in sql:
            self.rows = [
                ("ledger_entries", "PRIMARY"),
                ("ledger_entries", "idx_origin"),
                ("ledger_entries", "idx_ts"),
                ("cached_balance", "PRIMARY"),
                ("accounts", "idx_accounts_deleted_at"),
                ("settings", "idx_settings_deleted_at"),
            ] if self.complete else []
            if not self.optional:
                self.rows = [row for row in self.rows if row[0] not in ("accounts", "settings")]
        else:
            self.rows = []

    def fetchone(self) -> tuple:
        return self.rows[0]

    def fetchall(self) -> list[tuple]:
        return self.rows

    def __enter__(self) -> "FakeCursor":
        return self

    def __exit__(self, *args) -> None:
        return None


class FakeConnection:
    def __init__(self, complete: bool = True, optional: bool = True) -> None:
        self.cursor_value = FakeCursor(complete, optional)
        self.closed = False

    def cursor(self) -> FakeCursor:
        return self.cursor_value

    def close(self) -> None:
        self.closed = True


@unittest.skipUnless(check_db.pymysql is not None, "PyMySQL is not installed")
class ProbeResult(unittest.TestCase):
    def endpoint(self) -> check_db.Endpoint:
        return check_db.Endpoint(
            node="linux",
            role="mysql",
            host="127.0.0.1",
            port=13307,
            user="scan_ws",
            password="do-not-print",
        )

    def test_complete_probe_passes_and_closes(self) -> None:
        connection = FakeConnection()
        with mock.patch.object(check_db.socket, "create_connection"), mock.patch.object(
            check_db.pymysql, "connect", return_value=connection
        ):
            result = check_db.run_endpoint(self.endpoint(), 1)
        self.assertEqual(result.code(), check_db.PASS)
        self.assertTrue(connection.closed)
        self.assertNotIn("do-not-print", str([item.detail for item in result.checks]))

    def test_absent_optional_tables_are_not_run_not_pass(self) -> None:
        connection = FakeConnection(optional=False)
        with mock.patch.object(check_db.socket, "create_connection"), mock.patch.object(
            check_db.pymysql, "connect", return_value=connection
        ):
            result = check_db.run_endpoint(self.endpoint(), 1)
        self.assertEqual(result.code(), check_db.NOT_RUN)
        schema = next(item for item in result.checks if item.name == "schema")
        soft = next(item for item in result.checks if item.name == "soft-delete")
        self.assertEqual(schema.code, check_db.PASS)
        self.assertEqual(soft.code, check_db.NOT_RUN)

    def test_missing_schema_fails(self) -> None:
        connection = FakeConnection(complete=False)
        with mock.patch.object(check_db.socket, "create_connection"), mock.patch.object(
            check_db.pymysql, "connect", return_value=connection
        ):
            result = check_db.run_endpoint(self.endpoint(), 1)
        self.assertEqual(result.code(), check_db.FAIL)
        schema = next(item for item in result.checks if item.name == "schema")
        self.assertIn("missing table cached_balance", schema.detail)

    def test_missing_secrets_is_blocked_without_values(self) -> None:
        with TemporaryDirectory() as directory:
            path = Path(directory) / "missing.env"
            output = io.StringIO()
            with contextlib.redirect_stdout(output):
                code = check_db.main(["--node", "linux", "--secrets", str(path)])
        self.assertEqual(code, check_db.BLOCKED)
        self.assertIn("BLOCKED", output.getvalue())
        self.assertNotIn("password", output.getvalue().lower())


if __name__ == "__main__":
    unittest.main()
