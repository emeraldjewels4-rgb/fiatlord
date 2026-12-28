import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import {
  BtcDesk,
  MockBtcWatcher,
  OPERATOR_SECRET_ENV,
  readOperatorSecret,
  signPayoutAuthorization,
} from "../src/btc-desk.ts";
import type { BtcPaymentObservation, PayoutInstruction, PayoutNightowl } from "../src/btc-desk.ts";
import { generateKeyPair } from "../src/crypto.ts";
import { ChainError } from "../src/errors.ts";
import { UNIT } from "../src/units.ts";
import { tempDir } from "./helpers.ts";

const PRICE_SATS_PER_NIGHTOWL = 100_000n;
const MAX_SATS = 150_000;
const START = 1_700_000_000_000;

interface SetupOptions {
  operatorSecret?: string;
  watcher?: MockBtcWatcher;
  payout?: PayoutNightowl;
  maxSatsPerOrder?: number;
  now?: () => number;
  statePath?: string;
  newBtcAddress?: () => string;
}

function setup(options: SetupOptions = {}) {
  const operatorSecret = options.operatorSecret ?? randomBytes(32).toString("hex");
  const watcher = options.watcher ?? new MockBtcWatcher();
  let now = START;
  let nextOrder = 0;
  let nextAddress = 0;
  const calls: PayoutInstruction[] = [];
  const desk = new BtcDesk({
    operatorSecret,
    priceSatsPerNightowl: PRICE_SATS_PER_NIGHTOWL,
    maxSatsPerOrder: options.maxSatsPerOrder ?? MAX_SATS,
    watcher,
    now: options.now ?? (() => now),
    newOrderId: () => `order-${++nextOrder}`,
    newBtcAddress: options.newBtcAddress ?? (() => `mockbtc1qtest${++nextAddress}`),
    statePath: options.statePath,
    // These tests use static payout signatures; fresh auth is the default.
    allowLegacyAuthForTests: true,
    payout: async (instruction) => {
      calls.push(instruction);
      if (options.payout) return options.payout(instruction);
      return { txid: `nightowl-tx-${instruction.orderId}-${calls.length}` };
    },
  });
  const address = generateKeyPair().address;
  return {
    desk,
    watcher,
    operatorSecret,
    address,
    calls,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

function expectChainError(check: () => unknown, code: string, message: RegExp): void {
  assert.throws(check, (error: unknown) => {
    assert.ok(error instanceof ChainError);
    assert.equal(error.code, code);
    assert.match(error.message, message);
    return true;
  });
}

async function expectRejectedChainError(
  request: Promise<unknown>,
  code: string,
  message: RegExp,
): Promise<void> {
  await assert.rejects(request, (error: unknown) => {
    assert.ok(error instanceof ChainError);
    assert.equal(error.code, code);
    assert.match(error.message, message);
    return true;
  });
}

async function markPaid(
  env: ReturnType<typeof setup>,
  units = UNIT,
) {
  const order = env.desk.createOrder({ nightowlAddress: env.address, nightowlUnits: units });
  env.watcher.record({
    txid: `btc-${order.orderId}`,
    address: order.btcAddress,
    sats: order.sats,
    confirmations: order.requiredConfirmations,
  });
  const paid = await env.desk.checkPayment(order.orderId);
  assert.equal(paid.status, "paid");
  return paid;
}

test("creates a quote with exact sats, BIP21 and no operator secret", () => {
  const env = setup();
  const order = env.desk.createOrder({
    nightowlAddress: env.address,
    nightowlUnits: 150_000_000n, // 1.5 NIGHTOWL
  });

  assert.equal(order.orderId, "order-1");
  assert.equal(order.status, "awaiting_payment");
  assert.equal(order.nightowlUnits, "150000000");
  assert.equal(order.sats, 150_000);
  assert.equal(order.amountBtc, "0.00150000");
  assert.equal(order.btcAddress, "mockbtc1qtest1");
  assert.equal(order.bip21, "bitcoin:mockbtc1qtest1?amount=0.00150000");
  assert.equal(order.requiredConfirmations, 3);
  assert.equal(order.createdAt, START);
  assert.equal(order.expiresAt, START + 10 * 60 * 1000);
  assert.equal(JSON.stringify(order).includes(env.operatorSecret), false);
});

test("refuses bad addresses, bad units, dust orders and orders over the cap", () => {
  const env = setup();

  expectChainError(
    () => env.desk.createOrder({ nightowlAddress: "not-an-address", nightowlUnits: UNIT }),
    "bad_address",
    /invalid NIGHTOWL address/,
  );
  expectChainError(
    () => env.desk.createOrder({ nightowlAddress: env.address, nightowlUnits: 0n }),
    "bad_amount",
    /greater than zero/,
  );
  expectChainError(
    () => env.desk.createOrder({ nightowlAddress: env.address, nightowlUnits: "1.5" }),
    "bad_amount",
    /whole base units/,
  );
  expectChainError(
    () => env.desk.createOrder({ nightowlAddress: env.address, nightowlUnits: 1n }),
    "below_dust",
    /546 sat dust floor/,
  );
  expectChainError(
    () => env.desk.createOrder({ nightowlAddress: env.address, nightowlUnits: 2n * UNIT }),
    "over_limit",
    /exceeds the desk BTC limit/,
  );
});

test("waits for exact sats and the required confirmations", async () => {
  const env = setup();
  const order = env.desk.createOrder({ nightowlAddress: env.address, nightowlUnits: UNIT });

  assert.equal((await env.desk.checkPayment(order.orderId)).status, "awaiting_payment");

  env.watcher.record({
    txid: "btc-wrong-address",
    address: "mockbtc1qother",
    sats: order.sats,
    confirmations: 10,
  });
  assert.equal((await env.desk.checkPayment(order.orderId)).status, "awaiting_payment");

  env.watcher.record({
    txid: "btc-1",
    address: order.btcAddress,
    sats: order.sats,
    confirmations: 1,
  });
  const confirming = await env.desk.checkPayment(order.orderId);
  assert.equal(confirming.status, "confirming");
  assert.equal(confirming.confirmations, 1);
  assert.equal(confirming.btcTxid, "btc-1");

  env.watcher.setConfirmations("btc-1", order.requiredConfirmations);
  const paid = await env.desk.checkPayment(order.orderId);
  assert.equal(paid.status, "paid");
  assert.equal(paid.confirmations, order.requiredConfirmations);
  assert.equal(paid.btcTxid, "btc-1");
});

test("refuses to reuse one BTC address for two orders", () => {
  const address = "mockbtc1qsame";
  const env = setup({ newBtcAddress: () => address });
  const first = env.desk.createOrder({ nightowlAddress: env.address, nightowlUnits: UNIT });
  assert.equal(first.btcAddress, address);
  expectChainError(
    () => env.desk.createOrder({ nightowlAddress: env.address, nightowlUnits: UNIT }),
    "duplicate_btc_address",
    /already used by another order/,
  );
});

test("does not credit two orders from the same BTC transaction", async () => {
  const env = setup();
  const first = env.desk.createOrder({ nightowlAddress: env.address, nightowlUnits: UNIT });
  const second = env.desk.createOrder({ nightowlAddress: env.address, nightowlUnits: UNIT });
  assert.notEqual(first.btcAddress, second.btcAddress);
  for (const order of [first, second]) {
    env.watcher.record({
      txid: "btc-shared-txid",
      address: order.btcAddress,
      sats: order.sats,
      confirmations: 3,
    });
  }

  assert.equal((await env.desk.checkPayment(first.orderId)).status, "paid");
  const secondCheck = await env.desk.checkPayment(second.orderId);
  assert.equal(secondCheck.status, "review_required");
  assert.equal(secondCheck.btcTxid, null);
});

test("moves a paid order to review_required on a reorg and waits for reconfirmation", async () => {
  const env = setup();
  const paid = await markPaid(env);
  const txid = `btc-${paid.orderId}`;
  const auth = signPayoutAuthorization(env.operatorSecret, paid.orderId);

  env.watcher.setConfirmations(txid, paid.requiredConfirmations - 1);
  const dropped = await env.desk.checkPayment(paid.orderId);
  assert.equal(dropped.status, "review_required");
  assert.equal(dropped.confirmations, paid.requiredConfirmations - 1);
  assert.equal(dropped.btcTxid, txid);
  await expectRejectedChainError(env.desk.payout(paid.orderId, auth), "order_not_paid", /not paid/);
  assert.equal(env.calls.length, 0);

  env.watcher.setConfirmations(txid, 0);
  const unconfirmed = await env.desk.checkPayment(paid.orderId);
  assert.equal(unconfirmed.status, "review_required");
  assert.equal(unconfirmed.confirmations, 0);
  await expectRejectedChainError(env.desk.payout(paid.orderId, auth), "order_not_paid", /not paid/);
  assert.equal(env.calls.length, 0);

  env.watcher.setConfirmations(txid, paid.requiredConfirmations);
  const reconfirmed = await env.desk.checkPayment(paid.orderId);
  assert.equal(reconfirmed.status, "paid");
  assert.equal(reconfirmed.confirmations, paid.requiredConfirmations);
  const payout = await env.desk.payout(paid.orderId, auth);
  assert.equal(payout.status, "paid_out");
  assert.equal(env.calls.length, 1);
});

test("payout refreshes the payment so a reorg after the last status check blocks payout", async () => {
  const env = setup();
  const paid = await markPaid(env);
  const txid = `btc-${paid.orderId}`;
  const auth = signPayoutAuthorization(env.operatorSecret, paid.orderId);

  env.watcher.setConfirmations(txid, paid.requiredConfirmations - 1);
  await expectRejectedChainError(env.desk.payout(paid.orderId, auth), "order_not_paid", /not paid/);
  assert.equal(env.calls.length, 0);
  const refreshed = env.desk.getOrder(paid.orderId);
  assert.equal(refreshed.status, "review_required");
  assert.equal(refreshed.confirmations, paid.requiredConfirmations - 1);

  env.watcher.setConfirmations(txid, paid.requiredConfirmations);
  const payout = await env.desk.payout(paid.orderId, auth);
  assert.equal(payout.status, "paid_out");
  assert.equal(env.calls.length, 1);
});

test("keeps a reorg hold across a restart until the payment reconfirms", async () => {
  const directory = await tempDir();
  const statePath = join(directory, "reorg-orders.json");
  const secret = randomBytes(32).toString("hex");
  const first = setup({ operatorSecret: secret, statePath });
  const paid = await markPaid(first);
  const txid = `btc-${paid.orderId}`;

  first.watcher.setConfirmations(txid, 1);
  assert.equal((await first.desk.checkPayment(paid.orderId)).status, "review_required");

  const second = setup({ operatorSecret: secret, statePath });
  assert.equal(second.desk.getOrder(paid.orderId).status, "review_required");
  const auth = signPayoutAuthorization(secret, paid.orderId);
  await expectRejectedChainError(second.desk.payout(paid.orderId, auth), "order_not_paid", /not paid/);
  assert.equal(second.calls.length, 0);

  second.watcher.record({
    txid,
    address: paid.btcAddress,
    sats: paid.sats,
    confirmations: paid.requiredConfirmations,
  });
  const reconfirmed = await second.desk.checkPayment(paid.orderId);
  assert.equal(reconfirmed.status, "paid");
  const payout = await second.desk.payout(paid.orderId, auth);
  assert.equal(payout.status, "paid_out");
  assert.equal(second.calls.length, 1);
});

test("sends a wrong-amount payment to manual review and does not pay out", async () => {
  const env = setup();
  const order = env.desk.createOrder({ nightowlAddress: env.address, nightowlUnits: UNIT });
  env.watcher.record({
    txid: "btc-underpaid",
    address: order.btcAddress,
    sats: order.sats - 1,
    confirmations: 10,
  });

  const review = await env.desk.checkPayment(order.orderId);
  assert.equal(review.status, "review_required");
  assert.equal(env.calls.length, 0);

  const auth = signPayoutAuthorization(env.operatorSecret, order.orderId);
  await expectRejectedChainError(env.desk.payout(order.orderId, auth), "order_not_paid", /not paid/);
  assert.equal(env.calls.length, 0);
});

test("expires an unpaid quote and does not auto-credit a late payment", async () => {
  const env = setup();
  const order = env.desk.createOrder({ nightowlAddress: env.address, nightowlUnits: UNIT });
  env.advance(10 * 60 * 1000 + 1);

  assert.equal((await env.desk.checkPayment(order.orderId)).status, "expired");

  env.watcher.record({
    txid: "btc-late",
    address: order.btcAddress,
    sats: order.sats,
    confirmations: 10,
  });
  assert.equal((await env.desk.checkPayment(order.orderId)).status, "expired");
});

test("requires a valid operator signature before payout", async () => {
  const env = setup();
  const order = env.desk.createOrder({ nightowlAddress: env.address, nightowlUnits: UNIT });
  const auth = signPayoutAuthorization(env.operatorSecret, order.orderId);

  await expectRejectedChainError(env.desk.payout(order.orderId, auth), "order_not_paid", /not paid/);
  assert.equal(env.calls.length, 0);
  env.watcher.record({
    txid: "btc-operator-auth",
    address: order.btcAddress,
    sats: order.sats,
    confirmations: order.requiredConfirmations,
  });
  assert.equal((await env.desk.checkPayment(order.orderId)).status, "paid");

  await expectRejectedChainError(env.desk.payout(order.orderId, ""), "invalid_operator_authorization", /operator/);
  await expectRejectedChainError(
    env.desk.payout(order.orderId, signPayoutAuthorization(env.operatorSecret, "order-999")),
    "invalid_operator_authorization",
    /operator/,
  );
  await expectRejectedChainError(
    env.desk.payout(order.orderId, signPayoutAuthorization(randomBytes(32).toString("hex"), order.orderId)),
    "invalid_operator_authorization",
    /operator/,
  );
  assert.equal(env.calls.length, 0);
  assert.equal(env.desk.getOrder(order.orderId).status, "paid");

  const paid = await env.desk.payout(order.orderId, auth);
  assert.equal(paid.status, "paid_out");
  assert.equal(paid.alreadyPaid, false);
  assert.equal(env.calls.length, 1);
  assert.deepEqual(env.calls[0], {
    orderId: order.orderId,
    to: env.address,
    units: UNIT,
  });
});

test("pays once per order ID and returns the saved payout on retry", async () => {
  const env = setup();
  const paidOrder = await markPaid(env);
  const auth = signPayoutAuthorization(env.operatorSecret, paidOrder.orderId);

  const first = await env.desk.payout(paidOrder.orderId, auth);
  const second = await env.desk.payout(paidOrder.orderId, auth);
  const third = await env.desk.payout(paidOrder.orderId, auth);

  assert.equal(first.alreadyPaid, false);
  assert.equal(second.alreadyPaid, true);
  assert.equal(third.alreadyPaid, true);
  assert.equal(first.txid, `nightowl-tx-${paidOrder.orderId}-1`);
  assert.equal(second.txid, first.txid);
  assert.equal(third.txid, first.txid);
  assert.equal(env.calls.length, 1);
  assert.equal(env.desk.getOrder(paidOrder.orderId).status, "paid_out");
});

test("coalesces concurrent payout calls for the same order", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let payoutRuns = 0;
  const env = setup({
    payout: async (instruction) => {
      payoutRuns += 1;
      await gate;
      return { txid: `delayed-${instruction.orderId}` };
    },
  });
  const paidOrder = await markPaid(env);
  const auth = signPayoutAuthorization(env.operatorSecret, paidOrder.orderId);

  const first = env.desk.payout(paidOrder.orderId, auth);
  const second = env.desk.payout(paidOrder.orderId, auth);
  release();
  const [a, b] = await Promise.all([first, second]);

  assert.equal(payoutRuns, 1);
  assert.equal(env.calls.length, 1);
  assert.equal(a.alreadyPaid, false);
  assert.equal(b.alreadyPaid, true);
  assert.equal(a.txid, b.txid);
});

test("keeps an order retryable after a failed payout and idempotent after success", async () => {
  let attempts = 0;
  const env = setup({
    payout: async (instruction) => {
      attempts += 1;
      if (attempts === 1) throw new Error("treasury node unavailable");
      return { txid: `retry-${instruction.orderId}` };
    },
  });
  const paidOrder = await markPaid(env);
  const auth = signPayoutAuthorization(env.operatorSecret, paidOrder.orderId);

  await expectRejectedChainError(env.desk.payout(paidOrder.orderId, auth), "payout_failed", /payout failed/);
  assert.equal(env.desk.getOrder(paidOrder.orderId).status, "paid");
  assert.equal(env.calls.length, 1);

  const retried = await env.desk.payout(paidOrder.orderId, auth);
  assert.equal(retried.alreadyPaid, false);
  assert.equal(retried.txid, `retry-${paidOrder.orderId}`);
  assert.equal(env.calls.length, 2);

  const replay = await env.desk.payout(paidOrder.orderId, auth);
  assert.equal(replay.alreadyPaid, true);
  assert.equal(replay.txid, retried.txid);
  assert.equal(env.calls.length, 2);
});

test("loads the operator secret from the environment and refuses a missing or weak secret", () => {
  const secret = randomBytes(32).toString("hex");
  assert.equal(readOperatorSecret({ [OPERATOR_SECRET_ENV]: secret }), secret);

  expectChainError(() => readOperatorSecret({}), "missing_operator_secret", /NIGHTOWL_BTC_DESK_OPERATOR_SECRET/);
  expectChainError(
    () => readOperatorSecret({ [OPERATOR_SECRET_ENV]: "short" }),
    "weak_operator_secret",
    /at least 32 characters/,
  );
  expectChainError(() => setup({ operatorSecret: "short" }), "weak_operator_secret", /at least 32 characters/);
});

test("persists orders across a restart without keys so payout idempotency survives", async () => {
  const directory = await tempDir();
  const statePath = join(directory, "btc-desk-orders.json");
  const secret = randomBytes(32).toString("hex");
  const first = setup({ operatorSecret: secret, statePath });

  const paidOrder = await markPaid(first);
  const auth = signPayoutAuthorization(secret, paidOrder.orderId);
  const firstPayout = await first.desk.payout(paidOrder.orderId, auth);
  assert.equal(firstPayout.alreadyPaid, false);
  assert.equal(first.calls.length, 1);

  // A second order is confirmed but not paid out before the restart.
  const waitingOrder = await markPaid(first);
  assert.notEqual(waitingOrder.orderId, paidOrder.orderId);

  const storedText = await readFile(statePath, "utf8");
  assert.equal(storedText.includes(secret), false, "the operator secret must not be stored");
  assert.equal(storedText.includes(auth), false, "the payout signature must not be stored");
  const stored = JSON.parse(storedText) as {
    version: number;
    orders: Array<Record<string, unknown>>;
  };
  assert.equal(stored.version, 1);
  assert.equal(stored.orders.length, 2);
  const sensitive = /secret|authorization|signature|privatekey|mnemonic|passphrase/i;
  for (const order of stored.orders) {
    assert.equal(Object.keys(order).some((key) => sensitive.test(key)), false);
  }

  const second = setup({ operatorSecret: secret, statePath });
  const restoredPaid = second.desk.getOrder(paidOrder.orderId);
  assert.equal(restoredPaid.status, "paid_out");
  assert.equal(restoredPaid.payoutTxid, firstPayout.txid);
  const replay = await second.desk.payout(paidOrder.orderId, auth);
  assert.deepEqual(replay, { ...firstPayout, alreadyPaid: true });
  assert.equal(second.calls.length, 0, "the restarted desk must not pay the same order again");

  const restoredWaiting = second.desk.getOrder(waitingOrder.orderId);
  assert.equal(restoredWaiting.status, "paid");
  second.watcher.record({
    txid: `btc-${waitingOrder.orderId}`,
    address: waitingOrder.btcAddress,
    sats: waitingOrder.sats,
    confirmations: waitingOrder.requiredConfirmations,
  });
  const waitingAuth = signPayoutAuthorization(secret, waitingOrder.orderId);
  const resumed = await second.desk.payout(waitingOrder.orderId, waitingAuth);
  assert.equal(resumed.alreadyPaid, false);
  assert.equal(second.calls.length, 1);
  assert.equal((await second.desk.payout(waitingOrder.orderId, waitingAuth)).alreadyPaid, true);
  assert.equal(second.calls.length, 1);
});

test("MockBtcWatcher returns observations without sharing mutable state", async () => {
  const watcher = new MockBtcWatcher();
  const payment: BtcPaymentObservation = {
    txid: "tx-1",
    address: "mockbtc1qtest1",
    sats: 100_000,
    confirmations: 1,
  };
  watcher.record(payment);
  const seen = await watcher.observe(payment.address);
  assert.deepEqual(seen, payment);
  seen!.confirmations = 99;
  assert.equal((await watcher.observe(payment.address))?.confirmations, 1);
  assert.equal(await watcher.observe("mockbtc1qmissing"), null);
});
