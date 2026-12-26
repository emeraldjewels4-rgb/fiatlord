import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { BtcDesk } from "../src/btc-desk.ts";
import { createBitcoinPaymentWatcher } from "../src/bitcoin-payment-watcher.ts";
import { generateKeyPair } from "../src/crypto.ts";
import { ChainError } from "../src/errors.ts";
import { UNIT } from "../src/units.ts";

const ADDRESS = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";
const SCRIPTHASH = "9623df75239b5daa7f5f03042d325b51498c4bb7059c7748b17049bf96f73888";
const TXID = "a".repeat(64);
const WRONG_TXID = "b".repeat(64);
const TIP_HEADER = "00".repeat(80);

interface ElectrumCall {
  method: string;
  params: unknown[];
}

interface Utxo {
  tx_hash: string;
  tx_pos: number;
  height: number;
  value: number;
}

function fakeElectrum(
  handler: (method: string, params: unknown[]) => unknown,
): { calls: ElectrumCall[]; fetchImpl: typeof fetch } {
  const calls: ElectrumCall[] = [];
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      id?: number;
      method?: string;
      params?: unknown[];
    };
    const method = body.method ?? "";
    const params = body.params ?? [];
    calls.push({ method, params });
    const result = handler(method, params);
    return Response.json({ jsonrpc: "2.0", id: body.id ?? 1, result });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

function electrumHandler(
  getTipHeight: () => number,
  getUtxos: () => Utxo[],
): (method: string) => unknown {
  return (method: string) => {
    if (method === "blockchain.headers.subscribe") {
      return { height: getTipHeight(), hex: TIP_HEADER };
    }
    if (method === "blockchain.scripthash.listunspent") return getUtxos();
    throw new Error(`unexpected Electrum method ${method}`);
  };
}

test("watcher reads the exact address scripthash from Electrum and computes confirmations", async () => {
  const fake = fakeElectrum(
    electrumHandler(
      () => 100,
      () => [{ tx_hash: TXID, tx_pos: 0, height: 98, value: 100_000 }],
    ),
  );
  const watcher = createBitcoinPaymentWatcher(
    { BITCOIN_RPC_URL: "https://electrum.test" },
    { fetchImpl: fake.fetchImpl },
  );

  const payment = await watcher.observe(ADDRESS, 100_000);

  assert.deepEqual(payment, {
    txid: TXID,
    address: ADDRESS,
    sats: 100_000,
    confirmations: 3,
  });
  assert.deepEqual(fake.calls, [
    { method: "blockchain.headers.subscribe", params: [] },
    { method: "blockchain.scripthash.listunspent", params: [SCRIPTHASH] },
  ]);
  assert.equal(
    fake.calls.every((call) =>
      ["blockchain.headers.subscribe", "blockchain.scripthash.listunspent"].includes(call.method),
    ),
    true,
    "the watcher must only call read-only Electrum methods",
  );
});

test("watcher prefers the exact amount, returns a wrong amount for review, and returns null with no payment", async () => {
  let utxos: Utxo[] = [];
  const fake = fakeElectrum(electrumHandler(() => 100, () => utxos));
  const watcher = createBitcoinPaymentWatcher(
    { BITCOIN_RPC_URL: "https://electrum.test" },
    { fetchImpl: fake.fetchImpl },
  );

  utxos = [
    { tx_hash: WRONG_TXID, tx_pos: 0, height: 100, value: 99_999 },
    { tx_hash: TXID, tx_pos: 1, height: 98, value: 100_000 },
  ];
  assert.deepEqual(await watcher.observe(ADDRESS, 100_000), {
    txid: TXID,
    address: ADDRESS,
    sats: 100_000,
    confirmations: 3,
  });

  utxos = [{ tx_hash: WRONG_TXID, tx_pos: 0, height: 100, value: 99_999 }];
  assert.deepEqual(await watcher.observe(ADDRESS, 100_000), {
    txid: WRONG_TXID,
    address: ADDRESS,
    sats: 99_999,
    confirmations: 1,
  });

  utxos = [];
  assert.equal(await watcher.observe(ADDRESS, 100_000), null);
});

test("watcher gives zero confirmations to unconfirmed or future-height UTXOs", async () => {
  let tipHeight = 100;
  let utxos: Utxo[] = [{ tx_hash: TXID, tx_pos: 0, height: 0, value: 100_000 }];
  const fake = fakeElectrum(electrumHandler(() => tipHeight, () => utxos));
  const watcher = createBitcoinPaymentWatcher(
    { BITCOIN_RPC_URL: "https://electrum.test" },
    { fetchImpl: fake.fetchImpl },
  );

  assert.equal((await watcher.observe(ADDRESS, 100_000))?.confirmations, 0);

  utxos = [{ tx_hash: TXID, tx_pos: 0, height: 101, value: 100_000 }];
  assert.equal((await watcher.observe(ADDRESS, 100_000))?.confirmations, 0);

  tipHeight = 102;
  assert.equal((await watcher.observe(ADDRESS, 100_000))?.confirmations, 2);
});

test("watcher fails closed on bad addresses and malformed Electrum data", async () => {
  let utxos: Utxo[] = [{ tx_hash: "not-a-txid", tx_pos: 0, height: 98, value: 100_000 }];
  const fake = fakeElectrum(electrumHandler(() => 100, () => utxos));
  const watcher = createBitcoinPaymentWatcher(
    { BITCOIN_RPC_URL: "https://electrum.test" },
    { fetchImpl: fake.fetchImpl },
  );

  await assert.rejects(() => watcher.observe("not-an-address", 100_000), /invalid Bitcoin address/);
  await assert.rejects(
    () => watcher.observe("8b01df4e368ea28f8dc0423bcf7a4923e3a12d307c875e47a0cfbf90b5c39161", 100_000),
    /a Bitcoin address is required/,
  );
  assert.equal(fake.calls.length, 0, "bad input must fail before any read");

  await assert.rejects(
    () => watcher.observe(ADDRESS, 100_000),
    (error: unknown) => {
      assert.ok(error instanceof ChainError);
      assert.equal(error.code, "bitcoin_bad_response");
      assert.match(error.message, /invalid Bitcoin UTXO/);
      return true;
    },
  );

  utxos = [{ tx_hash: TXID, tx_pos: 0, height: 98, value: 100_000 }];
  await assert.rejects(() => watcher.observe(ADDRESS, 0), /expected amount/);
});

test("desk marks an order paid only after the exact amount and required confirmations", async () => {
  let tipHeight = 100;
  let utxos: Utxo[] = [{ tx_hash: TXID, tx_pos: 0, height: 99, value: 100_000 }];
  const fake = fakeElectrum(electrumHandler(() => tipHeight, () => utxos));
  const secret = randomBytes(32).toString("hex");
  const makeDesk = (orderId: string) =>
    new BtcDesk({
      operatorSecret: secret,
      priceSatsPerNightowl: 100_000n,
      maxSatsPerOrder: 150_000,
      minConfirmations: 3,
      watcher: createBitcoinPaymentWatcher(
        { BITCOIN_RPC_URL: "https://electrum.test" },
        { fetchImpl: fake.fetchImpl },
      ),
      payout: async () => ({ txid: "unused" }),
      newBtcAddress: () => ADDRESS,
      newOrderId: () => orderId,
    });

  const desk = makeDesk("order-1");
  const order = desk.createOrder({
    nightowlAddress: generateKeyPair().address,
    nightowlUnits: UNIT,
  });

  const confirming = await desk.checkPayment(order.orderId);
  assert.equal(confirming.status, "confirming");
  assert.equal(confirming.confirmations, 2);
  assert.equal(confirming.btcTxid, TXID);

  tipHeight = 101;
  const paid = await desk.checkPayment(order.orderId);
  assert.equal(paid.status, "paid");
  assert.equal(paid.confirmations, 3);
  assert.equal(paid.btcTxid, TXID);

  utxos = [{ tx_hash: WRONG_TXID, tx_pos: 0, height: 99, value: 99_999 }];
  const wrongDesk = makeDesk("order-2");
  const wrongOrder = wrongDesk.createOrder({
    nightowlAddress: generateKeyPair().address,
    nightowlUnits: UNIT,
  });
  assert.equal((await wrongDesk.checkPayment(wrongOrder.orderId)).status, "review_required");
});
