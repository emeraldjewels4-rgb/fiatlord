#!/usr/bin/env python3
"""Migrate ledger_entries and cached_balance from a MariaDB SQL dump to PostgreSQL.

Read a mysqldump/phpMyAdmin .sql file and load the two ledger tables into an
empty PostgreSQL ledger.  The script:

  * validates the dump before any database write;
  * preserves the original ledger_entries.id values;
  * resets the ledger_entries identity sequence after import;
  * checks row counts, every imported row, and per-origin balances;
  * rolls back everything when a check fails.

The default mode is a dry run: the dump is parsed and checked, but PostgreSQL
is not changed.  Pass --apply to write.

Usage:
    python migrate_ledger.py --dump old_x10.sql
    python migrate_ledger.py --dump old_x10.sql --apply
    set -a; . ../secrets.env; set +a
    python migrate_ledger.py --dump old_x10.sql --apply

PostgreSQL connection settings come from --dsn, or from --host/--port/--dbname/
--user/--password and the usual PGHOST/PGPORT/PGDATABASE/PGUSER/PGPASSWORD
environment variables.  The database name defaults to fiatgodx_scan.
"""
from __future__ import annotations

import argparse
import os
import re
import sys
from collections import Counter, defaultdict
from dataclasses import dataclass, field
from datetime import datetime
from decimal import Decimal, InvalidOperation, localcontext
from pathlib import Path
from typing import Any

import psycopg

ALLOWED_ORIGINS = ("windows", "linux", "x10")
TABLE_COLUMNS = {
    "ledger_entries": ("id", "origin_node", "amount", "timestamp"),
    "cached_balance": ("origin_node", "balance", "updated_at"),
}
CENT = Decimal("0.0001")
MAX_ABS_AMOUNT = Decimal("1000000000000000")  # numeric(19,4) upper bound + 1
MAX_BIGINT = 9223372036854775807

NUMBER_RE = re.compile(r"[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?")
NULL_RE = re.compile(r"NULL\b", re.IGNORECASE)
CREATE_RE = re.compile(
    r"^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?"
    r"(?:(?:`[^`]+`|\w+)\s*\.\s*)?"
    r"`?(ledger_entries|cached_balance)`?",
    re.IGNORECASE,
)
INSERT_RE = re.compile(
    r"^(?:INSERT|REPLACE)\s+"
    r"(?:(?:LOW_PRIORITY|DELAYED|HIGH_PRIORITY|IGNORE)\s+)*"
    r"INTO\s+"
    r"(?:(?:`[^`]+`|\w+)\s*\.\s*)?"
    r"`?(ledger_entries|cached_balance)`?"
    r"(?:\s*\(([^)]*)\))?\s*VALUES\b",
    re.IGNORECASE | re.DOTALL,
)
ESCAPES = {
    "0": "\0",
    "b": "\b",
    "n": "\n",
    "r": "\r",
    "t": "\t",
    "Z": "\x1a",
    "\\": "\\",
    "'": "'",
    '"': '"',
}


class MigrationError(Exception):
    """A dump, validation, or database check failed."""


@dataclass
class SourceDump:
    ledger: list[tuple[int, str, Decimal, datetime]] = field(default_factory=list)
    cached: dict[str, tuple[Decimal, datetime]] = field(default_factory=dict)
    seen_tables: set[str] = field(default_factory=set)
    _ledger_ids: set[int] = field(default_factory=set, repr=False)


def iter_statements(text: str):
    """Yield SQL statements, ignoring comments and respecting quoted values."""
    i = 0
    n = len(text)
    buf: list[str] = []
    while i < n:
        ch = text[i]
        if ch in ("'", '"'):
            quote = ch
            j = i + 1
            while j < n:
                c = text[j]
                if c == "\\":
                    j += 2
                    continue
                if c == quote:
                    if j + 1 < n and text[j + 1] == quote:
                        j += 2
                        continue
                    j += 1
                    break
                j += 1
            else:
                raise MigrationError("unterminated quoted string in dump")
            buf.append(text[i:j])
            i = j
            continue
        if ch == "`":
            j = text.find("`", i + 1)
            if j < 0:
                raise MigrationError("unterminated backtick identifier in dump")
            buf.append(text[i:j + 1])
            i = j + 1
            continue
        if ch == "-" and text.startswith("--", i) and (
            i + 2 >= n or text[i + 2] in " \t\r\n"
        ):
            j = text.find("\n", i)
            i = n if j < 0 else j + 1
            buf.append(" ")
            continue
        if ch == "#":
            j = text.find("\n", i)
            i = n if j < 0 else j + 1
            buf.append(" ")
            continue
        if ch == "/" and text.startswith("/*", i):
            j = text.find("*/", i + 2)
            if j < 0:
                raise MigrationError("unterminated comment in dump")
            i = j + 2
            buf.append(" ")
            continue
        if ch == ";":
            statement = "".join(buf).strip()
            if statement:
                yield statement
            buf = []
            i += 1
            continue
        buf.append(ch)
        i += 1
    statement = "".join(buf).strip()
    if statement:
        yield statement


def _decode_string(text: str, i: int, where: str) -> tuple[str, int]:
    quote = text[i]
    i += 1
    n = len(text)
    out: list[str] = []
    while i < n:
        ch = text[i]
        if ch == "\\":
            if i + 1 >= n:
                raise MigrationError(f"{where}: unterminated string escape")
            nxt = text[i + 1]
            out.append(ESCAPES.get(nxt, nxt))
            i += 2
            continue
        if ch == quote:
            if i + 1 < n and text[i + 1] == quote:
                out.append(quote)
                i += 2
                continue
            return "".join(out), i + 1
        out.append(ch)
        i += 1
    raise MigrationError(f"{where}: unterminated string")


def _parse_value(text: str, i: int, where: str) -> tuple[Any, int]:
    n = len(text)
    if i >= n:
        raise MigrationError(f"{where}: missing value")
    ch = text[i]
    if ch in ("'", '"'):
        return _decode_string(text, i, where)
    if ch in "+-.0123456789":
        match = NUMBER_RE.match(text, i)
        if not match:
            raise MigrationError(f"{where}: invalid number at character {i + 1}")
        token = match.group(0)
        try:
            return Decimal(token), match.end()
        except InvalidOperation as exc:
            raise MigrationError(f"{where}: invalid number {token!r}") from exc
    match = NULL_RE.match(text, i)
    if match:
        return None, match.end()
    raise MigrationError(
        f"{where}: unsupported value token near {text[i:i + 20]!r}"
    )


def parse_tuples(text: str, where: str) -> list[list[Any]]:
    """Parse the (value, ...), (value, ...) list after VALUES."""
    i = 0
    n = len(text)
    rows: list[list[Any]] = []
    while True:
        while i < n and text[i].isspace():
            i += 1
        if i >= n:
            break
        if text[i] != "(":
            raise MigrationError(f"{where}: expected '(' at character {i + 1}")
        i += 1
        values: list[Any] = []
        while True:
            while i < n and text[i].isspace():
                i += 1
            if i >= n:
                raise MigrationError(f"{where}: missing value in row")
            value, i = _parse_value(text, i, where)
            values.append(value)
            while i < n and text[i].isspace():
                i += 1
            if i >= n:
                raise MigrationError(f"{where}: row is not closed with ')'")
            if text[i] == ",":
                i += 1
                continue
            if text[i] == ")":
                i += 1
                break
            raise MigrationError(
                f"{where}: expected ',' or ')' at character {i + 1}"
            )
        rows.append(values)
        while i < n and text[i].isspace():
            i += 1
        if i >= n:
            break
        if text[i] == ",":
            i += 1
            continue
        raise MigrationError(
            f"{where}: unexpected text after row near {text[i:i + 20]!r}"
        )
    return rows


def to_amount(value: Any, where: str) -> Decimal:
    if value is None:
        raise MigrationError(f"{where}: amount is NULL")
    if isinstance(value, bool) or not isinstance(value, (str, Decimal, int)):
        raise MigrationError(f"{where}: amount is not a number")
    text = str(value).strip()
    try:
        amount = Decimal(text)
    except InvalidOperation as exc:
        raise MigrationError(f"{where}: invalid amount {text!r}") from exc
    if not amount.is_finite():
        raise MigrationError(f"{where}: amount must be finite")
    with localcontext() as ctx:
        ctx.prec = 50
        try:
            rounded = amount.quantize(CENT)
        except InvalidOperation as exc:
            raise MigrationError(f"{where}: amount {text!r} is out of range") from exc
    if rounded != amount:
        raise MigrationError(f"{where}: amount {text!r} has more than 4 decimal places")
    if abs(rounded) >= MAX_ABS_AMOUNT:
        raise MigrationError(f"{where}: amount {text!r} does not fit numeric(19,4)")
    return rounded


def to_id(value: Any, where: str) -> int:
    if value is None or isinstance(value, bool):
        raise MigrationError(f"{where}: id must be an integer")
    if isinstance(value, Decimal):
        if value != value.to_integral_value():
            raise MigrationError(f"{where}: id {value} is not an integer")
        number = int(value)
    elif isinstance(value, str):
        try:
            number = int(value.strip(), 10)
        except ValueError as exc:
            raise MigrationError(f"{where}: id {value!r} is not an integer") from exc
    elif isinstance(value, int):
        number = value
    else:
        raise MigrationError(f"{where}: id is not an integer")
    if not 1 <= number <= MAX_BIGINT:
        raise MigrationError(f"{where}: id {number} is outside bigint range")
    return number


def to_origin(value: Any, where: str) -> str:
    if not isinstance(value, str):
        raise MigrationError(f"{where}: origin_node must be a string")
    if value not in ALLOWED_ORIGINS:
        raise MigrationError(
            f"{where}: origin_node {value!r} must be one of {', '.join(ALLOWED_ORIGINS)}"
        )
    return value


def to_timestamp(value: Any, where: str) -> datetime:
    if not isinstance(value, str):
        raise MigrationError(f"{where}: timestamp must be a string")
    text = value.strip()
    try:
        return datetime.strptime(text, "%Y-%m-%d %H:%M:%S")
    except ValueError as exc:
        raise MigrationError(
            f"{where}: timestamp {value!r} must be YYYY-MM-DD HH:MM:SS"
        ) from exc


def parse_columns(raw: str | None, table: str, where: str) -> tuple[str, ...]:
    if raw is None:
        return TABLE_COLUMNS[table]
    columns = []
    for part in raw.split(","):
        name = part.strip()
        if name.startswith("`") and name.endswith("`"):
            name = name[1:-1]
        name = name.lower()
        if name not in TABLE_COLUMNS[table]:
            raise MigrationError(f"{where}: unknown column {name!r} for {table}")
        if name in columns:
            raise MigrationError(f"{where}: duplicate column {name!r}")
        columns.append(name)
    if not columns:
        raise MigrationError(f"{where}: empty column list")
    return tuple(columns)


def parse_dump(path: Path, encoding: str = "utf-8") -> SourceDump:
    try:
        text = path.read_text(encoding=encoding)
    except OSError as exc:
        raise MigrationError(f"cannot read dump {path}: {exc}") from exc
    except UnicodeDecodeError as exc:
        raise MigrationError(
            f"cannot decode dump {path} as {encoding}: {exc}"
        ) from exc
    if text.startswith("\ufeff"):
        text = text[1:]

    source = SourceDump()
    for statement_no, statement in enumerate(iter_statements(text), start=1):
        create = CREATE_RE.match(statement)
        if create:
            source.seen_tables.add(create.group(1).lower())
            continue
        insert = INSERT_RE.match(statement)
        if not insert:
            continue
        table = insert.group(1).lower()
        source.seen_tables.add(table)
        where_stmt = f"statement {statement_no} ({table})"
        columns = parse_columns(insert.group(2), table, where_stmt)
        rows = parse_tuples(statement[insert.end():], where_stmt)
        for row_no, values in enumerate(rows, start=1):
            where = f"{table} row {row_no} in {where_stmt}"
            if len(values) != len(columns):
                raise MigrationError(
                    f"{where}: {len(values)} values for {len(columns)} columns"
                )
            record = dict(zip(columns, values))
            try:
                if table == "ledger_entries":
                    entry_id = to_id(record["id"], where)
                    if entry_id in source._ledger_ids:
                        raise MigrationError(f"{where}: duplicate ledger id {entry_id}")
                    source._ledger_ids.add(entry_id)
                    source.ledger.append(
                        (
                            entry_id,
                            to_origin(record["origin_node"], where),
                            to_amount(record["amount"], where),
                            to_timestamp(record["timestamp"], where),
                        )
                    )
                else:
                    origin = to_origin(record["origin_node"], where)
                    if origin in source.cached:
                        raise MigrationError(
                            f"{where}: duplicate cached_balance origin {origin!r}"
                        )
                    source.cached[origin] = (
                        to_amount(record["balance"], where),
                        to_timestamp(record["updated_at"], where),
                    )
            except KeyError as exc:
                raise MigrationError(f"{where}: missing column {exc}") from exc
    return source


def validate_source(source: SourceDump) -> dict[str, Any]:
    missing = [table for table in TABLE_COLUMNS if table not in source.seen_tables]
    if missing:
        raise MigrationError(
            "dump does not contain table(s): " + ", ".join(missing)
            + ". Export the database that has ledger_entries and cached_balance."
        )
    sums: dict[str, Decimal] = defaultdict(lambda: Decimal("0.0000"))
    counts: Counter[str] = Counter()
    for _, origin, amount, _ in source.ledger:
        sums[origin] += amount
        counts[origin] += 1
    for origin in sorted(set(sums) | set(source.cached)):
        total = sums.get(origin, Decimal("0.0000"))
        if origin not in source.cached:
            raise MigrationError(
                f"source balance check failed: ledger_entries has {counts[origin]} "
                f"rows for {origin!r} (sum {total:.4f}) but cached_balance has no row"
            )
        stored = source.cached[origin][0]
        if stored != total:
            raise MigrationError(
                f"source balance check failed for {origin!r}: ledger_entries sum "
                f"is {total:.4f} but cached_balance is {stored:.4f}"
            )
    per_origin = {
        origin: (counts.get(origin, 0), source.cached[origin][0])
        for origin in sorted(source.cached)
    }
    return {
        "ledger_count": len(source.ledger),
        "cached_count": len(source.cached),
        "per_origin": per_origin,
    }


def print_source_summary(source: SourceDump, summary: dict[str, Any]) -> None:
    print(
        f"ledger_entries: {summary['ledger_count']} rows; "
        f"cached_balance: {summary['cached_count']} rows"
    )
    for origin, (count, balance) in summary["per_origin"].items():
        print(f"  {origin}: rows={count} balance={balance:.4f}")


def apply_migration(conn: psycopg.Connection, source: SourceDump) -> dict[str, Any]:
    with conn.cursor() as cur:
        for table in TABLE_COLUMNS:
            found = cur.execute("SELECT to_regclass(%s)", (table,)).fetchone()[0]
            if found is None:
                raise MigrationError(
                    f"target PostgreSQL is missing table {table}; "
                    "run init-postgres.sh with schema.sql first"
                )
        trigger = cur.execute(
            "SELECT 1 FROM pg_trigger "
            "WHERE tgname = 'balance_after_insert' "
            "AND tgrelid = to_regclass('ledger_entries') "
            "AND NOT tgisinternal"
        ).fetchone()
        if trigger is None:
            raise MigrationError(
                "target ledger_entries has no balance_after_insert trigger; "
                "apply schema.sql first"
            )

        cur.execute("LOCK TABLE ledger_entries, cached_balance IN EXCLUSIVE MODE")
        existing_ledger = cur.execute("SELECT count(*) FROM ledger_entries").fetchone()[0]
        existing_cached = cur.execute("SELECT count(*) FROM cached_balance").fetchone()[0]
        if existing_ledger or existing_cached:
            raise MigrationError(
                "target ledger is not empty "
                f"(ledger_entries={existing_ledger}, cached_balance={existing_cached}); "
                "migration needs an empty ledger. Back up and clear the test rows first."
            )

        if source.ledger:
            cur.executemany(
                "INSERT INTO ledger_entries (id, origin_node, amount, timestamp) "
                "VALUES (%s, %s, %s, %s)",
                source.ledger,
            )

        # The insert trigger has now built cached_balance from the imported rows.
        computed = {
            origin: total
            for origin, total in cur.execute(
                "SELECT origin_node, SUM(amount) FROM ledger_entries GROUP BY origin_node"
            )
        }
        stored = {
            origin: balance
            for origin, balance in cur.execute(
                "SELECT origin_node, balance FROM cached_balance"
            )
        }
        for origin in sorted(set(computed) | set(source.cached) | set(stored)):
            expected = source.cached.get(origin, (Decimal("0.0000"),))[0]
            actual = computed.get(origin, Decimal("0.0000"))
            if expected != actual:
                raise MigrationError(
                    f"balance check failed for {origin!r}: dump cached_balance is "
                    f"{expected:.4f} but imported ledger_entries sum is {actual:.4f}"
                )
            if stored.get(origin, Decimal("0.0000")) != expected:
                raise MigrationError(
                    f"trigger balance check failed for {origin!r}: "
                    f"expected {expected:.4f}, trigger produced "
                    f"{stored.get(origin, Decimal('0.0000')):.4f}"
                )

        # Preserve updated_at values, and zero-balance cached rows with no ledger entries.
        for origin, (balance, updated_at) in source.cached.items():
            if origin in stored:
                cur.execute(
                    "UPDATE cached_balance SET updated_at = %s WHERE origin_node = %s",
                    (updated_at, origin),
                )
            else:
                if balance != 0:
                    raise MigrationError(
                        f"cached_balance row for {origin!r} has no ledger entries "
                        f"but balance is {balance:.4f}"
                    )
                cur.execute(
                    "INSERT INTO cached_balance (origin_node, balance, updated_at) "
                    "VALUES (%s, %s, %s)",
                    (origin, balance, updated_at),
                )

        max_id = cur.execute("SELECT MAX(id) FROM ledger_entries").fetchone()[0]
        if max_id is None:
            cur.execute(
                "SELECT setval(pg_get_serial_sequence('ledger_entries', 'id'), 1, false)"
            )
        else:
            cur.execute(
                "SELECT setval(pg_get_serial_sequence('ledger_entries', 'id'), %s, true)",
                (max_id,),
            )

        # Final checks inside the same transaction. Any failure rolls back.
        db_count = cur.execute("SELECT count(*) FROM ledger_entries").fetchone()[0]
        if db_count != len(source.ledger):
            raise MigrationError(
                f"row-count check failed: dump has {len(source.ledger)} ledger rows, "
                f"PostgreSQL has {db_count}"
            )
        db_ledger = cur.execute(
            "SELECT id, origin_node, amount, timestamp "
            "FROM ledger_entries ORDER BY id"
        ).fetchall()
        if len(db_ledger) != len(source.ledger):
            raise MigrationError("row-count check failed for ledger_entries")
        source_rows = sorted(source.ledger, key=lambda row: row[0])
        for index, (src, dst) in enumerate(zip(source_rows, db_ledger), start=1):
            if src != dst:
                raise MigrationError(
                    f"row check failed at ledger row {index}: "
                    f"dump={src!r} PostgreSQL={dst!r}"
                )

        source_counts = Counter(row[1] for row in source.ledger)
        db_counts = Counter(row[1] for row in db_ledger)
        if source_counts != db_counts:
            raise MigrationError(
                f"per-origin row-count check failed: dump={dict(source_counts)} "
                f"PostgreSQL={dict(db_counts)}"
            )

        db_cached_rows = cur.execute(
            "SELECT origin_node, balance, updated_at FROM cached_balance"
        ).fetchall()
        db_cached = {origin: (balance, updated_at) for origin, balance, updated_at in db_cached_rows}
        if len(db_cached_rows) != len(source.cached) or set(db_cached) != set(source.cached):
            raise MigrationError(
                f"cached_balance row-count check failed: dump has {len(source.cached)} "
                f"rows, PostgreSQL has {len(db_cached_rows)}"
            )
        for origin, expected in source.cached.items():
            if db_cached[origin] != expected:
                raise MigrationError(
                    f"cached_balance check failed for {origin!r}: "
                    f"dump={expected!r} PostgreSQL={db_cached[origin]!r}"
                )

        seq_last = cur.execute(
            "SELECT last_value FROM pg_sequences "
            "WHERE schemaname || '.' || sequencename = "
            "pg_get_serial_sequence('ledger_entries', 'id')"
        ).fetchone()
        if max_id is None:
            if seq_last is None or seq_last[0] != 1:
                raise MigrationError(
                    "identity sequence check failed for an empty ledger: "
                    f"last_value is {seq_last[0] if seq_last else None}, expected 1"
                )
            next_id = 1
        else:
            if seq_last is None or seq_last[0] != max_id:
                raise MigrationError(
                    f"identity sequence check failed: expected last_value {max_id}, "
                    f"got {seq_last[0] if seq_last else None}"
                )
            next_id = max_id + 1

    return {
        "ledger_count": db_count,
        "cached_count": len(db_cached_rows),
        "per_origin": {
            origin: (source_counts.get(origin, 0), db_cached[origin][0])
            for origin in sorted(db_cached)
        },
        "next_id": next_id,
    }


def connect_db(args: argparse.Namespace) -> psycopg.Connection:
    if args.dsn:
        return psycopg.connect(args.dsn)
    params: dict[str, Any] = {
        "dbname": args.dbname or os.environ.get("PGDATABASE") or "fiatgodx_scan"
    }
    if args.host:
        params["host"] = args.host
    if args.port:
        params["port"] = args.port
    user = args.user or os.environ.get("PGUSER")
    if user:
        params["user"] = user
    password = args.password if args.password is not None else os.environ.get("PGPASSWORD")
    if password is not None:
        params["password"] = password
    return psycopg.connect(**params)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Migrate MariaDB ledger_entries and cached_balance into PostgreSQL."
    )
    parser.add_argument("--dump", required=True, type=Path, help="MariaDB/phpMyAdmin .sql dump")
    parser.add_argument(
        "--apply",
        action="store_true",
        help="write to PostgreSQL; without this flag the script only validates the dump",
    )
    parser.add_argument("--dsn", help="PostgreSQL connection URL or key=value string")
    parser.add_argument("--host", help="PostgreSQL host (default: PGHOST or local socket)")
    parser.add_argument("--port", type=int, help="PostgreSQL port (default: PGPORT or 5432)")
    parser.add_argument("--dbname", help="PostgreSQL database (default: fiatgodx_scan)")
    parser.add_argument("--user", help="PostgreSQL user (default: PGUSER)")
    parser.add_argument("--password", help="PostgreSQL password (default: PGPASSWORD)")
    parser.add_argument("--encoding", default="utf-8", help="dump file encoding (default: utf-8)")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        source = parse_dump(args.dump, args.encoding)
        summary = validate_source(source)
        if not args.apply:
            print(f"dump: {args.dump}")
            print_source_summary(source, summary)
            print("PASS: dry run; database not changed. Add --apply to import.")
            return 0

        conn = connect_db(args)
        try:
            result = apply_migration(conn, source)
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()

        print(f"dump: {args.dump}")
        print("migration PASS")
        print(
            f"  ledger_entries: source={summary['ledger_count']} "
            f"postgres={result['ledger_count']} (rows and IDs match)"
        )
        print(
            f"  cached_balance: source={summary['cached_count']} "
            f"postgres={result['cached_count']} (rows match)"
        )
        for origin, (count, balance) in result["per_origin"].items():
            print(f"  {origin}: rows={count} balance={balance:.4f} (match)")
        print(f"  identity sequence next id: {result['next_id']}")
        return 0
    except MigrationError as exc:
        print(f"migrate_ledger: FAIL: {exc}", file=sys.stderr)
        return 1
    except psycopg.Error as exc:
        print(f"migrate_ledger: database error: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
