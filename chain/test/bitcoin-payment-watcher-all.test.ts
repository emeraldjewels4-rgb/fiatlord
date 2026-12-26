import assert from "node:assert/strict";
import { test } from "node:test";
import { createBitcoinPaymentWatcher } from "../src/bitcoin-payment-watcher.ts";
import { ChainError } from "../src/errors.ts";

const ADDRESS = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";
const SCRIPTHASH = "9623df75239b5daa7f5f03042d325b51498c4bb7059c7748b17049bf96f73888";
const TXID_A = "a".repeat(64);
const TXID_B = "b".repeat(64);
const TXID_C = "c".repeat(64);
const TXID_D = "d".repeat(64);
const TIP_HEADER = "00".repeat(80);

interface Utxo {
  tx_hash: string;
  tx_pos: number;
  height: number;
  value: number;
}

function watcherFor(tipHeight: number, utxos: Utxo[], methods: string[] = []) {
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      id?: number;
      method?: string;
      params?: unknown[];
    };
    const method = body.method ?? "";
    methods.push(method);
    let result: unknown;
    if (method === "blockchain.headers.subscribe") {
      result = { height: tipHeight, hex: TIP_HEADER };
    } else if (method === "blockchain.scripthash.listunspent") {
      assert.deepEqual(body.params, [SCRIPTHASH]);
      result = utxos;
    } else {
      throw new Error(`unexpected Electrum method ${method}`);
    }
    return Response.json({ jsonrpc: "2.0", id: body.id ?? 1, result });
  }) as typeof fetch;
  return createBitcoinPaymentWatcher(
    { BITCOIN_RPC_URL: "https://electrum.test" },
    { fetchImpl },
  );
}

test("observeAll returns every UTXO for the exact address, best output first", async () => {
  const methods: string[] = [];
  const watcher = watcherFor(100, [
    { tx_hash: TXID_C, tx_pos: 2, height: 100, value: 10_000 },
    { tx_hash: TXID_B, tx_pos: 1, height: 98, value: 20_000 },
    { tx_hash: TXID_A, tx_pos: 1, height: 99, value: 30_000 },
    { tx_hash: TXID_D, tx_pos: 0, height: 0, value: 5_000 },
    { tx_hash: TXID_A, tx_pos: 0, height: 99, value: 40_000 },
  ], methods);

  const observations = await watcher.observeAll(ADDRESS);

  assert.deepEqual(observations, [
    { txid: TXID_B, address: ADDRESS, sats: 20_000, confirmations: 3 },
    { txid: TXID_A, address: ADDRESS, sats: 40_000, confirmations: 2 },
    { txid: TXID_A, address: ADDRESS, sats: 30_000, confirmations: 2 },
    { txid: TXID_C, address: ADDRESS, sats: 10_000, confirmations: 1 },
    { txid: TXID_D, address: ADDRESS, sats: 5_000, confirmations: 0 },
  ]);
  assert.deepEqual(methods, [
    "blockchain.headers.subscribe",
    "blockchain.scripthash.listunspent",
  ]);
});

test("observeAll gives zero confirmations to unconfirmed and future-height outputs", async () => {
  const watcher = watcherFor(100, [
    { tx_hash: TXID_B, tx_pos: 0, height: 0, value: 7_000 },
    { tx_hash: TXID_A, tx_pos: 0, height: 101, value: 8_000 },
    { tx_hash: TXID_C, tx_pos: 0, height: 100, value: 9_000 },
  ]);

  const observations = await watcher.observeAll(ADDRESS);

  assert.deepEqual(
    observations.map((entry) => [entry.txid, entry.confirmations]),
    [
      [TXID_C, 1],
      [TXID_A, 0],
      [TXID_B, 0],
    ],
  );
});

test("observeAll returns an empty list when the address has no UTXOs", async () => {
  const watcher = watcherFor(100, []);
  assert.deepEqual(await watcher.observeAll(ADDRESS), []);
});

test("observeAll fails closed on bad addresses and malformed data", async () => {
  const methods: string[] = [];
  const watcher = watcherFor(100, [{ tx_hash: "bad", tx_pos: 0, height: 99, value: 1 }], methods);

  await assert.rejects(
    () => watcher.observeAll("not-an-address"),
    (error: unknown) => {
      assert.ok(error instanceof ChainError);
      assert.match(error.message, /invalid Bitcoin address/);
      return true;
    },
  );
  await assert.rejects(
    () => watcher.observeAll("8b01df4e368ea28f8dc0423bcf7a4923e3a12d307c875e47a0cfbf90b5c39161"),
    /a Bitcoin address is required/,
  );

  await assert.rejects(
    () => watcher.observeAll(ADDRESS),
    (error: unknown) => {
      assert.ok(error instanceof ChainError);
      assert.equal(error.code, "bitcoin_bad_response");
      assert.match(error.message, /invalid Bitcoin UTXO/);
      return true;
    },
  );
  assert.deepEqual(methods, [
    "blockchain.headers.subscribe",
    "blockchain.scripthash.listunspent",
  ]);
});
