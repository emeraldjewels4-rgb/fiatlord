import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { OPERATOR_SECRET_ENV, signPayoutAuthorization } from "../src/btc-desk.ts";
import { MockBtcWatcher } from "../src/btc-desk.ts";
import type { PayoutInstruction } from "../src/btc-desk.ts";
import { startBtcDeskServer } from "../src/btc-desk-server.ts";
import { generateKeyPair } from "../src/crypto.ts";
import { electrumScripthash } from "../src/bitcoin-address.ts";
import { WatchOnlyAddressGenerator } from "../src/bitcoin-watch-only.ts";
import type { WatchOnlySmokeClient } from "../src/bitcoin-watch-only-smoke.ts";
import { ChainError } from "../src/errors.ts";
import { UNIT } from "../src/units.ts";
import { tempDir } from "./helpers.ts";

const PRICE_SATS_PER_NIGHTOWL = 100_000n;
const MAX_SATS = 150_000;
const WATCH_ONLY_ZPUB =
  "zpub6rFR7y4Q2AijBEqTUquhVz398htDFrtymD9xYYfG1m4wAcvPhXNfE3EfH1r1ADqtfSdVCToUG868RvUUkgDKf31mGDtKsAYz2oz2AGutZYs";
const WATCH_ONLY_ADDRESS_0 = "bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu";
const WATCH_ONLY_ADDRESS_1 = "bc1qnjg0jd8228aq7egyzacy8cys3knf9xvrerkf9g";

interface TestServerOptions {
  env?: NodeJS.ProcessEnv;
  payout?: (instruction: PayoutInstruction) => Promise<{ txid: string }>;
  secret?: string;
  statePath?: string;
  watchOnlyXpub?: string;
  newBtcAddress?: () => string;
  newOrderId?: () => string;
  smokeCheck?: boolean;
  smokeClient?: WatchOnlySmokeClient;
}

async function startTestServer(options: TestServerOptions = {}) {
  const secret = options.secret ?? randomBytes(32).toString("hex");
  const watcher = new MockBtcWatcher();
  const payouts: PayoutInstruction[] = [];
  let nextOrder = 0;
  let nextAddress = 0;
  const server = await startBtcDeskServer({
    host: "127.0.0.1",
    port: 0,
    env: options.env ?? { [OPERATOR_SECRET_ENV]: secret },
    priceSatsPerNightowl: PRICE_SATS_PER_NIGHTOWL,
    maxSatsPerOrder: MAX_SATS,
    minConfirmations: 3,
    watcher,
    payout: async (instruction) => {
      payouts.push(instruction);
      if (options.payout) return options.payout(instruction);
      return { txid: `payout-${instruction.orderId}` };
    },
    newOrderId: options.newOrderId ?? (() => `order-${++nextOrder}`),
    newBtcAddress:
      options.newBtcAddress ??
      (options.watchOnlyXpub === undefined
        ? () => `mockbtc1qhttp${++nextAddress}`
        : undefined),
    watchOnlyXpub: options.watchOnlyXpub,
    smokeCheck: options.smokeCheck,
    smokeClient: options.smokeClient,
    statePath: options.statePath,
    // These tests use static payout signatures; fresh auth is the default.
    allowLegacyAuthForTests: true,
  });
  return {
    server,
    base: `http://127.0.0.1:${server.port}`,
    secret,
    watcher,
    payouts,
    address: generateKeyPair().address,
  };
}

async function postJson(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

test("serves quote, status and operator-only HMAC payout over HTTP", async () => {
  const env = await startTestServer();

  try {
    const health = await fetch(`${env.base}/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: "ok" });

    const root = await fetch(`${env.base}/`);
    assert.equal(root.status, 200);
    const rootBody = (await root.json()) as {
      service: string;
      endpoints: Record<string, string>;
    };
    assert.equal(rootBody.service, "nightowl-btc-desk");
    assert.match(rootBody.endpoints["POST /quote"]!, /quote/i);
    assert.match(rootBody.endpoints["GET /orders/:orderId"]!, /status/i);
    assert.match(rootBody.endpoints["POST /orders/:orderId/payout"]!, /x-operator-signature/i);

    const quoteResponse = await postJson(`${env.base}/quote`, {
      nightowlAddress: env.address,
      nightowlUnits: UNIT.toString(),
    });
    assert.equal(quoteResponse.status, 200);
    assert.equal(quoteResponse.headers.get("cache-control"), "no-store");
    const quote = (await quoteResponse.json()) as {
      orderId: string;
      status: string;
      sats: number;
      amountBtc: string;
      btcAddress: string;
      bip21: string;
      nightowlUnits: string;
    };
    assert.equal(quote.orderId, "order-1");
    assert.equal(quote.status, "awaiting_payment");
    assert.equal(quote.nightowlUnits, UNIT.toString());
    assert.equal(quote.sats, 100_000);
    assert.equal(quote.amountBtc, "0.00100000");
    assert.equal(quote.btcAddress, "mockbtc1qhttp1");
    assert.equal(quote.bip21, "bitcoin:mockbtc1qhttp1?amount=0.00100000");
    assert.equal(JSON.stringify(quote).includes(env.secret), false);

    const unpaid = await fetch(`${env.base}/orders/order-1`);
    assert.equal(unpaid.status, 200);
    assert.equal(((await unpaid.json()) as { status: string }).status, "awaiting_payment");

    const auth = signPayoutAuthorization(env.secret, "order-1");
    const notPaid = await fetch(`${env.base}/orders/order-1/payout`, {
      method: "POST",
      headers: { "x-operator-signature": auth },
    });
    assert.equal(notPaid.status, 409);
    assert.deepEqual(await notPaid.json(), {
      error: "order order-1 is not paid",
      code: "order_not_paid",
    });
    assert.equal(env.payouts.length, 0);

    env.watcher.record({
      txid: "btc-http-1",
      address: quote.btcAddress,
      sats: quote.sats,
      confirmations: 2,
    });
    const confirming = await fetch(`${env.base}/orders/order-1`);
    assert.equal(confirming.status, 200);
    assert.equal(((await confirming.json()) as { status: string }).status, "confirming");

    env.watcher.setConfirmations("btc-http-1", 3);
    const paidResponse = await fetch(`${env.base}/orders/order-1`);
    assert.equal(paidResponse.status, 200);
    const paid = (await paidResponse.json()) as { status: string; btcTxid: string };
    assert.equal(paid.status, "paid");
    assert.equal(paid.btcTxid, "btc-http-1");

    const missingAuth = await fetch(`${env.base}/orders/order-1/payout`, { method: "POST" });
    assert.equal(missingAuth.status, 401);
    assert.equal(
      ((await missingAuth.json()) as { code: string }).code,
      "invalid_operator_authorization",
    );

    const wrongAuth = await fetch(`${env.base}/orders/order-1/payout`, {
      method: "POST",
      headers: { "x-operator-signature": signPayoutAuthorization(env.secret, "order-999") },
    });
    assert.equal(wrongAuth.status, 401);
    assert.equal(env.payouts.length, 0);

    const payoutResponse = await fetch(`${env.base}/orders/order-1/payout`, {
      method: "POST",
      headers: { "x-operator-signature": auth },
    });
    assert.equal(payoutResponse.status, 200);
    const payout = (await payoutResponse.json()) as {
      orderId: string;
      status: string;
      txid: string;
      alreadyPaid: boolean;
    };
    assert.deepEqual(payout, {
      orderId: "order-1",
      status: "paid_out",
      txid: "payout-order-1",
      alreadyPaid: false,
    });
    assert.equal(env.payouts.length, 1);
    assert.deepEqual(env.payouts[0], {
      orderId: "order-1",
      to: env.address,
      units: UNIT,
    });

    const replay = await fetch(`${env.base}/orders/order-1/payout`, {
      method: "POST",
      headers: { "x-operator-signature": auth },
    });
    assert.equal(replay.status, 200);
    assert.deepEqual(await replay.json(), {
      orderId: "order-1",
      status: "paid_out",
      txid: "payout-order-1",
      alreadyPaid: true,
    });
    assert.equal(env.payouts.length, 1);

    const finalStatus = await fetch(`${env.base}/orders/order-1`);
    assert.equal(finalStatus.status, 200);
    const finalBody = (await finalStatus.json()) as { status: string; payoutTxid: string };
    assert.equal(finalBody.status, "paid_out");
    assert.equal(finalBody.payoutTxid, "payout-order-1");
    assert.equal(JSON.stringify(finalBody).includes(env.secret), false);
  } finally {
    await env.server.stop();
  }
});

test("maps bad input, missing orders, wrong methods and payout failures to HTTP errors", async () => {
  const env = await startTestServer({
    payout: async () => {
      throw new Error("treasury unavailable");
    },
  });

  try {
    const badAddress = await postJson(`${env.base}/quote`, {
      nightowlAddress: "not-an-address",
      nightowlUnits: UNIT.toString(),
    });
    assert.equal(badAddress.status, 400);
    assert.equal(((await badAddress.json()) as { code: string }).code, "bad_address");

    const overLimit = await postJson(`${env.base}/quote`, {
      nightowlAddress: env.address,
      nightowlUnits: (2n * UNIT).toString(),
    });
    assert.equal(overLimit.status, 400);
    assert.equal(((await overLimit.json()) as { code: string }).code, "over_limit");

    const malformed = await fetch(`${env.base}/quote`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not json",
    });
    assert.equal(malformed.status, 400);
    assert.equal(((await malformed.json()) as { code: string }).code, "bad_request");

    const wrongMethod = await fetch(`${env.base}/quote`);
    assert.equal(wrongMethod.status, 405);
    assert.deepEqual(await wrongMethod.json(), {
      error: "method not allowed",
      code: "bad_request",
    });

    const missingOrder = await fetch(`${env.base}/orders/nope`);
    assert.equal(missingOrder.status, 404);
    assert.deepEqual(await missingOrder.json(), {
      error: 'order "nope" not found',
      code: "order_not_found",
    });

    const unknownPath = await fetch(`${env.base}/unknown`);
    assert.equal(unknownPath.status, 404);
    assert.equal(((await unknownPath.json()) as { code: string }).code, "not_found");

    const quote = (await (
      await postJson(`${env.base}/quote`, {
        nightowlAddress: env.address,
        nightowlUnits: UNIT.toString(),
      })
    ).json()) as { orderId: string; btcAddress: string; sats: number };
    env.watcher.record({
      txid: "btc-http-fail",
      address: quote.btcAddress,
      sats: quote.sats,
      confirmations: 3,
    });
    const paidBeforePayout = await fetch(`${env.base}/orders/${quote.orderId}`);
    assert.equal(((await paidBeforePayout.json()) as { status: string }).status, "paid");
    const auth = signPayoutAuthorization(env.secret, quote.orderId);
    const failed = await fetch(`${env.base}/orders/${quote.orderId}/payout`, {
      method: "POST",
      headers: { "x-operator-signature": auth },
    });
    assert.equal(failed.status, 502);
    assert.deepEqual(await failed.json(), {
      error: `NIGHTOWL payout failed for order ${quote.orderId}`,
      code: "payout_failed",
    });

    const stillPaid = await fetch(`${env.base}/orders/${quote.orderId}`);
    assert.equal(((await stillPaid.json()) as { status: string }).status, "paid");
  } finally {
    await env.server.stop();
  }
});

test("moves a paid order to review_required on a reorg and blocks payout until reconfirmed", async () => {
  const env = await startTestServer();
  try {
    const quoteResponse = await postJson(`${env.base}/quote`, {
      nightowlAddress: env.address,
      nightowlUnits: UNIT.toString(),
    });
    assert.equal(quoteResponse.status, 200);
    const quote = (await quoteResponse.json()) as {
      orderId: string;
      btcAddress: string;
      sats: number;
    };
    env.watcher.record({
      txid: "btc-reorg-1",
      address: quote.btcAddress,
      sats: quote.sats,
      confirmations: 3,
    });
    const paidResponse = await fetch(`${env.base}/orders/${quote.orderId}`);
    assert.equal(((await paidResponse.json()) as { status: string }).status, "paid");

    env.watcher.setConfirmations("btc-reorg-1", 1);
    const auth = signPayoutAuthorization(env.secret, quote.orderId);
    const blockedBeforeStatus = await fetch(`${env.base}/orders/${quote.orderId}/payout`, {
      method: "POST",
      headers: { "x-operator-signature": auth },
    });
    assert.equal(blockedBeforeStatus.status, 409);
    assert.deepEqual(await blockedBeforeStatus.json(), {
      error: `order ${quote.orderId} is not paid`,
      code: "order_not_paid",
    });
    assert.equal(env.payouts.length, 0);

    const reorgResponse = await fetch(`${env.base}/orders/${quote.orderId}`);
    const reorg = (await reorgResponse.json()) as { status: string; confirmations: number };
    assert.equal(reorg.status, "review_required");
    assert.equal(reorg.confirmations, 1);

    const blocked = await fetch(`${env.base}/orders/${quote.orderId}/payout`, {
      method: "POST",
      headers: { "x-operator-signature": auth },
    });
    assert.equal(blocked.status, 409);
    assert.deepEqual(await blocked.json(), {
      error: `order ${quote.orderId} is not paid`,
      code: "order_not_paid",
    });
    assert.equal(env.payouts.length, 0);

    env.watcher.setConfirmations("btc-reorg-1", 3);
    const reconfirmedResponse = await fetch(`${env.base}/orders/${quote.orderId}`);
    assert.equal(((await reconfirmedResponse.json()) as { status: string }).status, "paid");
    const payoutResponse = await fetch(`${env.base}/orders/${quote.orderId}/payout`, {
      method: "POST",
      headers: { "x-operator-signature": auth },
    });
    assert.equal(payoutResponse.status, 200);
    assert.equal(((await payoutResponse.json()) as { status: string }).status, "paid_out");
    assert.equal(env.payouts.length, 1);
  } finally {
    await env.server.stop();
  }
});

test("creates a fresh watch-only address per order and keeps it fresh across restarts", async () => {
  const directory = await tempDir();
  const statePath = join(directory, "orders.json");
  let nextOrder = 0;
  const newOrderId = () => `order-${++nextOrder}`;
  const first = await startTestServer({ watchOnlyXpub: WATCH_ONLY_ZPUB, statePath, newOrderId });

  try {
    const firstQuoteResponse = await postJson(`${first.base}/quote`, {
      nightowlAddress: first.address,
      nightowlUnits: UNIT.toString(),
    });
    assert.equal(firstQuoteResponse.status, 200);
    const firstQuote = (await firstQuoteResponse.json()) as { btcAddress: string };
    assert.equal(firstQuote.btcAddress, WATCH_ONLY_ADDRESS_0);

    const secondQuoteResponse = await postJson(`${first.base}/quote`, {
      nightowlAddress: first.address,
      nightowlUnits: UNIT.toString(),
    });
    assert.equal(secondQuoteResponse.status, 200);
    const secondQuote = (await secondQuoteResponse.json()) as { btcAddress: string };
    assert.equal(secondQuote.btcAddress, WATCH_ONLY_ADDRESS_1);
    assert.notEqual(firstQuote.btcAddress, secondQuote.btcAddress);
  } finally {
    await first.server.stop();
  }

  const expectedThird = new WatchOnlyAddressGenerator(WATCH_ONLY_ZPUB).addressAt(2);
  const second = await startTestServer({ watchOnlyXpub: WATCH_ONLY_ZPUB, statePath, newOrderId });
  try {
    const thirdQuoteResponse = await postJson(`${second.base}/quote`, {
      nightowlAddress: second.address,
      nightowlUnits: UNIT.toString(),
    });
    assert.equal(thirdQuoteResponse.status, 200);
    const thirdQuote = (await thirdQuoteResponse.json()) as { btcAddress: string };
    assert.equal(thirdQuote.btcAddress, expectedThird);
    assert.notEqual(thirdQuote.btcAddress, WATCH_ONLY_ADDRESS_0);
    assert.notEqual(thirdQuote.btcAddress, WATCH_ONLY_ADDRESS_1);
  } finally {
    await second.server.stop();
  }
});

test("runs the read-only smoke preflight before listening when enabled", async () => {
  const calls: string[] = [];
  const smokeClient: WatchOnlySmokeClient = {
    tip: async () => {
      calls.push("tip");
      return { height: 100 };
    },
    scripthashUtxos: async (scripthash) => {
      calls.push(`utxos:${scripthash}`);
      return [];
    },
  };
  const env = await startTestServer({
    watchOnlyXpub: WATCH_ONLY_ZPUB,
    smokeCheck: true,
    smokeClient,
  });
  try {
    const health = await fetch(`${env.base}/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(calls, ["tip", `utxos:${electrumScripthash(WATCH_ONLY_ADDRESS_0)}`]);
  } finally {
    await env.server.stop();
  }
});

test("refuses to start when the smoke preflight fails or has no xpub", async () => {
  const badData: WatchOnlySmokeClient = {
    tip: async () => ({ height: 100 }),
    scripthashUtxos: async () => ({}),
  };
  await assert.rejects(
    startTestServer({ watchOnlyXpub: WATCH_ONLY_ZPUB, smokeCheck: true, smokeClient: badData }),
    (error: unknown) => {
      assert.ok(error instanceof ChainError);
      assert.equal(error.code, "bitcoin_bad_response");
      assert.match(error.message, /invalid UTXO list/);
      return true;
    },
  );

  const unreachable: WatchOnlySmokeClient = {
    tip: async () => {
      throw new ChainError("Electrum endpoint is unreachable", "bitcoin_unreachable");
    },
    scripthashUtxos: async () => [],
  };
  await assert.rejects(
    startTestServer({ watchOnlyXpub: WATCH_ONLY_ZPUB, smokeCheck: true, smokeClient: unreachable }),
    (error: unknown) => {
      assert.ok(error instanceof ChainError);
      assert.equal(error.code, "bitcoin_unreachable");
      return true;
    },
  );

  await assert.rejects(
    startTestServer({ smokeCheck: true, smokeClient: badData }),
    (error: unknown) => {
      assert.ok(error instanceof ChainError);
      assert.equal(error.code, "bad_config");
      assert.match(error.message, /smokeCheck requires watchOnlyXpub/);
      return true;
    },
  );
});

test("refuses a fixed address that is already used by another order", async () => {
  const env = await startTestServer({ newBtcAddress: () => WATCH_ONLY_ADDRESS_0 });
  try {
    const first = await postJson(`${env.base}/quote`, {
      nightowlAddress: env.address,
      nightowlUnits: UNIT.toString(),
    });
    assert.equal(first.status, 200);
    const second = await postJson(`${env.base}/quote`, {
      nightowlAddress: env.address,
      nightowlUnits: UNIT.toString(),
    });
    assert.equal(second.status, 400);
    assert.deepEqual(await second.json(), {
      error: `BTC address \"${WATCH_ONLY_ADDRESS_0}\" is already used by another order`,
      code: "duplicate_btc_address",
    });
  } finally {
    await env.server.stop();
  }
});

test("payout idempotency survives an HTTP server restart without storing keys", async () => {
  const directory = await tempDir();
  const statePath = join(directory, "btc-desk-server-orders.json");
  const secret = randomBytes(32).toString("hex");
  const first = await startTestServer({ secret, statePath });
  const auth = signPayoutAuthorization(secret, "order-1");
  let firstPayoutTxid = "";

  try {
    const quoteResponse = await postJson(`${first.base}/quote`, {
      nightowlAddress: first.address,
      nightowlUnits: UNIT.toString(),
    });
    assert.equal(quoteResponse.status, 200);
    const quote = (await quoteResponse.json()) as {
      orderId: string;
      btcAddress: string;
      sats: number;
    };
    first.watcher.record({
      txid: "btc-restart-1",
      address: quote.btcAddress,
      sats: quote.sats,
      confirmations: 3,
    });
    const paidResponse = await fetch(`${first.base}/orders/${quote.orderId}`);
    assert.equal(((await paidResponse.json()) as { status: string }).status, "paid");

    const payoutResponse = await fetch(`${first.base}/orders/${quote.orderId}/payout`, {
      method: "POST",
      headers: { "x-operator-signature": auth },
    });
    assert.equal(payoutResponse.status, 200);
    const payout = (await payoutResponse.json()) as { txid: string; alreadyPaid: boolean };
    assert.equal(payout.alreadyPaid, false);
    assert.equal(first.payouts.length, 1);
    firstPayoutTxid = payout.txid;
  } finally {
    await first.server.stop();
  }

  const storedText = await readFile(statePath, "utf8");
  assert.equal(storedText.includes(secret), false);
  assert.equal(storedText.includes(auth), false);

  const second = await startTestServer({ secret, statePath });
  try {
    const replay = await fetch(`${second.base}/orders/order-1/payout`, {
      method: "POST",
      headers: { "x-operator-signature": auth },
    });
    assert.equal(replay.status, 200);
    assert.deepEqual(await replay.json(), {
      orderId: "order-1",
      status: "paid_out",
      txid: firstPayoutTxid,
      alreadyPaid: true,
    });
    assert.equal(second.payouts.length, 0, "a restarted server must not pay the order again");

    const status = await fetch(`${second.base}/orders/order-1`);
    assert.equal(status.status, 200);
    const body = (await status.json()) as { status: string; payoutTxid: string };
    assert.equal(body.status, "paid_out");
    assert.equal(body.payoutTxid, firstPayoutTxid);
  } finally {
    await second.server.stop();
  }
});

test("refuses to start unless the environment has a strong operator secret", async () => {
  const baseOptions = {
    host: "127.0.0.1",
    port: 0,
    priceSatsPerNightowl: PRICE_SATS_PER_NIGHTOWL,
    maxSatsPerOrder: MAX_SATS,
    watcher: new MockBtcWatcher(),
    payout: async () => ({ txid: "unused" }),
  };

  await assert.rejects(
    startBtcDeskServer({ ...baseOptions, env: {} }),
    (error: unknown) => {
      assert.ok(error instanceof ChainError);
      assert.equal(error.code, "missing_operator_secret");
      assert.match(error.message, /NIGHTOWL_BTC_DESK_OPERATOR_SECRET/);
      return true;
    },
  );
  await assert.rejects(
    startBtcDeskServer({ ...baseOptions, env: { [OPERATOR_SECRET_ENV]: "short" } }),
    (error: unknown) => {
      assert.ok(error instanceof ChainError);
      assert.equal(error.code, "weak_operator_secret");
      assert.match(error.message, /at least 32 characters/);
      return true;
    },
  );
});
