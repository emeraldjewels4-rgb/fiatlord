import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import {
  BtcDesk,
  MockBtcWatcher,
  signPayoutAuthorization,
} from "../src/btc-desk.ts";
import type {
  BtcPaymentObservation,
  BtcWatcher,
  PayoutInstruction,
  PayoutNightowl,
} from "../src/btc-desk.ts";
import { signOperatorRequest } from "../src/btc-desk-auth.ts";
import { startBtcDeskMonitor } from "../src/btc-desk-monitor.ts";
import type { MonitorEvent } from "../src/btc-desk-monitor.ts";
import { generateKeyPair } from "../src/crypto.ts";
import { ChainError } from "../src/errors.ts";
import { UNIT } from "../src/units.ts";
import { tempDir } from "./helpers.ts";

const PRICE = 100_000n;
const MAX_SATS = 150_000;
const START = 1_700_000_000_000;

function oldAuth(secret: string, orderId: string) {
  return { authorization: signPayoutAuthorization(secret, orderId), meta: {} };
}

function freshAuth(
  secret: string,
  action: "payout" | "review" | "pause" | "resume" | "report",
  orderId: string,
  nonce: string,
  timestamp = START,
) {
  return {
    authorization: signOperatorRequest(secret, action, orderId, timestamp, nonce),
    meta: { timestamp: String(timestamp), nonce },
  };
}

interface EnvOptions {
  operatorSecret?: string;
  previousOperatorSecrets?: string[];
  watcher?: BtcWatcher;
  payout?: PayoutNightowl;
  statePath?: string;
  auditPath?: string;
  payoutDelayMs?: number;
  pauseOnReorg?: boolean;
  treasuryBalance?: () => Promise<bigint>;
  latePaymentReview?: boolean;
  stateLock?: boolean;
  allowLegacyAuthForTests?: boolean;
  start?: number;
}

function makeEnv(options: EnvOptions = {}) {
  const secret = options.operatorSecret ?? randomBytes(32).toString("hex");
  const watcher = options.watcher ?? new MockBtcWatcher();
  let now = options.start ?? START;
  let nextOrder = 0;
  let nextAddress = 0;
  const calls: PayoutInstruction[] = [];
  const payout: PayoutNightowl = async (instruction, context) => {
    calls.push(instruction);
    if (options.payout) return options.payout(instruction, context);
    return { txid: `payout-${instruction.orderId}-${calls.length}` };
  };
  const desk = new BtcDesk({
    operatorSecret: secret,
    priceSatsPerNightowl: PRICE,
    maxSatsPerOrder: MAX_SATS,
    watcher,
    payout,
    now: () => now,
    newOrderId: () => `order-${++nextOrder}`,
    newBtcAddress: () => `mockbtc1qhard${++nextAddress}`,
    statePath: options.statePath,
    stateLock: options.stateLock,
    auditPath: options.auditPath,
    payoutDelayMs: options.payoutDelayMs,
    pauseOnReorg: options.pauseOnReorg,
    treasuryBalance: options.treasuryBalance,
    latePaymentReview: options.latePaymentReview,
    previousOperatorSecrets: options.previousOperatorSecrets,
    allowLegacyAuthForTests: options.allowLegacyAuthForTests ?? true,
  });
  const address = generateKeyPair().address;
  return {
    desk,
    watcher,
    secret,
    address,
    calls,
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

async function markPaid(env: ReturnType<typeof makeEnv>, mock: MockBtcWatcher) {
  const order = env.desk.createOrder({ nightowlAddress: env.address, nightowlUnits: UNIT });
  mock.record({
    txid: `btc-${order.orderId}`,
    address: order.btcAddress,
    sats: order.sats,
    confirmations: order.requiredConfirmations,
  });
  const paid = await env.desk.checkPayment(order.orderId);
  assert.equal(paid.status, "paid");
  return paid;
}

async function expectChainError(
  action: () => unknown | Promise<unknown>,
  code: string,
  message: RegExp,
): Promise<void> {
  await assert.rejects(
    async () => await action(),
    (error: unknown) => {
      assert.ok(error instanceof ChainError);
      assert.equal(error.code, code);
      assert.match(error.message, message);
      return true;
    },
  );
}

test("a pending payout attempt becomes a review hold and can be confirmed or retried", async () => {
  const directory = await tempDir();
  const statePath = join(directory, "orders.json");
  const auditPath = join(directory, "audit.jsonl");
  const env = makeEnv({ statePath, auditPath });
  const mock = env.watcher as MockBtcWatcher;
  const paid = await markPaid(env, mock);
  env.desk.close();

  const stored = JSON.parse(await readFile(statePath, "utf8")) as {
    orders: Array<Record<string, unknown>>;
  };
  const order = stored.orders.find((entry) => entry.orderId === paid.orderId)!;
  order.status = "paid";
  order.paidAt = START;
  order.payoutAttempt = {
    id: "crash-attempt-1",
    startedAt: START,
    status: "pending",
    txid: null,
  };
  await writeFile(statePath, `${JSON.stringify(stored, null, 2)}\n`);

  const secret = env.secret;
  const restarted = makeEnv({ operatorSecret: secret, statePath, auditPath, start: START });
  const recovered = restarted.desk.getOrder(paid.orderId);
  assert.equal(recovered.status, "review_required");
  assert.equal(recovered.payoutAttemptId, "crash-attempt-1");
  assert.equal(restarted.desk.readAuditEvents().some((event) => event.type === "payout_hold_recovered"), true);
  const legacy = oldAuth(secret, paid.orderId);
  await expectChainError(
    () => restarted.desk.payout(paid.orderId, legacy.authorization, legacy.meta),
    "order_not_paid",
    /not paid/,
  );
  assert.equal(restarted.calls.length, 0);

  const confirm = freshAuth(secret, "review", paid.orderId, "confirm-payout-1");
  const resolved = await restarted.desk.resolveReview(
    paid.orderId,
    confirm.authorization,
    { action: "confirm_payout", reason: "checked NIGHTOWL chain", txid: "nightowl-manual-tx" },
    confirm.meta,
  );
  assert.equal(resolved.status, "paid_out");
  assert.equal(resolved.payoutTxid, "nightowl-manual-tx");
  assert.equal(resolved.reviewResolution, "payout_confirmed");
  restarted.desk.close();

  // A second pending attempt can be released for a fresh payout.
  const secondPath = join(directory, "orders-retry.json");
  const secondEnv = makeEnv({ statePath: secondPath });
  const secondPaid = await markPaid(secondEnv, secondEnv.watcher as MockBtcWatcher);
  secondEnv.desk.close();
  const secondStored = JSON.parse(await readFile(secondPath, "utf8")) as {
    orders: Array<Record<string, unknown>>;
  };
  const secondOrder = secondStored.orders.find((entry) => entry.orderId === secondPaid.orderId)!;
  secondOrder.status = "paid";
  secondOrder.paidAt = START;
  secondOrder.payoutAttempt = {
    id: "crash-attempt-2",
    startedAt: START,
    status: "pending",
    txid: null,
  };
  await writeFile(secondPath, `${JSON.stringify(secondStored, null, 2)}\n`);
  const retryEnv = makeEnv({ operatorSecret: secondEnv.secret, statePath: secondPath, start: START, watcher: secondEnv.watcher });
  const retryAuth = freshAuth(secondEnv.secret, "review", secondPaid.orderId, "retry-payout-1");
  const retried = await retryEnv.desk.resolveReview(
    secondPaid.orderId,
    retryAuth.authorization,
    { action: "retry_payout", reason: "previous attempt failed before send" },
    retryAuth.meta,
  );
  assert.equal(retried.status, "paid");
  assert.equal(retried.reviewResolution, "payout_retried");
  const legacyRetry = oldAuth(secondEnv.secret, secondPaid.orderId);
  const paidOut = await retryEnv.desk.payout(secondPaid.orderId, legacyRetry.authorization, legacyRetry.meta);
  assert.equal(paidOut.status, "paid_out");
  assert.equal(retryEnv.calls.length, 1);
  retryEnv.desk.close();
});

test("a crash hold cannot be approved twice and clears on reject or refund", async () => {
  for (const action of ["reject", "refund"] as const) {
    const directory = await tempDir();
    const statePath = join(directory, `orders-${action}.json`);
    const env = makeEnv({ statePath });
    const mock = env.watcher as MockBtcWatcher;
    const paid = await markPaid(env, mock);
    env.desk.close();

    const stored = JSON.parse(await readFile(statePath, "utf8")) as {
      orders: Array<Record<string, unknown>>;
    };
    const order = stored.orders.find((entry) => entry.orderId === paid.orderId)!;
    order.status = "paid";
    order.paidAt = START;
    order.payoutAttempt = {
      id: `crash-${action}`,
      startedAt: START,
      status: "pending",
      txid: null,
    };
    await writeFile(statePath, `${JSON.stringify(stored, null, 2)}\n`);

    const secret = env.secret;
    const restarted = makeEnv({ operatorSecret: secret, statePath, start: START, watcher: env.watcher });
    const recovered = restarted.desk.getOrder(paid.orderId);
    assert.equal(recovered.status, "review_required");
    assert.equal(recovered.payoutAttemptStatus, "pending");

    // approve_payment must not re-arm an order that may already have been paid.
    const approve = freshAuth(secret, "review", paid.orderId, `approve-${action}`);
    await expectChainError(
      () =>
        restarted.desk.resolveReview(
          paid.orderId,
          approve.authorization,
          { action: "approve_payment", reason: "try to pay again" },
          approve.meta,
        ),
      "review_not_allowed",
      /pending payout/,
    );
    assert.equal(restarted.calls.length, 0);

    const auth = freshAuth(secret, "review", paid.orderId, `resolve-${action}`);
    const resolved = await restarted.desk.resolveReview(
      paid.orderId,
      auth.authorization,
      action === "refund"
        ? { action: "refund", reason: "refunded in BTC", txid: "btc-refund-crash" }
        : { action: "reject", reason: "not paying" },
      auth.meta,
    );
    assert.equal(resolved.status, "expired");
    assert.equal(resolved.payoutAttemptStatus, "failed");
    assert.equal(resolved.payoutAttemptStartedAt, START);

    // The cleared attempt must not trip the stale pending payout alert.
    const events: MonitorEvent[] = [];
    const monitor = startBtcDeskMonitor({
      desk: restarted.desk,
      intervalMs: 60_000,
      pendingPayoutAlertMs: 1,
      now: () => START + 600_000,
      onEvent: (event) => {
        events.push(event);
      },
    });
    try {
      await monitor.runOnce();
    } finally {
      monitor.stop();
      restarted.desk.close();
    }
    assert.equal(
      events.some((event) => event.type === "payout_attempt_pending_too_long"),
      false,
    );
  }
});

test("a failed pre-send state write releases the treasury reservation", async () => {
  const directory = await tempDir();
  const stateDir = join(directory, "state");
  const statePath = join(stateDir, "orders.json");
  const env = makeEnv({
    statePath,
    stateLock: false,
    treasuryBalance: async () => UNIT,
  });
  const mock = env.watcher as MockBtcWatcher;
  const first = await markPaid(env, mock);
  const second = await markPaid(env, mock);
  // Make the next state write fail before NIGHTOWL is sent.
  await rm(stateDir, { recursive: true, force: true });
  await writeFile(stateDir, "not a directory");
  for (const order of [first, second]) {
    const auth = oldAuth(env.secret, order.orderId);
    await expectChainError(
      () => env.desk.payout(order.orderId, auth.authorization, auth.meta),
      "state_write_failed",
      /cannot write BTC desk state/,
    );
  }
  assert.equal(env.calls.length, 0, "NIGHTOWL must not be sent when the pending attempt is not saved");
  env.desk.close();
});

test("manual review can refund or approve a wrong-amount order", async () => {
  const env = makeEnv();
  const mock = env.watcher as MockBtcWatcher;
  const refundOrder = env.desk.createOrder({ nightowlAddress: env.address, nightowlUnits: UNIT });
  mock.record({
    txid: "btc-under-1",
    address: refundOrder.btcAddress,
    sats: refundOrder.sats - 1,
    confirmations: 5,
  });
  assert.equal((await env.desk.checkPayment(refundOrder.orderId)).status, "review_required");
  const refundAuth = freshAuth(env.secret, "review", refundOrder.orderId, "refund-nonce-1");
  const refunded = await env.desk.resolveReview(
    refundOrder.orderId,
    refundAuth.authorization,
    { action: "refund", reason: "buyer underpaid", txid: "btc-refund-1" },
    refundAuth.meta,
  );
  assert.equal(refunded.status, "expired");
  assert.equal(refunded.refundTxid, "btc-refund-1");
  assert.equal(refunded.reviewResolution, "refunded");
  const blocked = oldAuth(env.secret, refundOrder.orderId);
  await expectChainError(
    () => env.desk.payout(refundOrder.orderId, blocked.authorization, blocked.meta),
    "order_not_paid",
    /not paid/,
  );

  const approveOrder = env.desk.createOrder({ nightowlAddress: env.address, nightowlUnits: UNIT });
  mock.record({
    txid: "btc-over-1",
    address: approveOrder.btcAddress,
    sats: approveOrder.sats + 1,
    confirmations: 5,
  });
  assert.equal((await env.desk.checkPayment(approveOrder.orderId)).status, "review_required");
  const approveAuth = freshAuth(env.secret, "review", approveOrder.orderId, "approve-nonce-1");
  await expectChainError(
    () =>
      env.desk.resolveReview(
        approveOrder.orderId,
        approveAuth.authorization,
        { action: "approve_payment", reason: "manual match" },
        approveAuth.meta,
      ),
    "bad_request",
    /transaction id/,
  );
  const approveAuth2 = freshAuth(env.secret, "review", approveOrder.orderId, "approve-nonce-2");
  const approved = await env.desk.resolveReview(
    approveOrder.orderId,
    approveAuth2.authorization,
    { action: "approve_payment", reason: "operator checked payment", txid: "btc-manual-1" },
    approveAuth2.meta,
  );
  assert.equal(approved.status, "paid");
  assert.equal(approved.reviewResolution, "approved");
  const rechecked = await env.desk.checkPayment(approveOrder.orderId);
  assert.equal(rechecked.status, "paid", "a manual approval keeps the approved amount mismatch");
  const payoutAuth = oldAuth(env.secret, approveOrder.orderId);
  const payout = await env.desk.payout(approveOrder.orderId, payoutAuth.authorization, payoutAuth.meta);
  assert.equal(payout.status, "paid_out");
  assert.equal(env.calls.length, 1);
});

test("payout delay and the pause control block NIGHTOWL until cleared", async () => {
  const env = makeEnv({ payoutDelayMs: 1_000 });
  const mock = env.watcher as MockBtcWatcher;
  const paid = await markPaid(env, mock);
  const legacy = oldAuth(env.secret, paid.orderId);
  await expectChainError(
    () => env.desk.payout(paid.orderId, legacy.authorization, legacy.meta),
    "payout_delay_active",
    /delay/,
  );
  env.advance(1_000);
  const payout = await env.desk.payout(paid.orderId, legacy.authorization, legacy.meta);
  assert.equal(payout.status, "paid_out");

  const pauseEnv = makeEnv();
  const pauseMock = pauseEnv.watcher as MockBtcWatcher;
  const order = await markPaid(pauseEnv, pauseMock);
  const pause = freshAuth(pauseEnv.secret, "pause", "payout-control", "pause-nonce-1");
  const paused = pauseEnv.desk.pausePayouts("maintenance window", pause.authorization, pause.meta);
  assert.equal(paused.paused, true);
  assert.equal(paused.reason, "maintenance window");
  assert.equal(pauseEnv.desk.getPayoutControl().paused, true);
  const orderAuth = oldAuth(pauseEnv.secret, order.orderId);
  await expectChainError(
    () => pauseEnv.desk.payout(order.orderId, orderAuth.authorization, orderAuth.meta),
    "payout_paused",
    /paused/,
  );
  const resume = freshAuth(pauseEnv.secret, "resume", "payout-control", "resume-nonce-1");
  assert.equal(pauseEnv.desk.resumePayouts(resume.authorization, resume.meta).paused, false);
  const resumed = await pauseEnv.desk.payout(order.orderId, orderAuth.authorization, orderAuth.meta);
  assert.equal(resumed.status, "paid_out");
});

test("pauseOnReorg pauses payouts automatically after a reorg hold", async () => {
  const env = makeEnv({ pauseOnReorg: true });
  const mock = env.watcher as MockBtcWatcher;
  const paid = await markPaid(env, mock);
  mock.setConfirmations(`btc-${paid.orderId}`, 1);
  assert.equal((await env.desk.checkPayment(paid.orderId)).status, "review_required");
  assert.equal(env.desk.getPayoutControl().paused, true);
  assert.match(env.desk.getPayoutControl().reason ?? "", /reorg hold/);
  mock.setConfirmations(`btc-${paid.orderId}`, paid.requiredConfirmations);
  assert.equal((await env.desk.checkPayment(paid.orderId)).status, "paid");
  const legacy = oldAuth(env.secret, paid.orderId);
  await expectChainError(
    () => env.desk.payout(paid.orderId, legacy.authorization, legacy.meta),
    "payout_paused",
    /reorg hold/,
  );
  const resume = freshAuth(env.secret, "resume", "payout-control", "resume-reorg-1");
  env.desk.resumePayouts(resume.authorization, resume.meta);
  assert.equal((await env.desk.payout(paid.orderId, legacy.authorization, legacy.meta)).status, "paid_out");
});

test("treasury balance is checked and reserved across concurrent payouts", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let balance = UNIT;
  const env = makeEnv({
    treasuryBalance: async () => balance,
    payout: async (instruction) => {
      await gate;
      balance -= instruction.units;
      return { txid: `treasury-${instruction.orderId}` };
    },
  });
  const mock = env.watcher as MockBtcWatcher;
  const first = await markPaid(env, mock);
  const second = await markPaid(env, mock);
  const firstAuth = oldAuth(env.secret, first.orderId);
  const secondAuth = oldAuth(env.secret, second.orderId);

  const firstRun = env.desk.payout(first.orderId, firstAuth.authorization, firstAuth.meta);
  const secondRun = env.desk.payout(second.orderId, secondAuth.authorization, secondAuth.meta);
  await expectChainError(() => secondRun, "treasury_balance_low", /treasury/);
  release();
  assert.equal((await firstRun).status, "paid_out");
  assert.equal(env.calls.length, 1);
  assert.equal(balance, 0n);
});

test("multi-UTXO payment exact sum is paid, partial and extra sums go to review", async () => {
  const observations: BtcPaymentObservation[] = [];
  const watcher: BtcWatcher = {
    async observe() {
      return observations[0] ?? null;
    },
    async observeAll() {
      return observations.map((entry) => ({ ...entry }));
    },
  };
  const env = makeEnv({ watcher });
  const order = env.desk.createOrder({ nightowlAddress: env.address, nightowlUnits: UNIT });
  observations.push(
    { txid: "split-a", address: order.btcAddress, sats: 40_000, confirmations: 4 },
    { txid: "split-b", address: order.btcAddress, sats: 60_000, confirmations: 3 },
  );
  const paid = await env.desk.checkPayment(order.orderId);
  assert.equal(paid.status, "paid");
  assert.equal(paid.confirmations, 3);
  assert.equal(paid.btcTxid, "split-a,split-b");

  const partial = env.desk.createOrder({ nightowlAddress: env.address, nightowlUnits: UNIT });
  observations.splice(0, observations.length,
    { txid: "partial-a", address: partial.btcAddress, sats: 40_000, confirmations: 5 },
  );
  assert.equal((await env.desk.checkPayment(partial.orderId)).status, "review_required");

  const extra = env.desk.createOrder({ nightowlAddress: env.address, nightowlUnits: UNIT });
  observations.splice(0, observations.length,
    { txid: "extra-a", address: extra.btcAddress, sats: 100_000, confirmations: 5 },
    { txid: "extra-b", address: extra.btcAddress, sats: 1, confirmations: 5 },
  );
  assert.equal((await env.desk.checkPayment(extra.orderId)).status, "review_required");
});

test("late payment review keeps an expired exact payment for the operator", async () => {
  const env = makeEnv({ latePaymentReview: true });
  const mock = env.watcher as MockBtcWatcher;
  const order = env.desk.createOrder({ nightowlAddress: env.address, nightowlUnits: UNIT });
  env.advance(10 * 60 * 1000 + 1);
  assert.equal((await env.desk.checkPayment(order.orderId)).status, "expired");
  mock.record({
    txid: "btc-late-1",
    address: order.btcAddress,
    sats: order.sats,
    confirmations: 4,
  });
  const late = await env.desk.checkPayment(order.orderId);
  assert.equal(late.status, "review_required");
  assert.equal(late.btcTxid, "btc-late-1");
  const auth = freshAuth(env.secret, "review", order.orderId, "late-approve-1", env.now());
  const approved = await env.desk.resolveReview(
    order.orderId,
    auth.authorization,
    { action: "approve_payment", reason: "late payment matched" },
    auth.meta,
  );
  assert.equal(approved.status, "paid");
  const payoutAuth = oldAuth(env.secret, order.orderId);
  assert.equal((await env.desk.payout(order.orderId, payoutAuth.authorization, payoutAuth.meta)).status, "paid_out");
});

test("a reorg after manual approval moves the order back to a review hold", async () => {
  const env = makeEnv({ latePaymentReview: true, pauseOnReorg: true });
  const mock = env.watcher as MockBtcWatcher;
  const order = env.desk.createOrder({ nightowlAddress: env.address, nightowlUnits: UNIT });
  env.advance(10 * 60 * 1000 + 1);
  assert.equal((await env.desk.checkPayment(order.orderId)).status, "expired");
  mock.record({
    txid: "btc-late-reorg-1",
    address: order.btcAddress,
    sats: order.sats,
    confirmations: 4,
  });
  assert.equal((await env.desk.checkPayment(order.orderId)).status, "review_required");

  const approve = freshAuth(env.secret, "review", order.orderId, "late-approve-reorg-1", env.now());
  const approved = await env.desk.resolveReview(
    order.orderId,
    approve.authorization,
    { action: "approve_payment", reason: "late payment matched" },
    approve.meta,
  );
  assert.equal(approved.status, "paid");
  assert.equal(approved.reviewResolution, "approved");

  // The approved order is still checked, so a reorg drops it back to review.
  mock.setConfirmations("btc-late-reorg-1", 1);
  const reorged = await env.desk.checkPayment(order.orderId);
  assert.equal(reorged.status, "review_required");
  assert.equal(reorged.reorgHold, true);
  assert.equal(reorged.confirmations, 1);
  assert.equal(reorged.paidAt, null);
  assert.equal(env.desk.getPayoutControl().paused, true);
  const legacy = oldAuth(env.secret, order.orderId);
  await expectChainError(
    () => env.desk.payout(order.orderId, legacy.authorization, legacy.meta),
    "payout_paused",
    /reorg hold/,
  );

  const resume = freshAuth(env.secret, "resume", "payout-control", "resume-late-reorg-1", env.now());
  env.desk.resumePayouts(resume.authorization, resume.meta);
  mock.setConfirmations("btc-late-reorg-1", order.requiredConfirmations);
  assert.equal((await env.desk.checkPayment(order.orderId)).status, "paid");
  assert.equal((await env.desk.payout(order.orderId, legacy.authorization, legacy.meta)).status, "paid_out");
});

test("fresh operator auth rejects legacy signatures, accepts rotation secrets and blocks replay", async () => {
  const oldSecret = randomBytes(32).toString("hex");
  const currentSecret = randomBytes(32).toString("hex");
  const env = makeEnv({
    operatorSecret: currentSecret,
    previousOperatorSecrets: [oldSecret],
    allowLegacyAuthForTests: false,
  });
  const mock = env.watcher as MockBtcWatcher;
  const first = await markPaid(env, mock);
  const legacy = oldAuth(currentSecret, first.orderId);
  await expectChainError(
    () => env.desk.payout(first.orderId, legacy.authorization, legacy.meta),
    "invalid_operator_authorization",
    /operator/,
  );
  const rotated = freshAuth(oldSecret, "payout", first.orderId, "rotation-nonce-1");
  const paid = await env.desk.payout(first.orderId, rotated.authorization, rotated.meta);
  assert.equal(paid.status, "paid_out");
  await expectChainError(
    () => env.desk.payout(first.orderId, rotated.authorization, rotated.meta),
    "invalid_operator_authorization",
    /operator/,
  );

  const second = await markPaid(env, mock);
  const current = freshAuth(currentSecret, "payout", second.orderId, "current-nonce-1");
  assert.equal((await env.desk.payout(second.orderId, current.authorization, current.meta)).status, "paid_out");
});

test("payout passes the saved attempt id to the payout adapter", async () => {
  let seenAttemptId: string | undefined;
  const env = makeEnv({
    payout: async (instruction, context) => {
      seenAttemptId = context?.attemptId;
      return { txid: `memo-${instruction.orderId}` };
    },
  });
  const paid = await markPaid(env, env.watcher as MockBtcWatcher);
  const auth = oldAuth(env.secret, paid.orderId);
  const result = await env.desk.payout(paid.orderId, auth.authorization, auth.meta);
  assert.equal(result.status, "paid_out");
  assert.ok(seenAttemptId !== undefined && seenAttemptId.length > 0);
  assert.equal(env.desk.getOrder(paid.orderId).payoutAttemptId, seenAttemptId);
});

test("audit log, backup file and reconciliation report capture the order trail", async () => {
  const directory = await tempDir();
  const statePath = join(directory, "orders.json");
  const auditPath = join(directory, "audit.jsonl");
  const env = makeEnv({ statePath, auditPath });
  const mock = env.watcher as MockBtcWatcher;
  const paid = await markPaid(env, mock);
  const legacy = oldAuth(env.secret, paid.orderId);
  await env.desk.payout(paid.orderId, legacy.authorization, legacy.meta);

  const refundOrder = env.desk.createOrder({ nightowlAddress: env.address, nightowlUnits: UNIT });
  mock.record({
    txid: "btc-refund-2",
    address: refundOrder.btcAddress,
    sats: 1,
    confirmations: 3,
  });
  assert.equal((await env.desk.checkPayment(refundOrder.orderId)).status, "review_required");
  const review = freshAuth(env.secret, "review", refundOrder.orderId, "reject-nonce-1");
  await env.desk.resolveReview(
    refundOrder.orderId,
    review.authorization,
    { action: "reject", reason: "not enough BTC" },
    review.meta,
  );

  const report = env.desk.reconciliationReport();
  assert.equal(report.orderCount, 2);
  assert.equal(report.statusCounts.paid_out, 1);
  assert.equal(report.statusCounts.expired, 1);
  assert.equal(report.satsPaidOut, 100_000);
  assert.equal(report.payouts, 1);
  assert.equal(report.nightowlUnitsPaidOut, UNIT.toString());
  assert.equal(report.reviewRequired, 0);
  assert.ok(report.events > 0);

  const auditText = await readFile(auditPath, "utf8");
  const events = env.desk.readAuditEvents();
  assert.ok(events.some((event) => event.type === "order_created"));
  assert.ok(events.some((event) => event.type === "payout_started"));
  assert.ok(events.some((event) => event.type === "payout_confirmed"));
  assert.ok(events.some((event) => event.type === "review_resolved"));
  assert.equal(auditText.includes(env.secret), false);
  assert.equal(auditText.includes(legacy.authorization), false);

  const stateText = await readFile(statePath, "utf8");
  assert.equal(stateText.includes(env.secret), false);
  await assert.doesNotReject(readFile(`${statePath}.bak`, "utf8"));
  env.desk.close();
});
