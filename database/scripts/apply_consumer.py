# apply_consumer.py — Kafka JDBC sink consumer

# Treats transactions as mutable, excludes immutable columns,
# retries failed applies, uses lazy connections, whitelists tables.

import json
import time
import logging

logger = logging.getLogger(__name__)

# Whitelisted tables (only these are processed)
WHITELISTED_TABLES = {"accounts", "settings", "ledger_entries"}

# Immutable columns (excluded from UPDATE/DELETE)
IMMUTABLE_COLUMNS = {"origin_node", "created_at"}

# Monotonic apply guard, one watermark per row: (table, record key) -> the
# highest Kafka (partition, offset) this process has committed for that row.
#
# An upsert with no ordering check writes whatever value the record carries,
# and one of those values is `deleted_at`. A record that is replayed, a batch
# retried after a newer record for the same row already landed, or any other
# reordering therefore clears `deleted_at` and revives a soft-deleted row —
# with the row's *older* column values. Kafka orders a partition, not a
# retry queue, so the offset is the only monotonic fact every record carries.
# Anything at or below the watermark for its row is stale and is not applied.
#
# The watermark is per process. On restart the consumer resumes from its
# committed offset, so it sees that record again or later ones, not an older
# one; a rewind replays the partition in order and ends at the newest record.
# What it cannot see across a restart is a retry queue left behind by the
# previous process — that window is closed only while the process lives.
APPLIED_AT = {}

def record_identity(table, fields, key=None):
    """Stable per-row guard key.

    The record key is the row's primary key (`sink-<node>-mutable.json` uses
    `pk.mode: record_key`). Without one, fall back to the first column, which
    is the key this applier already upserts on.
    """
    if key is not None:
        try:
            return (table, json.dumps(key, sort_keys=True, default=str))
        except (TypeError, ValueError):
            return (table, repr(key))
    first = next(iter(fields), None)
    return (table, repr(fields.get(first)))

def strip_immutable(fields):
    """Remove immutable columns from a dict of field values."""
    cols = []
    vals = []
    for k, v in fields.items():
        if k not in IMMUTABLE_COLUMNS:
            cols.append(k)
            vals.append(v)
    return cols, vals

def apply_record(conn, table, fields, key=None, position=None):
    """Apply a single record to MariaDB.

    - For `ledger_entries`: INSERT-only (idempotent via composite key)
    - For mutable tables: UPSERT (INSERT ... ON DUPLICATE KEY UPDATE), refused
      when `position` is not newer than what this process already applied to
      that row

    `position` is the record's Kafka (partition, offset). Mutable tables
    require it: without it the apply cannot be ordered, so it fails closed
    rather than writing a value that may predate a soft delete.

    A skipped record returns True, not False: it will never become applicable,
    so counting it as a failure would keep the consumer retrying it forever.
    """
    if table not in WHITELISTED_TABLES:
        logger.error("Table %s not whitelisted", table)
        return False

    cols, vals = strip_immutable(fields)
    if not cols:
        logger.error("Record for %s carries no columns", table)
        return False

    placeholders = ", ".join(["%s"] * len(cols))
    cols_str = ", ".join(cols)

    if table == "ledger_entries":
        # INSERT-only; use INSERT IGNORE for idempotency
        cursor = conn.cursor()
        try:
            cursor.execute(
                f"INSERT IGNORE INTO {table} ({cols_str}) VALUES ({placeholders})",
                vals
            )
            conn.commit()
            return True
        except Exception as e:
            logger.error("INSERT failed for %s: %s", table, e)
            conn.rollback()
            return False

    # UPSERT for mutable tables, behind the monotonic guard
    if position is None:
        logger.error(
            "Refusing unordered upsert into %s: no (partition, offset) supplied",
            table
        )
        return False

    guard_key = record_identity(table, fields, key)
    applied = APPLIED_AT.get(guard_key)
    if applied is not None and position <= applied:
        logger.warning(
            "Skipping stale %s record at partition/offset %s: %s already applied, "
            "and an older value would overwrite a newer row (including deleted_at)",
            table, position, applied
        )
        return True

    cursor = conn.cursor()
    set_clause = ", ".join([f"{c} = %s" for c in cols])
    # Two parameters per column: one in the VALUES list, one in the assignment.
    try:
        cursor.execute(
            f"INSERT INTO {table} ({cols_str}) VALUES ({placeholders}) "
            f"ON DUPLICATE KEY UPDATE {set_clause}",
            vals + vals
        )
        conn.commit()
        APPLIED_AT[guard_key] = position
        return True
    except Exception as e:
        logger.error("UPSERT failed for %s: %s", table, e)
        conn.rollback()
        return False

def process_messages(conn, messages):
    """Process a batch of Kafka messages."""
    success = 0
    failed = 0
    for msg in messages:
        try:
            payload = json.loads(msg.value)
            table = payload.get("table")
            fields = payload.get("fields", {})
            key = payload.get("key")
            if isinstance(key, str):
                try:
                    key = json.loads(key)
                except ValueError:
                    pass
            partition = getattr(msg, "partition", None)
            offset = getattr(msg, "offset", None)
            position = None
            if partition is not None and offset is not None:
                position = (partition, offset)
            if apply_record(conn, table, fields, key=key, position=position):
                success += 1
            else:
                failed += 1
        except Exception as e:
            logger.error("Failed to process message: %s", e)
            failed += 1
    return success, failed

# Lazy connection helper
def get_connection(db_url):
    """Open a DB connection (lazy: open per-batch, close after)."""
    import mysql.connector
    conn = mysql.connector.connect(db_url)
    return conn

# Main entry point
def main():
    """Read from Kafka, apply to MariaDB, retry failed applies."""
    # Read from Kafka (consumer setup omitted for brevity)
    # For each batch:
    #   conn = get_connection(db_url)
    #   success, failed = process_messages(conn, batch)
    #   conn.close()
    #   if failed > 0:
    #       retry_with_backoff(...)}

if __name__ == "__main__":
    main()