-- Schema for the multi-node MariaDB/Kafka sync stack.
-- Apply to the fiatgodx_scan database. This file is additive and idempotent.

CREATE TABLE IF NOT EXISTS ledger_entries (
  id BIGINT NOT NULL AUTO_INCREMENT,
  origin_node ENUM('windows', 'linux', 'x10') NOT NULL,
  amount DECIMAL(19,4) NOT NULL,
  timestamp DATETIME NOT NULL,
  PRIMARY KEY (id),
  KEY idx_origin (origin_node),
  KEY idx_ts (timestamp)
) ENGINE=InnoDB;

-- One row per origin. The trigger inserts it on the first ledger entry.
CREATE TABLE IF NOT EXISTS cached_balance (
  origin_node ENUM('windows', 'linux', 'x10') NOT NULL,
  balance DECIMAL(19,4) NOT NULL DEFAULT 0,
  updated_at DATETIME NOT NULL,
  PRIMARY KEY (origin_node)
) ENGINE=InnoDB;

DROP TRIGGER IF EXISTS balance_after_insert;

-- The upsert is important: the first ledger entry for an origin creates the
-- cache row instead of updating zero rows.
CREATE TRIGGER balance_after_insert
AFTER INSERT ON ledger_entries
FOR EACH ROW
INSERT INTO cached_balance (origin_node, balance, updated_at)
VALUES (NEW.origin_node, NEW.amount, NOW())
ON DUPLICATE KEY UPDATE
  balance = balance + NEW.amount,
  updated_at = NOW();
