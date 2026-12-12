-- The one table the worker reads and writes (see SNAPSHOT_CREATE in
-- build/site-loveriver-entangle.worker.js, which must stay identical to this).
--
-- Applying this is not required for the dashboard to work: the worker creates
-- the table itself on its first successful mirror write. Doing it up front
-- proves the DB binding before the first request, and leaves a fresh account
-- with the table in place instead of a schema that only appears after traffic.
--
--     npx wrangler d1 execute loveriver-entangle-prices --remote \
--         --file build/site-loveriver-entangle.schema.sql
--
-- An empty table is the expected state until the first live fetch: the probe
-- answers 502 with stored.present false and "no stored row", which is true.
CREATE TABLE IF NOT EXISTS price_snapshot (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  fetched_at INTEGER NOT NULL,
  prices TEXT NOT NULL
);

-- Unified data-hub snapshots. The raw payload is the source of truth for the
-- read-only /api/hub routes; the projection tables make the page's filters and
-- source-health strip cheap without scanning the JSON on every request.
CREATE TABLE IF NOT EXISTS hub_snapshots (
  id TEXT PRIMARY KEY,
  as_of TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_hub_snapshots_as_of
  ON hub_snapshots (as_of DESC);

CREATE TABLE IF NOT EXISTS hub_source_status (
  snapshot_id TEXT NOT NULL,
  source TEXT NOT NULL,
  ok INTEGER NOT NULL,
  latency_ms INTEGER NOT NULL,
  error_code TEXT,
  error_message TEXT,
  PRIMARY KEY (snapshot_id, source)
);

CREATE INDEX IF NOT EXISTS idx_hub_source_status_source
  ON hub_source_status (source, snapshot_id);

CREATE TABLE IF NOT EXISTS bisq_markets (
  snapshot_id TEXT NOT NULL,
  market TEXT NOT NULL,
  quote TEXT NOT NULL,
  bid REAL,
  ask REAL,
  spread_bps INTEGER,
  quote_volume REAL,
  two_sided INTEGER NOT NULL,
  PRIMARY KEY (snapshot_id, market)
);

CREATE INDEX IF NOT EXISTS idx_bisq_markets_quote
  ON bisq_markets (snapshot_id, quote);

CREATE TABLE IF NOT EXISTS hub_events (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  kind TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  payload_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_hub_events_observed_at
  ON hub_events (observed_at DESC);
