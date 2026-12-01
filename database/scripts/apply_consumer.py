#!/usr/bin/env python3
"""Apply Kafka sink messages to MariaDB.

This is the sink-side helper for environments that use a consumer instead of
the JDBC sink connectors. It is deliberately small:

* only whitelisted tables are applied;
* ledger_entries is insert-only;
* mutable tables use INSERT ... ON DUPLICATE KEY UPDATE;
* immutable columns are not updated;
* failed records are retried with backoff;
* identifiers are validated before they are interpolated into SQL.

Input is a JSON array of objects like:
    [{"table": "accounts", "fields": {"id": 1, "name": "..."}}]
or the same object per line on stdin.

Connection settings come from MYSQL_HOST, MYSQL_PORT, MYSQL_USER,
MYSQL_PASSWORD and MYSQL_DATABASE. No credentials are read from this file.
"""

import argparse
import json
import logging
import os
import re
import sys
import time

LOG = logging.getLogger("apply_consumer")

WHITELISTED_TABLES = {"accounts", "settings", "ledger_entries"}
MUTABLE_TABLES = {"accounts", "settings"}
IMMUTABLE_COLUMNS = {"origin_node", "created_at"}
IDENTIFIER = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")


def connect():
    try:
        import mysql.connector  # type: ignore
    except ImportError as error:
        raise RuntimeError(
            "mysql-connector-python is required (pip install mysql-connector-python)"
        ) from error

    return mysql.connector.connect(
        host=os.environ.get("MYSQL_HOST", "127.0.0.1"),
        port=int(os.environ.get("MYSQL_PORT", "3306")),
        user=os.environ.get("MYSQL_USER", ""),
        password=os.environ.get("MYSQL_PASSWORD", ""),
        database=os.environ.get("MYSQL_DATABASE", "fiatgodx_scan"),
        connection_timeout=10,
    )


def valid_columns(fields):
    if not isinstance(fields, dict) or not fields:
        raise ValueError("fields must be a non-empty object")
    columns = list(fields)
    for column in columns:
        if not IDENTIFIER.match(column):
            raise ValueError(f"invalid column name: {column!r}")
    return columns


def apply_record(conn, table, fields):
    if table not in WHITELISTED_TABLES:
        raise ValueError(f"table is not whitelisted: {table!r}")

    columns = valid_columns(fields)
    values = [fields[column] for column in columns]
    placeholders = ", ".join(["%s"] * len(columns))
    columns_sql = ", ".join(columns)

    if table == "ledger_entries":
        sql = f"INSERT IGNORE INTO {table} ({columns_sql}) VALUES ({placeholders})"
        params = values
    elif table in MUTABLE_TABLES:
        update_columns = [column for column in columns if column not in IMMUTABLE_COLUMNS]
        if not update_columns:
            raise ValueError(f"no mutable columns supplied for {table}")
        updates = ", ".join(f"{column} = VALUES({column})" for column in update_columns)
        sql = (
            f"INSERT INTO {table} ({columns_sql}) VALUES ({placeholders}) "
            f"ON DUPLICATE KEY UPDATE {updates}"
        )
        params = values
    else:
        raise ValueError(f"no apply policy for table: {table!r}")

    cursor = conn.cursor()
    try:
        cursor.execute(sql, params)
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        cursor.close()


def parse_messages(raw):
    raw = raw.strip()
    if not raw:
        return []

    try:
        payload = json.loads(raw)
    except json.JSONDecodeError:
        payload = [json.loads(line) for line in raw.splitlines() if line.strip()]

    if isinstance(payload, dict):
        payload = [payload]
    if not isinstance(payload, list):
        raise ValueError("input must be a JSON object, array, or one object per line")
    return payload


def process(conn, messages, retries=3):
    applied = 0
    failed = []

    for message in messages:
        table = message.get("table")
        fields = message.get("fields", {})
        for attempt in range(1, retries + 1):
            try:
                apply_record(conn, table, fields)
                applied += 1
                break
            except Exception as error:
                if attempt == retries:
                    failed.append({"table": table, "error": str(error)})
                    LOG.error("giving up on table %s after %s attempts: %s", table, retries, error)
                else:
                    LOG.warning("retrying table %s (%s/%s): %s", table, attempt, retries, error)
                    time.sleep(min(2 ** (attempt - 1), 8))

    return applied, failed


def main(argv=None):
    parser = argparse.ArgumentParser(description="Apply Kafka sink records to MariaDB")
    parser.add_argument("--input", help="JSON file; defaults to stdin")
    parser.add_argument("--retries", type=int, default=3)
    args = parser.parse_args(argv)

    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")

    if args.retries < 1:
        parser.error("--retries must be at least 1")

    if args.input:
        with open(args.input, encoding="utf-8") as handle:
            raw = handle.read()
    else:
        raw = sys.stdin.read()

    try:
        messages = parse_messages(raw)
        conn = connect()
    except Exception as error:
        LOG.error("%s", error)
        return 2

    try:
        applied, failed = process(conn, messages, args.retries)
    finally:
        conn.close()

    print(json.dumps({"applied": applied, "failed": failed}, indent=2))
    return 0 if not failed else 1


if __name__ == "__main__":
    sys.exit(main())
