// Local D1 migration and hub-route test.
//
// This is deliberately not Wrangler: it never reads a Cloudflare account, a
// remote database id or a production URL. `node:sqlite` creates a disposable
// SQLite database, the real build/site-fiatlord.schema.sql is applied to it,
// and a small D1-shaped binding lets the worker's scheduled capture and hub
// routes run against that database.
//
//     npm run db:hub:local       # apply the schema to .tmp/hub-local.sqlite
//     npm run test:hub:local     # fresh temp database, capture, then HTTP routes
//
// Pass --db <path> to either command, or --keep to keep the test database.
//
// Requires Node.js 22.13.0+ on the 22.x line, 23.4.0+, or 24+ for the built-in
// `node:sqlite` module. The version is checked before the dynamic import so an
// older runtime gets a clear message instead of an import stack trace.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MIN_NODE = "22.13.0";
const NODE_SQLITE_REQUIREMENT = `Node.js ${MIN_NODE}+ on the 22.x line, 23.4.0+, or 24+`;
const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const SCHEMA_PATH = join(HERE, "site-fiatlord.schema.sql");
const WORKER_URL = new URL("./site-fiatlord.worker.js", import.meta.url);
const DEFAULT_DB = join(ROOT, ".tmp", "hub-local.sqlite");
const TABLES = [
  "price_snapshot",
  "hub_snapshots",
  "hub_source_status",
  "bisq_markets",
  "hub_events",
];

const args = process.argv.slice(2);
const command = args[0] && !args[0].startsWith("-") ? args[0] : "test";
const dbFlag = args.indexOf("--db");
const requestedDb = dbFlag >= 0 ? args[dbFlag + 1] : undefined;
const keep = args.includes("--keep");

if (command !== "migrate" && command !== "test") {
  console.error(`unknown command ${command}; use migrate or test`);
  process.exit(2);
}

function supportsNodeSqlite(version = process.versions.node) {
  const match = /^(\d+)\.(\d+)\./.exec(version);
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (major === 22) return minor >= 13;
  if (major === 23) return minor >= 4;
  return major >= 24;
}

function failNodeSqlite(detail) {
  console.error(
    `test:hub:local requires ${NODE_SQLITE_REQUIREMENT} because it uses the built-in node:sqlite module.`,
  );
  console.error(`This runner is ${process.version}.`);
  if (detail) console.error(`node:sqlite could not be loaded: ${detail}`);
  console.error("Install a supported Node.js version and run npm run test:hub:local again.");
  process.exit(1);
}

async function loadDatabaseSync() {
  if (!supportsNodeSqlite()) failNodeSqlite();
  let sqlite;
  try {
    sqlite = await import("node:sqlite");
  } catch (error) {
    failNodeSqlite(error instanceof Error ? error.message : String(error));
  }
  if (typeof sqlite.DatabaseSync !== "function") {
    failNodeSqlite("the module does not export DatabaseSync");
  }
  return sqlite.DatabaseSync;
}

const DatabaseSync = await loadDatabaseSync();
const schema = readFileSync(SCHEMA_PATH, "utf8");

function tableNames(db) {
  return new Set(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => String(row.name)),
  );
}

function applySchema(db, path) {
  db.exec(schema);
  const present = tableNames(db);
  const missing = TABLES.filter((name) => !present.has(name));
  assert.deepEqual(missing, [], `${path} is missing tables: ${missing.join(", ")}`);
}

class LocalStatement {
  constructor(db, sql) {
    this.db = db;
    this.sql = sql;
    this.params = [];
  }

  bind(...params) {
    this.params = params;
    return this;
  }

  async first() {
    return this.db.prepare(this.sql).get(...this.params) ?? null;
  }

  async all() {
    return { results: this.db.prepare(this.sql).all(...this.params) };
  }

  async run() {
    const result = this.db.prepare(this.sql).run(...this.params);
    return { success: true, meta: { changes: Number(result.changes) } };
  }
}

/** The D1 surface the worker actually uses: prepare().bind().first()/all()/run(). */
class LocalD1 {
  constructor(db) {
    this.db = db;
  }

  prepare(sql) {
    return new LocalStatement(this.db, sql);
  }

  async batch(statements) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const statement of statements) await statement.run();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return [];
  }
}

const SNAPSHOT = {
  asOf: "2026-12-03T12:00:00.000Z",
  sources: {
    bitcoin: {
      ok: true,
      data: {
        tip: { height: 840_000, hash: "a".repeat(64) },
        fees: { blocks: 2, btcPerKB: 0.0001, satPerVByte: 10 },
      },
      latencyMs: 12,
    },
    bisq: {
      ok: true,
      data: [
        {
          market: "BTC/USD",
          quote: { code: "USD" },
          bid: 90_000,
          ask: 90_100,
          spreadBps: 11,
          quoteVolume: 12.5,
          twoSided: true,
        },
        {
          market: "BTC/AUD",
          quote: { code: "AUD" },
          bid: 140_000,
          ask: 140_200,
          spreadBps: 14,
          quoteVolume: 4.5,
          twoSided: false,
        },
      ],
      latencyMs: 5,
    },
    p2pool: {
      ok: false,
      error: { code: "p2pool_unreachable", message: "p2pool is offline" },
      latencyMs: 7,
    },
    ord: { ok: true, data: { chain: "mainnet" }, latencyMs: 4 },
    monero: { ok: true, data: { height: 3_000_000 }, latencyMs: 3 },
    blink: { ok: true, data: { price: 1 }, latencyMs: 2 },
  },
};

async function migrate(path) {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  try {
    applySchema(db, path);
  } finally {
    db.close();
  }
  console.log(`local D1 schema applied to ${path}`);
  console.log(`tables ${TABLES.join(", ")}`);
}

async function test(pathInput) {
  const explicit = pathInput !== undefined;
  const dir = explicit ? undefined : mkdtempSync(join(tmpdir(), "fiatlord-hub-d1-"));
  const path = pathInput ?? join(dir, "hub-local.sqlite");
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  const binding = new LocalD1(db);
  const worker = (await import(`${WORKER_URL.href}?local=${Date.now()}`)).default;
  const realFetch = globalThis.fetch;

  try {
    applySchema(db, path);
    assert.deepEqual(tableNames(db).has("hub_snapshots"), true);

    const empty = await call(worker, binding, "/api/hub");
    assert.equal(empty.response.status, 502, "an empty local database must answer 502");
    assert.equal(empty.body.error, "no hub snapshot");

    // The scheduled capture is the only writer. Stub its upstream so this
    // command cannot reach a real hub, then let it write through the local D1.
    let upstreamCalls = 0;
    globalThis.fetch = async (url) => {
      upstreamCalls += 1;
      assert.equal(String(url), "https://hub.invalid/api/hub");
      return new Response(JSON.stringify(SNAPSHOT), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    try {
      await worker.scheduled({}, { HUB_API_URL: "https://hub.invalid/", DB: binding });
    } finally {
      globalThis.fetch = realFetch;
    }
    assert.equal(upstreamCalls, 1);

    const hub = await call(worker, binding, "/api/hub");
    assert.equal(hub.response.status, 200);
    assert.equal(hub.body.asOf, SNAPSHOT.asOf);
    assert.equal(hub.body.sources.bitcoin.data.tip.height, 840_000);
    assert.equal(hub.body.stale, true, "the old stored snapshot must be marked stale");
    assert.ok(Number.isInteger(hub.body.age) && hub.body.age >= 0, "hub age must be whole seconds");

    const health = await call(worker, binding, "/api/hub/health");
    assert.equal(health.response.status, 200);
    assert.equal(health.body.sources.bitcoin.ok, true);
    assert.equal(health.body.sources.p2pool.ok, false);
    assert.equal(health.body.sources.p2pool.error.code, "p2pool_unreachable");

    const siteHealth = await call(worker, binding, "/api/health");
    assert.equal(siteHealth.response.status, 200);
    assert.equal(siteHealth.body.d1.bound, true);
    assert.equal(siteHealth.body.d1.ok, true);
    assert.equal(siteHealth.body.hubSnapshot.available, true);
    assert.equal(siteHealth.body.hubSnapshot.stale, true);
    assert.ok(Number.isInteger(siteHealth.body.hubSnapshot.age));
    assert.equal(siteHealth.body.priceSnapshot.available, false);
    assert.equal(siteHealth.body.aiAdvisor.configured, false);

    const source = await call(worker, binding, "/api/hub/sources/bitcoin");
    assert.equal(source.response.status, 200);
    assert.equal(source.body.data.tip.height, 840_000);

    const markets = await call(worker, binding, "/api/hub/markets?currency=usd&limit=1");
    assert.equal(markets.response.status, 200);
    assert.equal(markets.body.currency, "usd");
    assert.equal(markets.body.limit, 1);
    assert.equal(markets.body.markets.length, 1);
    assert.equal(markets.body.markets[0].market, "BTC/USD");

    const snapshotRows = db.prepare("SELECT COUNT(*) AS n FROM hub_snapshots").get();
    const statusRows = db.prepare("SELECT COUNT(*) AS n FROM hub_source_status").get();
    const marketRows = db.prepare("SELECT COUNT(*) AS n FROM bisq_markets").get();
    assert.equal(Number(snapshotRows.n), 1);
    assert.equal(Number(statusRows.n), 6);
    assert.equal(Number(marketRows.n), 2);

    const p2pool = db
      .prepare("SELECT ok, error_code FROM hub_source_status WHERE source = ?")
      .get("p2pool");
    assert.equal(Number(p2pool.ok), 0);
    assert.equal(p2pool.error_code, "p2pool_unreachable");

    console.log(`local D1 hub test passed (${path})`);
    console.log("routes /api/hub, /api/hub/health, /api/hub/sources/bitcoin, /api/hub/markets");
    console.log("projections 1 snapshot, 6 source rows, 2 Bisq markets");
  } finally {
    db.close();
    if (keep || explicit) {
      console.log(`kept ${path}`);
    } else if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

async function call(worker, binding, path) {
  const response = await worker.fetch(
    new Request(`https://fiatlord.local${path}`, { headers: { accept: "application/json" } }),
    { DB: binding },
  );
  const body = await response.json();
  return { response, body };
}

if (command === "migrate") {
  await migrate(requestedDb ? resolve(requestedDb) : DEFAULT_DB);
} else {
  await test(requestedDb ? resolve(requestedDb) : undefined);
}
