import assert from "node:assert/strict";
import { test } from "node:test";
import type { HubSnapshot } from "../src/data-hub.ts";
import { scanLoveriverEntangle } from "../src/loveriver-scan.ts";

const SNAPSHOT: HubSnapshot = {
  asOf: "2026-12-03T00:00:00.000Z",
  sources: {
    bisq: { ok: true, latencyMs: 2, data: [] },
    p2pool: { ok: true, latencyMs: 3, data: { pool: "p2pool" } },
    monero: { ok: true, latencyMs: 5, data: { height: 3000000 } },
    blink: { ok: true, latencyMs: 6, data: { price: 100000 } },
  },
};

const hub = { snapshot: async () => SNAPSHOT };

test("wraps every hub source under one scan name", async () => {
  const scan = await scanLoveriverEntangle({ hub });

  assert.equal(scan.scan, "loveriver-entangle");
  assert.equal(scan.version, 1);
  assert.equal(scan.asOf, SNAPSHOT.asOf);
  assert.deepEqual(scan.mining.p2pool, SNAPSHOT.sources.p2pool);
  assert.deepEqual(scan.mining.monero, SNAPSHOT.sources.monero);
  assert.deepEqual(scan.sources, SNAPSHOT.sources);
});

test("keeps a failed source readable without hiding the others", async () => {
  const failed: HubSnapshot = {
    asOf: SNAPSHOT.asOf,
    sources: {
      ...SNAPSHOT.sources,
      p2pool: {
        ok: false,
        error: { code: "p2pool_unreachable", message: "p2pool is offline" },
        latencyMs: 7,
      },
    },
  };
  const scan = await scanLoveriverEntangle({ hub: { snapshot: async () => failed } });

  assert.equal(scan.mining.p2pool.ok, false);
  assert.equal(scan.mining.monero.ok, true);
});
