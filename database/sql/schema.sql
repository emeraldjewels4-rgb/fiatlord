-- Schema for multi-node MariaDB/Kafka sync

-- ledger_entries: insert-only, per-node tracking
CREATE TABLE ledger_entries (
  id BIGINT NOT NULL AUTO_INCREMENT,
  origin_node ENUM('windows', 'linux', 'x10') NOT NULL,
  amount DECIMAL(19,4) NOT NULL,
  timestamp DATETIME NOT NULL,
  PRIMARY KEY (id),
  KEY idx_origin (origin_node),
  KEY idx_ts (timestamp)
) ENGINE=InnoDB;

-- cached_balance: trigger-maintained running balance
CREATE TABLE cached_balance (
  origin_node ENUM('windows', 'linux', 'x10') NOT NULL,
  balance DECIMAL(19,4) NOT NULL DEFAULT 0,
  updated_at DATETIME NOT NULL,
  PRIMARY KEY (origin_node)
) ENGINE=InnoDB;

-- accounts and settings: captured by the source and upserted by sink-<node>-mutable.json,
-- but deliberately not defined here. Neither table's columns or key are recorded
-- anywhere in this repository, both already exist on every node, and a guessed
-- definition would be wrong on a fresh install while `CREATE TABLE IF NOT
-- EXISTS` would silently leave it there. What the sink does require is that each
-- table has a primary key -- `pk.mode: record_key` derives the Kafka record key
-- from it -- so run sql/verify-keys.sql on a node to see the keys it actually
-- has, and add the real DDL here once it is known.

-- Trigger: maintain cached_balance on each INSERT to ledger_entries.
-- The upsert is deliberate: an UPDATE would match no row for an origin that has
-- never had an entry and the amount would be dropped silently, leaving that
-- origin with no balance at all. The first insert creates the row, later ones
-- add to it.
CREATE TRIGGER balance_after_insert
AFTER INSERT ON ledger_entries
FOR EACH ROW
INSERT INTO cached_balance (origin_node, balance, updated_at)
VALUES (NEW.origin_node, NEW.amount, NOW())
ON DUPLICATE KEY UPDATE
  balance = cached_balance.balance + NEW.amount,
  updated_at = NOW();

-- There is deliberately no balance_after_delete. A row here records that money
-- moved, so a delete must not move the balance. Instead the delete itself is
-- refused: the guard below rejects it, so the balance can only change through
-- an insert. A wrong entry is corrected by inserting a reversal row with
-- amount = -original_amount, which balance_after_insert applies and which every
-- node converges on through the normal insert path. Erasing the row instead
-- would leave the balance with no entry accounting for it.
--
-- The guard is row-level, so it fires for each row a DELETE would touch and a
-- DELETE matching nothing still succeeds. SIGNAL needs MariaDB 10.2 or later.
--
-- Two limits it cannot close, because neither reaches it as a statement:
--
--   * Row-based replication does not re-fire it. A delete event applied on a
--     replica is a row change, and triggers run only where the statement ran,
--     so a replica's own DELETE is refused while a replicated delete is not.
--     The sinks' delete policy is what keeps a delete from reaching another
--     node; this trigger guards the node whose client issued the DELETE.
--   * TRUNCATE TABLE and DROP TABLE do not fire BEFORE DELETE triggers, so
--     neither is refused here. The documented grant set is what keeps them out
--     of reach: the `scan` user has SELECT, INSERT and UPDATE, no DELETE, no
--     DROP.
--
-- This comment is the one place the guard's rationale and those limits are
-- stated. docs/runbook.md and docs/DATABASE-OPTIONS.md point here rather than
-- restating them.
CREATE TRIGGER ledger_entries_no_delete
BEFORE DELETE ON ledger_entries
FOR EACH ROW
SIGNAL SQLSTATE '45000'
  SET MESSAGE_TEXT = 'ledger_entries is insert-only: insert a reversal entry instead of deleting a row';

-- Unified data hub: canonical snapshots plus queryable projections.
-- Timestamps are UTC ISO-8601 text so the same logical model works on MariaDB,
-- MySQL and D1. These tables are additive and safe to re-apply; nothing here
-- drops or rewrites an existing row.
CREATE TABLE IF NOT EXISTS hub_snapshots (
  id VARCHAR(64) NOT NULL,
  as_of VARCHAR(32) NOT NULL,
  payload_json LONGTEXT NOT NULL,
  created_at VARCHAR(32) NOT NULL,
  PRIMARY KEY (id),
  KEY idx_hub_snapshots_as_of (as_of),
  KEY idx_hub_snapshots_created_at (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS hub_source_status (
  snapshot_id VARCHAR(64) NOT NULL,
  source VARCHAR(32) NOT NULL,
  ok TINYINT(1) NOT NULL,
  latency_ms INT UNSIGNED NOT NULL,
  error_code VARCHAR(64) NULL,
  error_message VARCHAR(1024) NULL,
  PRIMARY KEY (snapshot_id, source),
  KEY idx_hub_source_status_source (source)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS bisq_markets (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  snapshot_id VARCHAR(64) NOT NULL,
  market VARCHAR(32) NOT NULL,
  quote VARCHAR(16) NOT NULL,
  bid DOUBLE NULL,
  ask DOUBLE NULL,
  spread_bps INT NULL,
  quote_volume DOUBLE NULL,
  two_sided TINYINT(1) NOT NULL DEFAULT 0,
  PRIMARY KEY (id),
  KEY idx_bisq_markets_snapshot (snapshot_id),
  KEY idx_bisq_markets_quote (quote),
  KEY idx_bisq_markets_market_quote (market, quote)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS hub_events (
  id VARCHAR(64) NOT NULL,
  source VARCHAR(32) NOT NULL,
  kind VARCHAR(64) NOT NULL,
  observed_at VARCHAR(32) NOT NULL,
  payload_json LONGTEXT NOT NULL,
  PRIMARY KEY (id),
  KEY idx_hub_events_source_observed (source, observed_at),
  KEY idx_hub_events_observed_at (observed_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Origin node enumeration
-- Values: 'windows', 'linux', 'x10'
-- Used by Debezium source to drop events from other nodes
-- Used by apply_consumer.py to exclude immutable columns
-- Used by x10_push.php in origin_node column