import assert from "node:assert/strict";
import { test } from "node:test";
import { electrumScripthash } from "../src/bitcoin-address.ts";
import { checkWatchOnlyAddress } from "../src/bitcoin-watch-only-smoke.ts";
import { createElectrumClient } from "../src/electrs.ts";
import { ChainError } from "../src/errors.ts";

const ZPUB =
  "zpub6rFR7y4Q2AijBEqTUquhVz398htDFrtymD9xYYfG1m4wAcvPhXNfE3EfH1r1ADqtfSdVCToUG868RvUUkgDKf31mGDtKsAYz2oz2AGutZYs";
const ADDRESS_1 = "bc1qnjg0jd8228aq7egyzacy8cys3knf9xvrerkf9g";
const SCRIPTHASH_1 = electrumScripthash(ADDRESS_1);
const TXID = "a".repeat(64);
const SECOND_TXID = "b".repeat(64);
const TIP_HEADER = "00".repeat(80);

interface Call {
  method: string;
  params: unknown[];
}

function fakeElectrum(handler: (method: string) => unknown): {
  calls: Call[];
  fetchImpl: typeof fetch;
} {
  const calls: Call[] = [];
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      id?: number;
      method?: string;
      params?: unknown[];
    };
    const method = body.method ?? "";
    calls.push({ method, params: body.params ?? [] });
    const result = handler(method);
    return Response.json({ jsonrpc: "2.0", id: body.id ?? 1, result });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

function tipAndUtxos(utxos: unknown): (method: string) => unknown {
  return (method) => {
    if (method === "blockchain.headers.subscribe") return { height: 100, hex: TIP_HEADER };
    if (method === "blockchain.scripthash.listunspent") return utxos;
    throw new Error(`unexpected Electrum method ${method}`);
  };
}

async function expectBadResponse(request: Promise<unknown>, message: RegExp): Promise<void> {
  await assert.rejects(request, (error: unknown) => {
    assert.ok(error instanceof ChainError);
    assert.equal(error.code, "bitcoin_bad_response");
    assert.match(error.message, message);
    return true;
  });
}

test("smoke check derives the address and scripthash and reads only tip and UTXOs", async () => {
  const fake = fakeElectrum(
    tipAndUtxos([
      { tx_hash: TXID, tx_pos: 0, height: 98, value: 100_000 },
      { tx_hash: SECOND_TXID, tx_pos: 1, height: 0, value: 5_000 },
    ]),
  );
  const client = createElectrumClient(
    { BITCOIN_RPC_URL: "https://electrum.test" },
    { fetchImpl: fake.fetchImpl },
  );

  const result = await checkWatchOnlyAddress({ xpub: ZPUB, index: 1, client });

  assert.deepEqual(result, {
    index: 1,
    address: ADDRESS_1,
    scripthash: SCRIPTHASH_1,
    tipHeight: 100,
    utxoCount: 2,
    confirmedSats: 100_000,
    unconfirmedSats: 5_000,
  });
  assert.deepEqual(fake.calls, [
    { method: "blockchain.headers.subscribe", params: [] },
    { method: "blockchain.scripthash.listunspent", params: [SCRIPTHASH_1] },
  ]);
  assert.equal(
    fake.calls.every((call) =>
      ["blockchain.headers.subscribe", "blockchain.scripthash.listunspent"].includes(call.method),
    ),
    true,
    "the smoke check must only call read-only Electrum methods",
  );
});

test("smoke check accepts an unused address with no UTXOs", async () => {
  const fake = fakeElectrum(tipAndUtxos([]));
  const client = createElectrumClient(
    { BITCOIN_RPC_URL: "https://electrum.test" },
    { fetchImpl: fake.fetchImpl },
  );

  const result = await checkWatchOnlyAddress({ xpub: ZPUB, index: 0, client });
  assert.equal(result.address, "bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu");
  assert.equal(result.utxoCount, 0);
  assert.equal(result.confirmedSats, 0);
  assert.equal(result.unconfirmedSats, 0);
});

test("smoke check fails closed on bad indexes, keys and Electrum data", async () => {
  let calls = 0;
  const client = {
    tip: async () => {
      calls += 1;
      return { height: 100 };
    },
    scripthashUtxos: async () => [],
  };

  await assert.rejects(
    () => checkWatchOnlyAddress({ xpub: ZPUB, index: -1, client }),
    (error: unknown) => {
      assert.ok(error instanceof ChainError);
      assert.equal(error.code, "bad_index");
      assert.match(error.message, /index must be 0-2147483647/);
      return true;
    },
  );
  await assert.rejects(
    () => checkWatchOnlyAddress({ xpub: ZPUB, index: 0x80000000, client }),
    (error: unknown) => {
      assert.ok(error instanceof ChainError);
      assert.equal(error.code, "bad_index");
      return true;
    },
  );
  await assert.rejects(
    () => checkWatchOnlyAddress({ xpub: "not-an-xpub", client }),
    (error: unknown) => {
      assert.ok(error instanceof ChainError);
      assert.equal(error.code, "bad_xpub");
      return true;
    },
  );
  assert.equal(calls, 0, "bad input must fail before any Electrum request");

  await expectBadResponse(
    checkWatchOnlyAddress({
      xpub: ZPUB,
      client: {
        tip: async () => ({ height: -1 }),
        scripthashUtxos: async () => [],
      },
    }),
    /invalid tip height/,
  );
  await expectBadResponse(
    checkWatchOnlyAddress({
      xpub: ZPUB,
      client: {
        tip: async () => ({ height: 100 }),
        scripthashUtxos: async () => ({}),
      },
    }),
    /invalid UTXO list/,
  );
  await expectBadResponse(
    checkWatchOnlyAddress({
      xpub: ZPUB,
      client: {
        tip: async () => ({ height: 100 }),
        scripthashUtxos: async () => [{ tx_hash: "not-a-txid", tx_pos: 0, height: 98, value: 1 }],
      },
    }),
    /invalid Bitcoin UTXO.*bad tx_hash/,
  );
  await expectBadResponse(
    checkWatchOnlyAddress({
      xpub: ZPUB,
      client: {
        tip: async () => ({ height: 100 }),
        scripthashUtxos: async () => [{ tx_hash: TXID, tx_pos: 0, height: 101, value: 1 }],
      },
    }),
    /above the tip/,
  );
});
