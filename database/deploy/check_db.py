#!/usr/bin/env python3
"""Read-only connectivity and schema probe for one deployment node.

The deploy verify path already knows which node it is checking and where the
secrets file is. This script resolves the same per-node ``MYSQL_*`` and
``CONNECT_*`` keys as ``bootstrap-deploy.sh`` (``<KEY>__<NODE>`` first, then
the bare key), opens a read-only connection to each endpoint, and reports:

  * TCP reachability;
  * login;
  * the server version (MariaDB 11.4.2 or newer);
  * the tables, columns, triggers and indexes ``sql/schema.sql`` requires, plus
    the soft-delete column and index when the optional ``accounts`` or
    ``settings`` tables exist. If either optional table is absent, the
    soft-delete check is NOT RUN rather than a pass.

It never writes to the database and never prints a password or user name.
Error text is scrubbed against the resolved secret values before it is shown.

Exit codes match the rest of the deployment bundle:
0 PASS, 1 FAIL, 2 HARNESS ERROR, 3 BLOCKED, 4 NOT RUN, 64 usage.
"""

from __future__ import annotations

import argparse
import re
import socket
import sys
from dataclasses import dataclass, field
from pathlib import Path

try:
    import pymysql
except ImportError:  # pragma: no cover - exercised by the missing-driver test
    pymysql = None

ROOT = Path(__file__).resolve().parents[2]
DEFAULT_SECRETS = ROOT / "database" / "deploy" / "secrets.env"
DATABASE = "fiatgodx_scan"
MIN_MARIADB = (11, 4, 2)

PASS = 0
FAIL = 1
HARNESS = 2
BLOCKED = 3
NOT_RUN = 4
USAGE = 64

LABELS = {
    PASS: "PASS",
    FAIL: "FAIL",
    HARNESS: "HARNESS ERROR",
    BLOCKED: "BLOCKED",
    NOT_RUN: "NOT RUN",
}
RANK = {PASS: 0, NOT_RUN: 1, BLOCKED: 2, HARNESS: 3, FAIL: 4}

ROLE_SPECS = (
    ("mysql", "MYSQL_", "deploy access"),
    ("source", "CONNECT_SOURCE_DB_", "Debezium source"),
    ("sink", "CONNECT_SINK_DB_", "JDBC sink"),
)

REQUIRED_TABLES = ("ledger_entries", "cached_balance")
REQUIRED_COLUMNS = {
    "ledger_entries": {"id", "origin_node", "amount", "timestamp"},
    "cached_balance": {"origin_node", "balance", "updated_at"},
}
REQUIRED_COLUMN_TYPES = {
    "ledger_entries": {
        "id": "bigint",
        "amount": "decimal(19,4)",
        "timestamp": "datetime",
    },
    "cached_balance": {
        "balance": "decimal(19,4)",
        "updated_at": "datetime",
    },
}
REQUIRED_TRIGGERS = {
    "ledger_entries": {"balance_after_insert", "ledger_entries_no_delete"},
}
REQUIRED_INDEXES = {
    "ledger_entries": {"PRIMARY", "idx_origin", "idx_ts"},
    "cached_balance": {"PRIMARY"},
}
# schema.sql deliberately does not define these; soft-delete.sql alters them only
# when the source schema already provides them. If present, their soft-delete
# column and index are required; if absent, they are not a schema failure.
OPTIONAL_SOFT_DELETE = {
    "accounts": "idx_accounts_deleted_at",
    "settings": "idx_settings_deleted_at",
}


class ConfigError(Exception):
    """A missing or unusable secret value; the message names keys, not values."""


@dataclass(frozen=True)
class Check:
    name: str
    code: int
    detail: str = ""


@dataclass
class Endpoint:
    node: str
    role: str
    host: str
    port: int
    user: str
    password: str = field(repr=False)


@dataclass
class RoleResult:
    node: str
    role: str
    endpoint: Endpoint | None
    checks: list[Check]

    def code(self) -> int:
        return max((check.code for check in self.checks), key=lambda code: RANK[code], default=PASS)


@dataclass
class Inventory:
    columns: dict[str, dict[str, str]] = field(default_factory=dict)
    triggers: dict[str, set[str]] = field(default_factory=dict)
    indexes: dict[str, set[str]] = field(default_factory=dict)


def clean_value(raw: str) -> str:
    """Match bootstrap-deploy.sh's value_of: trim and remove one quote pair."""
    value = raw.strip()
    if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
        value = value[1:-1].strip()
    return value


def parse_secrets(text: str) -> dict[str, str]:
    """Parse the same env-file subset as bootstrap-deploy.sh, last value wins."""
    values: dict[str, str] = {}
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = re.sub(r"\s+", "", key)
        if key:
            values[key] = clean_value(value)
    return values


def read_secrets(path: Path) -> dict[str, str]:
    try:
        return parse_secrets(path.read_text(encoding="utf-8"))
    except FileNotFoundError as exc:
        raise ConfigError(f"missing secrets file {path}") from exc
    except OSError as exc:
        reason = exc.strerror or type(exc).__name__
        raise ConfigError(f"cannot read secrets file {path}: {reason}") from exc


def suffix_for(node: str) -> str:
    return node.upper().replace("-", "_")


def ensure_node_suffix(values: dict[str, str], node: str) -> None:
    """Fail closed for a file qualified for other nodes, like the shell loader."""
    suffixes = {key.rsplit("__", 1)[1] for key in values if "__" in key}
    suffix = suffix_for(node)
    if suffixes and suffix not in suffixes:
        raise ConfigError(
            f"node {node!r} (suffix {suffix}) has no entries in secrets.env"
        )


def resolve_secret(values: dict[str, str], key: str, node: str) -> str | None:
    qualified = f"{key}__{suffix_for(node)}"
    value = values.get(qualified)
    if value is None:
        value = values.get(key)
    if value is None or value == "":
        return None
    return value


def endpoint_for(values: dict[str, str], node: str, role: str, prefix: str) -> Endpoint:
    missing: list[str] = []
    found: dict[str, str] = {}
    for name in ("HOST", "PORT", "USER", "PASSWORD"):
        key = f"{prefix}{name}"
        value = resolve_secret(values, key, node)
        if value is None:
            missing.append(key)
        else:
            found[name.lower()] = value

    if missing:
        raise ConfigError("missing " + ", ".join(missing))

    try:
        port = int(found["port"])
    except ValueError as exc:
        raise ConfigError(f"{prefix}PORT is not a number") from exc
    if not 1 <= port <= 65535:
        raise ConfigError(f"{prefix}PORT is outside 1..65535")

    return Endpoint(
        node=node,
        role=role,
        host=found["host"],
        port=port,
        user=found["user"],
        password=found["password"],
    )


def secret_values(endpoint: Endpoint) -> list[str]:
    """Values that must never appear in output; the user name is not printed."""
    return [endpoint.password, endpoint.user]


def safe_error(exc: BaseException, secrets: list[str]) -> str:
    """Keep a useful error without letting a resolved secret escape."""
    message = str(exc)
    for secret in secrets:
        if secret:
            message = message.replace(secret, "***")
    message = re.sub(r"(?i)(password|passwd|pwd)\s*[=:]\s*\S+", r"\1=***", message)
    return f"{type(exc).__name__}: {message}"


def parse_version(version: str, comment: str) -> tuple[int, int, int] | None:
    text = f"{version} {comment}".lower()
    if "mariadb" not in text:
        return None
    # MariaDB sometimes prefixes its real version with 5.5.5- for old clients.
    match = re.search(r"(?:5\.5\.5-)?(\d+)\.(\d+)\.(\d+)", version)
    if not match:
        return None
    return (int(match.group(1)), int(match.group(2)), int(match.group(3)))


def read_inventory(cursor) -> Inventory:
    inventory = Inventory()

    cursor.execute(
        "SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE "
        "FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()"
    )
    for table, column, column_type in cursor.fetchall():
        inventory.columns.setdefault(table, {})[column] = str(column_type)

    cursor.execute(
        "SELECT TRIGGER_NAME, EVENT_OBJECT_TABLE "
        "FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE()"
    )
    for trigger, table in cursor.fetchall():
        inventory.triggers.setdefault(table, set()).add(trigger)

    cursor.execute(
        "SELECT TABLE_NAME, INDEX_NAME "
        "FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE()"
    )
    for table, index in cursor.fetchall():
        inventory.indexes.setdefault(table, set()).add(index)

    return inventory


def soft_delete_gaps(inventory: Inventory) -> list[str]:
    """Optional tables whose soft-delete state cannot be checked because absent."""
    return [table for table in OPTIONAL_SOFT_DELETE if table not in inventory.columns]


def validate_schema(inventory: Inventory) -> list[str]:
    problems: list[str] = []

    for table in REQUIRED_TABLES:
        if table not in inventory.columns:
            problems.append(f"missing table {table}")

    for table, columns in REQUIRED_COLUMNS.items():
        present = inventory.columns.get(table)
        if present is None:
            continue
        for column in sorted(columns):
            if column not in present:
                problems.append(f"{table}.{column} is missing")

    for table, columns in REQUIRED_COLUMN_TYPES.items():
        present = inventory.columns.get(table)
        if present is None:
            continue
        for column, expected in columns.items():
            actual = present.get(column)
            if actual is not None and not actual.lower().startswith(expected):
                problems.append(f"{table}.{column} is {actual}, not {expected}")

    for table, index_name in OPTIONAL_SOFT_DELETE.items():
        present = inventory.columns.get(table)
        if present is None:
            continue
        deleted_at = present.get("deleted_at")
        if deleted_at is None:
            problems.append(f"{table}.deleted_at is missing")
        elif not deleted_at.lower().startswith("datetime"):
            problems.append(f"{table}.deleted_at is {deleted_at.lower()}, not DATETIME")
        if index_name not in inventory.indexes.get(table, set()):
            problems.append(f"{table} index {index_name} is missing")

    for table, trigger_names in REQUIRED_TRIGGERS.items():
        if table not in inventory.columns:
            continue
        present = inventory.triggers.get(table, set())
        for name in sorted(trigger_names):
            if name not in present:
                problems.append(f"{table} trigger {name} is missing")

    for table, index_names in REQUIRED_INDEXES.items():
        if table not in inventory.columns:
            continue
        present = inventory.indexes.get(table, set())
        for name in sorted(index_names):
            if name not in present:
                problems.append(f"{table} index {name} is missing")

    for table in ("ledger_entries", "cached_balance"):
        if table not in inventory.columns:
            continue
        column_type = inventory.columns.get(table, {}).get("origin_node", "")
        lowered = column_type.lower()
        for value in ("windows", "linux", "x10"):
            if f"'{value}'" not in lowered:
                problems.append(f"{table}.origin_node does not allow {value!r}")

    return problems


def run_endpoint(endpoint: Endpoint, timeout: float) -> RoleResult:
    checks: list[Check] = []

    try:
        with socket.create_connection((endpoint.host, endpoint.port), timeout):
            pass
    except OSError as exc:
        checks.append(
            Check("reachability", BLOCKED, safe_error(exc, secret_values(endpoint)))
        )
        return RoleResult(endpoint.node, endpoint.role, endpoint, checks)

    checks.append(Check("reachability", PASS, f"TCP {endpoint.host}:{endpoint.port}"))

    if pymysql is None:
        checks.append(
            Check(
                "login",
                HARNESS,
                "PyMySQL is not installed; install requirements.txt before probing",
            )
        )
        return RoleResult(endpoint.node, endpoint.role, endpoint, checks)

    try:
        connection = pymysql.connect(
            host=endpoint.host,
            port=endpoint.port,
            user=endpoint.user,
            password=endpoint.password,
            database=DATABASE,
            connect_timeout=timeout,
            read_timeout=timeout,
            write_timeout=timeout,
            charset="utf8mb4",
            autocommit=True,
        )
    except Exception as exc:
        args = getattr(exc, "args", ()) or ()
        code = FAIL if args and args[0] == 1049 else BLOCKED
        checks.append(Check("login", code, safe_error(exc, secret_values(endpoint))))
        return RoleResult(endpoint.node, endpoint.role, endpoint, checks)

    checks.append(Check("login", PASS, "authenticated"))

    try:
        with connection.cursor() as cursor:
            try:
                cursor.execute("SELECT VERSION(), @@version_comment")
                version, comment = cursor.fetchone()
                parsed = parse_version(str(version), str(comment))
                if parsed is None:
                    checks.append(
                        Check("version", FAIL, f"server is not MariaDB: {version}")
                    )
                elif parsed < MIN_MARIADB:
                    checks.append(
                        Check(
                            "version",
                            FAIL,
                            f"MariaDB {'.'.join(map(str, MIN_MARIADB))}+ required; found {version}",
                        )
                    )
                else:
                    checks.append(Check("version", PASS, f"MariaDB {version}"))
            except Exception as exc:
                checks.append(
                    Check("version", HARNESS, safe_error(exc, secret_values(endpoint)))
                )

            try:
                inventory = read_inventory(cursor)
            except Exception as exc:
                checks.append(
                    Check("schema", HARNESS, safe_error(exc, secret_values(endpoint)))
                )
            else:
                problems = validate_schema(inventory)
                if problems:
                    checks.append(Check("schema", FAIL, "; ".join(problems)))
                else:
                    checks.append(
                        Check(
                            "schema",
                            PASS,
                            "ledger_entries, cached_balance; required triggers "
                            "and indexes present",
                        )
                    )
                    gaps = soft_delete_gaps(inventory)
                    if gaps:
                        checks.append(
                            Check(
                                "soft-delete",
                                NOT_RUN,
                                ", ".join(gaps)
                                + " not present; the sink needs them and their "
                                "soft-delete state cannot be verified",
                            )
                        )
    except Exception as exc:
        checks.append(Check("schema", HARNESS, safe_error(exc, secret_values(endpoint))))
    finally:
        connection.close()

    return RoleResult(endpoint.node, endpoint.role, endpoint, checks)


def render(result: RoleResult) -> None:
    if result.endpoint is None:
        print(f"database[{result.node}] {result.role}:")
    else:
        endpoint = result.endpoint
        print(
            f"database[{result.node}] {result.role} "
            f"{endpoint.host}:{endpoint.port}"
        )
    for check in result.checks:
        prefix = f"  {LABELS[check.code]:<13} {check.name}:"
        print(prefix + (f" {check.detail}" if check.detail else ""))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Read-only MariaDB connectivity and schema probe for one node."
    )
    parser.add_argument(
        "--node",
        action="append",
        default=[],
        metavar="NODE",
        help="node name; repeat to check more than one (e.g. --node linux --node windows)",
    )
    parser.add_argument(
        "--all",
        action="store_true",
        help="check the Linux and Windows nodes; requires per-node suffixed keys",
    )
    parser.add_argument(
        "--secrets",
        type=Path,
        default=DEFAULT_SECRETS,
        help=f"secrets file (default: {DEFAULT_SECRETS})",
    )
    parser.add_argument(
        "--timeout",
        type=float,
        default=5.0,
        help="TCP and MySQL timeout in seconds (default: 5)",
    )
    args = parser.parse_args(argv)

    if args.all and args.node:
        parser.print_usage(sys.stderr)
        print("check_db.py: use --all or --node, not both", file=sys.stderr)
        return USAGE
    nodes = ["linux", "windows"] if args.all else args.node
    if not nodes:
        parser.print_usage(sys.stderr)
        print("check_db.py: --node or --all is required", file=sys.stderr)
        return USAGE
    if args.timeout <= 0:
        print("check_db.py: --timeout must be greater than 0", file=sys.stderr)
        return USAGE

    for node in nodes:
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]*", node):
            print(f"check_db.py: invalid node name {node!r}", file=sys.stderr)
            return USAGE

    try:
        values = read_secrets(args.secrets)
    except ConfigError as exc:
        print(f"database: {LABELS[BLOCKED]}: {exc}")
        return BLOCKED

    if len(nodes) > 1 and not any("__" in key for key in values):
        print(
            "database: BLOCKED: checking both nodes requires per-node suffixed "
            "MYSQL_* and CONNECT_* keys"
        )
        return BLOCKED

    results: list[RoleResult] = []
    for node in nodes:
        try:
            ensure_node_suffix(values, node)
        except ConfigError as exc:
            result = RoleResult(
                node,
                "config",
                None,
                [Check("config", BLOCKED, str(exc))],
            )
            render(result)
            results.append(result)
            continue

        for role, prefix, _description in ROLE_SPECS:
            try:
                endpoint = endpoint_for(values, node, role, prefix)
            except ConfigError as exc:
                result = RoleResult(
                    node,
                    role,
                    None,
                    [Check("config", BLOCKED, str(exc))],
                )
            else:
                result = run_endpoint(endpoint, args.timeout)
            render(result)
            results.append(result)

    worst = max(
        (result.code() for result in results),
        key=lambda code: RANK[code],
        default=PASS,
    )
    print(f"\ndatabase check: {LABELS[worst]} ({worst})")
    return worst


if __name__ == "__main__":
    raise SystemExit(main())
