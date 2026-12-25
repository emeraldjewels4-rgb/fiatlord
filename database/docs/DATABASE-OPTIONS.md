# DATABASE-OPTIONS.md

## DB Create / User / Grant
```sql
-- Create database
CREATE DATABASE fiatgodx_scan;

-- Create user
CREATE USER 'scan'@'%' IDENTIFIED BY 'strong_password';

-- Grants. This account reads and writes rows but holds no DELETE and no DROP,
-- so it cannot run the ledger guard check in "DB Verify" below: that check
-- needs an account granted DELETE (and INSERT) on ledger_entries.
-- LOCK TABLES and RELOAD let Debezium take its snapshot locks.
GRANT SELECT, INSERT, UPDATE, LOCK TABLES ON fiatgodx_scan.* TO 'scan'@'%';
GRANT RELOAD, REPLICATION SLAVE, REPLICATION CLIENT ON *.* TO 'scan'@'%';
FLUSH PRIVILEGES;
```

## DB Ingest / Refresh
```sql
-- MariaDB has no materialized views, and sql/schema.sql defines no mv_balance.
-- cached_balance is trigger-maintained; re-read it directly:
SELECT * FROM fiatgodx_scan.cached_balance;

-- Coins freshness: age > 86400 s → stale, per --coins-check. The check is
-- handed an HTTP status/body or age and never contacts a host itself; the
-- pre-deploy gate fetches COINS_URL (default the public web9999 coins endpoint).
```

## DB Verify
```sql
-- Verify user can connect
SELECT 1 FROM fiatgodx_scan.ledger_entries LIMIT 1;

-- Verify trigger on cached_balance
SELECT * FROM fiatgodx_scan.cached_balance;

-- Verify the soft-delete column and its index (after sql/soft-delete.sql)
SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT
  FROM information_schema.COLUMNS
 WHERE TABLE_SCHEMA = DATABASE() AND COLUMN_NAME = 'deleted_at';

SELECT DISTINCT TABLE_NAME, INDEX_NAME
  FROM information_schema.STATISTICS
 WHERE TABLE_SCHEMA = DATABASE()
   AND INDEX_NAME IN ('idx_accounts_deleted_at', 'idx_settings_deleted_at');

-- A row is live iff deleted_at IS NULL
SELECT COUNT(*) AS live   FROM fiatgodx_scan.accounts WHERE deleted_at IS NULL;
SELECT COUNT(*) AS hidden FROM fiatgodx_scan.accounts WHERE deleted_at IS NOT NULL;

-- Verify the ledger guard is installed on this node, not just in sql/schema.sql:
-- the list must contain ledger_entries_no_delete
SELECT TRIGGER_NAME, EVENT_MANIPULATION, ACTION_TIMING
  FROM information_schema.TRIGGERS
 WHERE TRIGGER_SCHEMA = DATABASE()
   AND EVENT_OBJECT_TABLE = 'ledger_entries';

-- Verify the ledger guard fires. Two things defeat the obvious form of this
-- check: the guard is row-level, so a DELETE that reaches no row succeeds and
-- fires nothing (on an empty table it verifies nothing); and the `scan` user
-- above has no DELETE, so its DELETE is refused by the grant check before the
-- trigger runs. Run the probe as an account holding INSERT and DELETE on the
-- table (a node's admin account will do), interactively, so the ROLLBACK still
-- runs after the expected failure:
BEGIN;
INSERT INTO fiatgodx_scan.ledger_entries (origin_node, amount, timestamp)
VALUES ('linux', 0.0000, NOW());
DELETE FROM fiatgodx_scan.ledger_entries WHERE id = LAST_INSERT_ID();
-- must fail with SQLSTATE 45000; if it succeeds the trigger is missing
ROLLBACK;  -- also undoes the probe row and its cached_balance update
```

## Per-Node Commands (for each of 3 hosts)
```bash
# MariaDB client connection
mysql -h HOST -u scan -p fiatgodx_scan

# Create ledger_entries table
CREATE TABLE ledger_entries (
  id BIGINT NOT NULL AUTO_INCREMENT,
  origin_node ENUM('windows', 'linux', 'x10') NOT NULL,
  amount DECIMAL(19,4) NOT NULL,
  timestamp DATETIME NOT NULL,
  PRIMARY KEY (id),
  KEY idx_origin (origin_node),
  KEY idx_ts (timestamp)
) ENGINE=InnoDB;

-- Create cached_balance table
CREATE TABLE cached_balance (
  origin_node ENUM('windows', 'linux', 'x10') NOT NULL,
  balance DECIMAL(19,4) NOT NULL DEFAULT 0,
  updated_at DATETIME NOT NULL,
  PRIMARY KEY (origin_node)
) ENGINE=InnoDB;

-- accounts and settings are not created here: their real columns and keys are
-- not recorded in this repository and both tables already exist on the nodes.
-- See sql/verify-keys.sql for the read-only check of their primary keys.

-- Create trigger (upsert: the first entry for an origin creates its row)
CREATE TRIGGER balance_after_insert
AFTER INSERT ON ledger_entries
FOR EACH ROW
INSERT INTO cached_balance (origin_node, balance, updated_at)
VALUES (NEW.origin_node, NEW.amount, NOW())
ON DUPLICATE KEY UPDATE
  balance = cached_balance.balance + NEW.amount,
  updated_at = NOW();
```

## Kafka Connect Commands
The per-node files are `source-mariadb-<node>.json`, `sink-<node>-mutable.json` and
`sink-<node>-ledger.json` for `windows`, `linux` or `x10`. Each source keeps `origin_node`,
filters other origins with `Filter` + `OriginNodePredicate`, and has a unique
`database.server.id` and `topic.prefix`. Replace the placeholder host and password values
from `deploy/secrets.env` or the process environment at registration; do not commit real
values.

```bash
NODE=windows KAFKA_CONNECT_URL=http://127.0.0.1:8083
for name in "source-mariadb-$NODE" "sink-$NODE-mutable" "sink-$NODE-ledger"; do
  file="deploy/connectors/$name.json"
  curl --fail --silent --show-error --request PUT \
    --header 'content-type: application/json' \
    --data "$(python3 -c 'import json,sys; print(json.dumps(json.load(open(sys.argv[1]))["config"]))' "$file")" \
    "$KAFKA_CONNECT_URL/connectors/$name/config"
done
```

Source config keys that matter for origin handling:

```json
"transforms": "filterOrigin",
"transforms.filterOrigin.type": "org.apache.kafka.connect.transforms.Filter",
"transforms.filterOrigin.predicate": "isOtherOrigin",
"predicates": "isOtherOrigin",
"predicates.isOtherOrigin.type": "org.fiatgodx.kafka.connect.OriginNodePredicate",
"predicates.isOtherOrigin.origin.node": "windows"
```

`origin.node` must match the node file name. The predicate is fail-closed: a null or unknown
`origin_node`, or an invalid local node, drops the record.

The per-node sinks select tables through `topics.regex`: the JDBC sink has no `table.whitelist` property
(that is a source-side property), so the topic list is what bounds which tables it writes. Each
sink excludes its own node prefix with a negative lookahead (`fiatgodx\\.(?!<node>\\.)...`), so a
local insert is not consumed back from its own topic and applied to the same row.
The upserting sink sets `pk.mode: record_key` with an empty `pk.fields` — every field of the
record key — which the connector requires for `insert.mode: upsert`. Both sinks run
`ExtractNewRecordState` first (`transforms.unwrap.type`), because Debezium publishes the row
inside an envelope (`before`, `after`, `op`) and the JDBC sink has no column of those names; the
transform hands the sink the row itself, which the `RegexRouter` then names as the target table.
The ledger sink then runs Kafka's `TimestampConverter` on `timestamp` (`target.type: string`,
`format: yyyy-MM-dd HH:mm:ss`), because Debezium emits a `DATETIME` column as epoch milliseconds
and the JDBC sink would otherwise try to write that number into `DATETIME`. The sources set
`decimal.handling.mode: string`, so Debezium emits `amount` as a plain decimal string instead of
encoded bytes; the JDBC sink writes that string into `DECIMAL(19,4)` without loss.
`transforms.unwrap.delete.handling.mode: drop` makes the transform discard delete events. Neither
sink enables `delete.enabled` and the source sets `tombstones.on.delete: false`, so no tombstone is
produced, and a delete is not applied at the target: the source loses the row, the target keeps
it. `accounts`/`settings` removals avoid that by travelling as a `deleted_at` update (see the
soft-delete section below); `ledger_entries` keeps the row and refuses the DELETE with the
`ledger_entries_no_delete` trigger. Compaction would not change this, but that point is
conditional: it only applies to a compacted topic, and no `cleanup.policy` or
`delete.retention.ms` is configured in this repository.

Both sinks run `unwrap` first, then `route`; the ledger sink runs `timestamp` conversion between
them (`unwrap`, `ts`, `route`). `unwrap` is Debezium's
`io.debezium.transforms.ExtractNewRecordState`, and it is what makes the sink see a row at all
— without it the value is the change-event envelope (`before`, `after`, `op`, `source`, and so
on) and no column name matches. `delete.handling.mode: drop` applies to both: it discards the
delete change event, whose value would otherwise be the before-image.

The two sinks then differ, because the tables differ in kind:

- `sink-<node>-mutable.json` carries `accounts`/`settings` removals as **soft deletes**: it drops
  tombstones (`drop.tombstones: true`) and sets no `delete.enabled`, so a removal is an ordinary
  value record whose `deleted_at` is set. The column and its index come from
  `sql/soft-delete.sql` — see the soft-delete section below. A hard `DELETE` on an origin
  therefore stops propagating — `delete.handling.mode: drop` discards the delete event and the
  source emits no tombstone (`tombstones.on.delete: false`) — so the row stays live on every
  other node.
- `sink-<node>-ledger.json` sets neither `delete.enabled` nor `pk.mode`, and its unwrap drops delete
  events. `ledger_entries` stays insert-only, and `sql/schema.sql` enforces it: the
  `ledger_entries_no_delete` trigger rejects each row a DELETE would remove with SQLSTATE 45000,
  so the deletion fails where it is attempted and the row stays on every node. The guard is
  row-level, so it protects rows rather than making the statement illegal: a DELETE that matches
  no row fires nothing and succeeds. The guard's rationale and the two limits it cannot close — a
  delete applied by row-based replication on a replica, and `TRUNCATE`/`DROP` — are stated once,
  beside the trigger in `sql/schema.sql`. What the sink adds here is that the delete event never
  travels over the Kafka path at all, which is the case the trigger cannot see; and a node where
  `sql/schema.sql` was never applied has no guard to refuse anything — verify it
  per node with "DB Verify" above.

Compaction is **conditional**: the tombstone is what would let a compacted topic drop the key, but
no `cleanup.policy` or `delete.retention.ms` is set in this repository, so whether and when such a
key is purged is decided outside it.

Only the mutable sink sets `pk.mode: record_key` with an empty `pk.fields` — every field of the
record key — which the connector requires for `insert.mode: upsert`. The upsert is what makes a
soft delete work in both directions: re-creating a removed row writes the same key, and the
upsert clears `deleted_at` instead of failing with 1062, because the row never released its
unique key. The ledger sink sets neither, and its `insert.mode` stays `insert`: with deletes
filtered out before it, `ledger_entries` sees inserts and updates only, so no replicated record
can overwrite or remove an audit row. A ledger row records that money moved, so a wrong entry is
corrected by inserting a reversal row (`amount = -original_amount`), which
`balance_after_insert` applies and which every node receives through the normal insert path; the
`ledger_entries_no_delete` trigger is what stops the row being erased instead.

### Soft delete (accounts / settings)

Neither table is defined in `sql/schema.sql` — both already exist on every node and their columns
and keys are unrecorded here — so the soft-delete column is added by a separate, guarded
migration. Apply it once per node, after the schema:

```bash
mysql -h HOST -u scan -p fiatgodx_scan < sql/soft-delete.sql
```

```sql
-- A removal is an UPDATE, never a DELETE
UPDATE accounts SET deleted_at = NOW() WHERE email = 'someone@example.com';

-- Every reader filters live rows
SELECT * FROM accounts WHERE deleted_at IS NULL;

-- Re-creating a removed row revives it (the key was never released)
INSERT INTO accounts (email, balance) VALUES ('someone@example.com', 0)
  ON DUPLICATE KEY UPDATE deleted_at = NULL, balance = VALUES(balance);
```

A hard `DELETE` is not an alternative: the delete event is dropped at the sinks, so it removes the
row on the origin and nowhere else, which is exactly the divergence this design exists to avoid.
Verify the column and index with the statements under "DB Verify", and remember that a reader
without the `deleted_at IS NULL` filter will show a removed row.

## Exit-Code Convention
| Code | Meaning | Severity |
|------|---------|----------|
| `0` | PASS | 0 |
| `4` | NOT RUN | 4 |
| `1` | FAIL | 1 |
| `3` | BLOCKED | 3 |
| `64` | EX_USAGE | 64 |
| `2` | HARNESS ERROR | 2 |

Severity order: `0 < 4 < 1 < 3 < 64 < 2` (lower = less severe, but `2` is worst)

## `--coins-check` Exit Codes
| Code | Meaning | Condition |
|------|---------|-----------|
| `0` | FRESH | age ≤ max (default 86400 s)
| `1` | STALE | age > max
| `2` | UNREADABLE TIMESTAMP | no usable timestamp, or a malformed attestation field
| `3` | BLOCKED | 503 + "refresh is not configured", or shard not in the allowed set
| `64` | USAGE | bad arguments, invalid input, or a failed signature

`scripts/coins_check.py` never emits `4`. `4` is a gate-level code for a check
that could not run; a caller that cannot reach a host must map that itself.

Stale iff `age > max`; default max age 86400 (24h); durations `Hh Mm Ss`;
fractional seconds floor to whole seconds and `0` is a valid age (fresh)

JSON status vocabulary: `fresh`, `stale`, `unreadable-timestamp`, `blocked`,
`invalid-usage`

503 with the refresh phrase is `blocked` + `refresh-not-configured`, not plain `stale`