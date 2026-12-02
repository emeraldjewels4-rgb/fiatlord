import assert from "node:assert/strict";
import { test } from "node:test";
import { DataHub } from "../src/data-hub.ts";
import type { HubClients } from "../src/data-hub.ts";
import { ChainError } from "../src/errors.ts";

const HASH = "a".repeat(64);

function clients(overrides: Partial<HubClients> = {}): HubClients {
  return {
    bitcoin: {
      tip: async () => ({ height: 840_000, header: "00", hash: HASH }),
      feeEstimate: async () => 0.0001,
    },
    bisq: { overview: async () => [] },
    p2pool: { globalStats: async () => ({ pool: 1 }) },
    ord: { status: async () => ({ chain: "mainnet" }) },
    monero: { info: async () => ({ height: 3_000_000 }) },
    blink: { price: async () => ({ price: 1 }) },
    ...overrides,
  };
}

test("DataHub captures every source in one snapshot", async () => {
  let seenFeeBlocks: number | undefined;
  let seenBisqLimit: number | undefined;
  const hub = new DataHub({
    clients: clients({
      bitcoin: {
        tip: async () => ({ height: 840_000, header: "00", hash: HASH }),
        feeEstimate: async (blocks) => {
          seenFeeBlocks = blocks;
          return 0.0001;
        },
      },
      bisq: {
        overview: async (options) => {
          seenBisqLimit = options?.limit;
          return [];
        },
      },
    }),
    feeBlocks: 6,
    bisqLimit: 5,
    now: () => new Date("2026-12-02T12:00:00.000Z"),
  });

  const snapshot = await hub.snapshot();
  assert.equal(snapshot.asOf, "2026-12-02T12:00:00.000Z");
  assert.equal(seenFeeBlocks, 6);
  assert.equal(seenBisqLimit, 5);

  assert.equal(snapshot.sources.bitcoin.ok, true);
  if (snapshot.sources.bitcoin.ok) {
    assert.deepEqual(snapshot.sources.bitcoin.data, {
      tip: { height: 840_000, hash: HASH },
      fees: { blocks: 6, btcPerKB: 0.0001, satPerVByte: 10 },
    });
  }
  assert.equal(snapshot.sources.bisq.ok, true);
  assert.equal(snapshot.sources.p2pool.ok, true);
  assert.equal(snapshot.sources.ord.ok, true);
  assert.equal(snapshot.sources.monero.ok, true);
  assert.equal(snapshot.sources.blink.ok, true);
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
  assert.equal(snapshot.sources.bitcoin.ok, true);
  assert.equal(snapshot.sources.bisq.ok, true);
  assert.equal(snapshot.sources.ord.ok, true);
  assert.equal(snapshot.sources.monero.ok, true);
});

test("DataHub reports a missing Bitcoin fee estimate as its own source error", async () => {
  const hub = new DataHub({
    clients: clients({
      bitcoin: {
        tip: async () => ({ height: 840_000, header: "00", hash: HASH }),
        feeEstimate: async () => -1,
      },
    }),
    now: () => new Date("2026-12-02T12:00:00.000Z"),
  });

  const snapshot = await hub.snapshot();
  assert.equal(snapshot.sources.bitcoin.ok, false);
  if (!snapshot.sources.bitcoin.ok) {
    assert.equal(snapshot.sources.bitcoin.error.code, "bitcoin_no_estimate");
    assert.match(snapshot.sources.bitcoin.error.message, /no fee estimate/);
  }
});

test("DataHub validates its fee target before creating clients", () => {
  assert.throws(() => new DataHub({ feeBlocks: 0 }), /positive integer/);
});
