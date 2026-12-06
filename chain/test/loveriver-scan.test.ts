import assert from "node:assert/strict";
import { test } from "node:test";
import type { HubSnapshot } from "../src/data-hub.ts";
import { scanLoveriverEntangle } from "../src/loveriver-scan.ts";

const SNAPSHOT: HubSnapshot = {
  asOf: "2026-12-03T00:00:00.000Z",
  sources: {
    bitcoin: {
      ok: true,
      latencyMs: 1,
      data: {
        tip: { height: 900000, hash: "00ff" },
        fees: { blocks: 2, btcPerKB: 0.00001, satPerVByte: 1 },
      },
    },
    bisq: { ok: true, latencyMs: 2, data: [] },
    p2pool: { ok: true, latencyMs: 3, data: { pool: "p2pool" } },
    ord: { ok: true, latencyMs: 4, data: { height: 900000 } },
    monero: { ok: true, latencyMs: 5, data: { height: 3000000 } },
    blink: { ok: true, latencyMs: 6, data: { price: 100000 } },
  },
};

const hub = { snapshot: async () => SNAPSHOT };

test("merges hub sources and optional Ordiscan subjects under one name", async () => {
  const calls: string[] = [];
  const ordiscan = {
    addressInscriptions: async (address: string, page?: number) => {
      calls.push(`inscriptions:${address}:${page}`);
      return [{ id: "i0" }] as never;
    },
    addressRunes: async (address: string) => {
      calls.push(`runes:${address}`);
      return [{ name: "UNCOMMON•GOODS" }] as never;
    },
    transaction: async (txid: string) => {
      calls.push(`tx:${txid}`);
      return { txid } as never;
    },
    inscription: async (id: string) => {
      calls.push(`inscription:${id}`);
      return { id } as never;
    },
    rune: async (name: string) => {
      calls.push(`rune:${name}`);
      return { name } as never;
    },
  };

  const scan = await scanLoveriverEntangle(
    { hub, ordiscan },
    {
      address: "bc1qexample",
      txid: "deadbeef",
      inscription: "abc",
      rune: "UNCOMMON•GOODS",
      page: 2,
    },
  );

  assert.equal(scan.scan, "loveriver-entangle");
  assert.equal(scan.version, 1);
  assert.deepEqual(scan.bitcoin, SNAPSHOT.sources.bitcoin);
  assert.deepEqual(scan.mining.p2pool, SNAPSHOT.sources.p2pool);
  assert.deepEqual(scan.indexer, SNAPSHOT.sources.ord);
  assert.deepEqual(scan.ordinals.address, { ok: true, data: [{ id: "i0" }] });
  assert.deepEqual(scan.ordinals.addressRunes, {
    ok: true,
    data: [{ name: "UNCOMMON•GOODS" }],
  });
  assert.deepEqual(scan.ordinals.transaction, { ok: true, data: { txid: "deadbeef" } });
  assert.deepEqual(scan.ordinals.inscription, { ok: true, data: { id: "abc" } });
  assert.deepEqual(calls, [
    "inscriptions:bc1qexample:2",
    "runes:bc1qexample",
    "tx:deadbeef",
    "inscription:abc",
    "rune:UNCOMMON•GOODS",
  ]);
});

test("keeps the hub readable when Ordiscan is not configured", async () => {
  const scan = await scanLoveriverEntangle({ hub }, { inscription: "abc" });

  assert.deepEqual(scan.ordinals.inscription, {
    ok: false,
    error: {
      code: "ordiscan_key_missing",
      message: "cannot read inscription: ORDISCAN_API_KEY is not set",
    },
  });
  assert.equal(scan.bitcoin.ok, true);
});

test("names one refused subject without hiding the others", async () => {
  const ordiscan = {
    addressInscriptions: async () => {
      throw new Error("Ordiscan rate limit reached");
    },
    addressRunes: async () => ({ ok: true }) as never,
    transaction: async () => ({ ok: true }) as never,
    inscription: async () => ({ ok: true }) as never,
    rune: async () => ({ ok: true }) as never,
  };

  const scan = await scanLoveriverEntangle(
    { hub, ordiscan },
    { address: "bc1qexample" },
  );

  assert.equal(scan.ordinals.address?.ok, false);
  assert.match(
    scan.ordinals.address?.ok === false ? scan.ordinals.address.error.message : "",
    /rate limit/,
  );
  assert.equal(scan.ordinals.addressRunes?.ok, true);
});
