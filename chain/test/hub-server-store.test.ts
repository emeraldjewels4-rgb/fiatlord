import assert from "node:assert/strict";
import { test } from "node:test";
import { startHubServer } from "../src/hub-server.ts";
import {
  D1Store,
  MemoryStore,
  MySqlStore,
} from "../src/hub-store.ts";
import type {
  D1DatabaseLike,
  D1PreparedStatementLike,
  HubStore,
  MySqlClientLike,
} from "../src/hub-store.ts";
import type { HubSnapshot } from "../src/data-hub.ts";

const SNAPSHOT: HubSnapshot = {
  asOf: "2026-12-02T12:00:00.000Z",
  sources: {
    bisq: { ok: true, data: [], latencyMs: 5 },
    p2pool: {
      ok: false,
      error: { code: "p2pool_unreachable", message: "p2pool is offline" },
      latencyMs: 7,
    },
    monero: { ok: true, data: { height: 3_000_000 }, latencyMs: 3 },
    moneroBlockchair: {
      ok: true,
      data: {
        ok: true,
        source: "blockchair",
        symbol: "XMR",
        name: "Monero",
        ts: 1797614376,
        stale: false,
        coin: { price: 363.46, market_cap_usd: 6849584474 },
        chain: {
          height: 3830762,
          best_block_height: 3830761,
          transactions: 66605029,
          mempool_transactions: 62,
          mempool_bytes: 130629000,
          difficulty: 758341626217,
          hashrate_24h: 6319513551,
          circulation_xmr: 18845631.389131,
          circulation_piconero: "18845631389131000000",
        },
        upstream: { api_version: "2.0.95-ie" },
      },
      latencyMs: 4,
    },
    blink: { ok: true, data: { price: 1 }, latencyMs: 2 },
  },
};

class FakeStatement implements D1PreparedStatementLike {
  private params: unknown[] = [];
  private readonly db: FakeD1;
  private readonly sql: string;

  constructor(db: FakeD1, sql: string) {
    this.db = db;
    this.sql = sql;
  }

  bind(...values: unknown[]): FakeStatement {
    this.params = values;
    return this;
  }

  async run(): Promise<unknown> {
    if (this.sql.startsWith("INSERT INTO hub_snapshots")) {
      const [id, , payload] = this.params;
      this.db.payloads.set(String(id), String(payload));
    }
    return { success: true };
  }

  async first<T>(): Promise<T | null> {
    const latest = [...this.db.payloads.values()].at(-1);
    return (latest === undefined ? null : { payload_json: latest }) as unknown as T | null;
  }

  async all<T>(): Promise<{ results: T[] }> {
    return { results: [] };
  }
}

class FakeD1 implements D1DatabaseLike {
  readonly payloads = new Map<string, string>();

  prepare(sql: string): FakeStatement {
    return new FakeStatement(this, sql);
  }

  async batch(statements: D1PreparedStatementLike[]): Promise<unknown> {
    for (const statement of statements) await statement.run();
    return [];
  }
}

class FakeMySql implements MySqlClientLike {
  private readonly payloads: string[] = [];

  async execute(sql: string, values: readonly unknown[] = []): Promise<unknown> {
    if (sql.startsWith("INSERT INTO hub_snapshots")) this.payloads.push(String(values[2]));
    return {};
  }

  async query<T>(sql: string): Promise<T[]> {
    if (sql.startsWith("SELECT payload_json")) {
      const latest = this.payloads.at(-1);
      return (latest === undefined ? [] : [{ payload_json: latest }]) as T[];
    }
    return [];
  }
}

function stores(): [string, () => HubStore][] {
  return [
    ["MemoryStore", () => new MemoryStore()],
    ["D1Store", () => new D1Store(new FakeD1())],
    ["MySqlStore", () => new MySqlStore(new FakeMySql())],
  ];
}

for (const [name, createStore] of stores()) {
  test(`hub server persists a capture through ${name}`, async () => {
    const store = createStore();
    let captures = 0;
    const server = await startHubServer({
      hub: {
        snapshot: async () => {
          captures += 1;
          return SNAPSHOT;
        },
        captureSource: async () => {
          throw new Error("captureSource should not be called");
        },
      },
      store,
      snapshotCacheMs: 0,
      storeIntervalMs: 0,
      host: "127.0.0.1",
      port: 0,
    });

    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/api/hub`);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), SNAPSHOT);
      assert.equal(captures, 1);
      assert.deepEqual(await store.latestSnapshot(), SNAPSHOT);
    } finally {
      await server.stop();
    }
  });
}

test("a failed store write does not fail the hub read", async () => {
  const store: HubStore = {
    async saveSnapshot() {
      throw new Error("store is unavailable");
    },
    async latestSnapshot() {
      return null;
    },
    async sourceHealth() {
      return [];
    },
    async markets() {
      return [];
    },
  };
  const server = await startHubServer({
    hub: {
      snapshot: async () => SNAPSHOT,
      captureSource: async () => {
        throw new Error("captureSource should not be called");
      },
    },
    store,
    snapshotCacheMs: 0,
    storeIntervalMs: 0,
    host: "127.0.0.1",
    port: 0,
  });

  try {
    const response = await fetch(`http://127.0.0.1:${server.port}/api/hub`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), SNAPSHOT);
  } finally {
    await server.stop();
  }
});
