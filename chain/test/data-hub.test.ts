import assert from "node:assert/strict";
import { test } from "node:test";
import { DataHub } from "../src/data-hub.ts";
import type { HubClients } from "../src/data-hub.ts";
import type { MoneroBlockchairStats } from "../src/monero-blockchair.ts";
import { ChainError } from "../src/errors.ts";

const BLOCKCHAIR_STATS: MoneroBlockchairStats = {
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
};

function clients(overrides: Partial<HubClients> = {}): HubClients {
  return {
    bisq: { overview: async () => [] },
    p2pool: { globalStats: async () => ({ pool: 1 }) },
    monero: { info: async () => ({ height: 3_000_000 }) },
    moneroBlockchair: { stats: async () => BLOCKCHAIR_STATS },
    blink: { price: async () => ({ price: 1 }) },
    ...overrides,
  };
}

test("DataHub captures every source in one snapshot", async () => {
  let seenBisqLimit: number | undefined;
  const hub = new DataHub({
    clients: clients({
      bisq: {
        overview: async (options) => {
          seenBisqLimit = options?.limit;
          return [];
        },
      },
    }),
    bisqLimit: 5,
    now: () => new Date("2026-12-02T12:00:00.000Z"),
  });

  const snapshot = await hub.snapshot();
  assert.equal(snapshot.asOf, "2026-12-02T12:00:00.000Z");
  assert.equal(seenBisqLimit, 5);

  assert.equal(snapshot.sources.bisq.ok, true);
  assert.equal(snapshot.sources.p2pool.ok, true);
  assert.equal(snapshot.sources.monero.ok, true);
  assert.equal(snapshot.sources.moneroBlockchair.ok, true);
  assert.equal(snapshot.sources.blink.ok, true);
});

test("captureSource contacts only the requested source", async () => {
  const called: string[] = [];
  const hub = new DataHub({
    clients: {
      bisq: {
        overview: async () => {
          called.push("bisq");
          return [];
        },
      },
      p2pool: {
        globalStats: async () => {
          called.push("p2pool");
          return { pool: 1 };
        },
      },
      monero: {
        info: async () => {
          called.push("monero");
          return { height: 3_000_000 };
        },
      },
      moneroBlockchair: {
        stats: async () => {
          called.push("moneroBlockchair");
          return BLOCKCHAIR_STATS;
        },
      },
      blink: {
        price: async () => {
          called.push("blink");
          return { price: 1 };
        },
      },
    },
    now: () => new Date("2026-12-02T12:00:00.000Z"),
  });

  const captured = await hub.captureSource("p2pool");
  assert.equal(captured.asOf, "2026-12-02T12:00:00.000Z");
  assert.equal(captured.result.ok, true);
  if (captured.result.ok) {
    assert.deepEqual(captured.result.data, { pool: 1 });
  }
  assert.deepEqual(called, ["p2pool"]);
});

test("one failed source does not hide the others", async () => {
  const hub = new DataHub({
    clients: clients({
      p2pool: {
        globalStats: async () => {
          throw new ChainError("p2pool is offline", "p2pool_unreachable");
        },
      },
      blink: {
        price: async () => {
          throw new ChainError("Blink is offline", "blink_unreachable");
        },
      },
    }),
    now: () => new Date("2026-12-02T12:00:00.000Z"),
  });

  const snapshot = await hub.snapshot();
  assert.equal(snapshot.sources.p2pool.ok, false);
  if (!snapshot.sources.p2pool.ok) {
    assert.deepEqual(snapshot.sources.p2pool.error, {
      code: "p2pool_unreachable",
      message: "p2pool is offline",
    });
  }
  assert.equal(snapshot.sources.blink.ok, false);
  if (!snapshot.sources.blink.ok) {
    assert.equal(snapshot.sources.blink.error.code, "blink_unreachable");
  }
  assert.equal(snapshot.sources.bisq.ok, true);
  assert.equal(snapshot.sources.monero.ok, true);
  assert.equal(snapshot.sources.moneroBlockchair.ok, true);
});

test("aborting a snapshot cancels every source request", async () => {
  const controller = new AbortController();
  const signals: AbortSignal[] = [];
  const waitForAbort = (signal?: AbortSignal): Promise<never> =>
    new Promise<never>((_, reject) => {
      assert.ok(signal, "source request should receive the snapshot signal");
      signals.push(signal);
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  const hub = new DataHub({
    clients: {
      bisq: { overview: (options) => waitForAbort(options?.signal) },
      p2pool: { globalStats: (signal) => waitForAbort(signal) },
      monero: { info: (signal) => waitForAbort(signal) },
      moneroBlockchair: { stats: (signal) => waitForAbort(signal) },
      blink: { price: (_currency, signal) => waitForAbort(signal) },
    },
  });

  const snapshot = hub.snapshot(controller.signal);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(signals.length, 5);

  const reason = new ChainError("snapshot cancelled", "aborted");
  controller.abort(reason);
  await assert.rejects(snapshot, (error) => error === reason);
  assert.ok(signals.every((signal) => signal.aborted));
});
