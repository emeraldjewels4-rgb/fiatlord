import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_HUB_MARKET_LIMIT,
  D1Store,
  MemoryStore,
  MySqlStore,
} from "../src/hub-store.ts";
import type {
  D1DatabaseLike,
  D1PreparedStatementLike,
  MySqlClientLike,
} from "../src/hub-store.ts";
import type { HubSnapshot } from "../src/data-hub.ts";
import type { BisqMarketSummary } from "../src/bisq-markets.ts";

const HASH = "b".repeat(64);

function market(
  pair: string,
  quote: string,
  bid: number,
  ask: number,
): BisqMarketSummary {
  return {
    market: pair,
    name: pair.toUpperCase(),
    base: { symbol: "BTC", name: "Bitcoin", type: "crypto", precision: 8 },
    quote: { symbol: quote, name: quote, type: "fiat", precision: 2 },
    last: (bid + ask) / 2,
    bid,
    ask,
    high: ask,
    low: bid,
    baseVolume: 1,
    quoteVolume: 10,
    spreadBps: 50,
    twoSided: true,
  };
}

const SNAPSHOT: HubSnapshot = {
  asOf: "2026-12-02T12:00:00.000Z",
  sources: {
    bitcoin: {
      ok: true,
      data: {
        tip: { height: 840_000, hash: HASH },
        fees: { blocks: 2, btcPerKB: 0.0001, satPerVByte: 10 },
      },
      latencyMs: 12,
    },
    bisq: {
      ok: true,
      data: [market("btc_usd", "USD", 60_000, 60_100), market("btc_aud", "AUD", 90_000, 90_200)],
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

class FakeStatement implements D1PreparedStatementLike {
  readonly sql: string;
  params: unknown[] = [];

  constructor(sql: string) {
    this.sql = sql;
  }

  bind(...values: unknown[]): FakeStatement {
    this.params = values;
    return this;
  }

  async run(): Promise<unknown> {
    return { success: true };
  }

  async first<T>(): Promise<T | null> {
    return { payload_json: JSON.stringify(SNAPSHOT) } as unknown as T;
  }

  async all<T>(): Promise<{ results: T[] }> {
    if (this.sql.includes("hub_source_status")) {
      return { results: [{ snapshot_id: SNAPSHOT.asOf, source: "bitcoin", ok: 1, latency_ms: 12, error_code: null, error_message: null }] as unknown as T[] };
    }
    return {
      results: [
        {
          snapshot_id: SNAPSHOT.asOf,
          market: "btc_usd",
          quote: "USD",
          bid: 60_000,
          ask: 60_100,
          spread_bps: 50,
          quote_volume: 10,
          two_sided: 1,
        },
      ] as T[],
    };
  }
}

class FakeD1 implements D1DatabaseLike {
  readonly statements: FakeStatement[] = [];
  readonly batches: FakeStatement[][] = [];

  prepare(sql: string): FakeStatement {
    const statement = new FakeStatement(sql);
    this.statements.push(statement);
    return statement;
  }

  async batch(statements: D1PreparedStatementLike[]): Promise<unknown> {
    this.batches.push(statements as FakeStatement[]);
    return [];
  }
}

class FakeMySql implements MySqlClientLike {
  readonly executed: { sql: string; values?: readonly unknown[] }[] = [];

  async execute(sql: string, values?: readonly unknown[]): Promise<unknown> {
    this.executed.push({ sql, values });
    return {};
  }

  async query<T>(sql: string): Promise<T[]> {
    if (sql.startsWith("SELECT payload_json")) {
      return [{ payload_json: JSON.stringify(SNAPSHOT) }] as unknown as T[];
    }
    if (sql.includes("hub_source_status")) {
      return [{ snapshot_id: SNAPSHOT.asOf, source: "bitcoin", ok: 1, latency_ms: 12, error_code: null, error_message: null }] as unknown as T[];
    }
    return [
      {
        snapshot_id: SNAPSHOT.asOf,
        market: "btc_usd",
        quote: "USD",
        bid: 60_000,
        ask: 60_100,
        spread_bps: 50,
        quote_volume: 10,
        two_sided: 1,
      },
    ] as unknown as T[];
  }
}

test("MemoryStore keeps the latest snapshot, health and bounded markets", async () => {
  const store = new MemoryStore();
  assert.equal(await store.latestSnapshot(), null);
  await store.saveSnapshot(SNAPSHOT);

  assert.deepEqual(await store.latestSnapshot(), SNAPSHOT);
  const health = await store.sourceHealth();
  assert.equal(health.length, 6);
  assert.equal(health.find((row) => row.source === "p2pool")?.ok, false);

  const usd = await store.markets({ currency: "usd" });
  assert.equal(usd.length, 1);
  assert.equal(usd[0]?.quote, "USD");

  const limited = await store.markets({ limit: 1 });
  assert.equal(limited.length, 1);
  assert.equal(limited[0]?.market, "btc_aud");
  assert.equal(DEFAULT_HUB_MARKET_LIMIT, 25);
  await assert.rejects(() => store.markets({ limit: 0 }), /positive integer/);
  await assert.rejects(() => store.markets({ currency: "!" }), /invalid quote/);
});

test("D1Store writes statuses and markets in one batch", async () => {
  const db = new FakeD1();
  const store = new D1Store(db);
  await store.saveSnapshot(SNAPSHOT);

  assert.equal(db.batches.length, 1);
  assert.equal(db.batches[0]?.length, 1 + 6 + 2);
  assert.deepEqual(await store.latestSnapshot(), SNAPSHOT);
  assert.equal((await store.sourceHealth())[0]?.source, "bitcoin");
  assert.equal((await store.markets({ currency: "usd" }))[0]?.quote, "USD");
});

test("MySqlStore writes snapshot rows and reads projections", async () => {
  const client = new FakeMySql();
  const store = new MySqlStore(client);
  await store.saveSnapshot(SNAPSHOT);

  assert.equal(client.executed[0]?.sql.startsWith("INSERT INTO hub_snapshots"), true);
  assert.equal(client.executed.filter((row) => row.sql.includes("hub_source_status")).length, 7);
  assert.equal((await store.latestSnapshot())?.asOf, SNAPSHOT.asOf);
  assert.equal((await store.markets({ currency: "usd" }))[0]?.market, "btc_usd");
});
