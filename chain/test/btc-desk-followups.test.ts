import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKeyPair } from "../src/crypto.ts";
import { UNIT } from "../src/units.ts";
import { ChainError } from "../src/errors.ts";
import { BtcDesk, MockBtcWatcher } from "../src/btc-desk.ts";
import type {
  BtcDeskOptions,
  BtcPaymentObservation,
  BtcWatcher,
} from "../src/btc-desk.ts";
import { OperatorAuth, signOperatorRequest } from "../src/btc-desk-auth.ts";
import { matchRefundTransaction } from "../src/btc-desk-tx-verify.ts";
import type {
  PayoutTxFacts,
  RefundTransactionLookup,
  RefundTxFacts,
} from "../src/btc-desk-tx-verify.ts";
import { startBtcDeskServer } from "../src/btc-desk-server.ts";
import { createBtcDeskOperatorClient } from "../src/btc-desk-operator.ts";

const START = 1_700_000_000_000;
const SECRET = "followup-operator-secret-000000000000000000000000";
const READ_ONLY_SECRET = "followup-readonly-secret-000000000000000000000000";
const PAYOUT_SECRET = "followup-payout-secret-00000000000000000000000000";
const APPROVER_SECRET = "followup-approver-secret-000000000000000000000000";
const BUYER_ADDRESS = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";
const OTHER_ADDRESS = "bc1qnjg0jd8228aq7egyzacy8cys3knf9xvrerkf9g";
const PAYMENT_TXID_1 = "a".repeat(64);
const PAYMENT_TXID_2 = "b".repeat(64);
const REFUND_TXID = "c".repeat(64);
const PAYOUT_TXID = "d".repeat(64);

class ArrayWatcher implements BtcWatcher {
  readonly observations = new Map<string, BtcPaymentObservation[]>();

  record(payment: BtcPaymentObservation): void {
    const list = this.observations.get(payment.address) ?? [];
    const index = list.findIndex((entry) => entry.txid === payment.txid);
    if (index === -1) list.push({ ...payment });
    else list[index] = { ...payment };
    this.observations.set(payment.address, list);
  }

  update(txid: string, patch: Partial<BtcPaymentObservation>): void {
    for (const [address, list] of this.observations) {
      this.observations.set(
        address,
        list.map((entry) => (entry.txid === txid ? { ...entry, ...patch } : entry)),
      );
    }
  }

  async observe(address: string, expectedSats?: number): Promise<BtcPaymentObservation | null> {
    const list = this.observations.get(address) ?? [];
    if (expectedSats !== undefined) {
      const exact = list.find((entry) => entry.sats === expectedSats);
      if (exact) return { ...exact };
    }
    if (list.length === 0) return null;
    if (list.length === 1) return { ...list[0]! };
    const txids = [...new Set(list.map((entry) => entry.txid))].join(",");
    return {
      txid: txids,
      address,
      sats: list.reduce((sum, entry) => sum + entry.sats, 0),
      confirmations: Math.min(...list.map((entry) => entry.confirmations)),
    };
  }

  async observeAll(address: string): Promise<BtcPaymentObservation[]> {
    return (this.observations.get(address) ?? []).map((entry) => ({ ...entry }));
  }
}

function auth(
  secret: string,
  action: Parameters<typeof signOperatorRequest>[1],
  target: string,
  nonce: string,
  at: number,
): { authorization: string; meta: { timestamp: string; nonce: string } } {
  return {
    authorization: signOperatorRequest(secret, action, target, at, nonce),
    meta: { timestamp: String(at), nonce },
  };
}

function approval(
  secret: string,
  orderId: string,
  nonce: string,
  at: number,
): {
  approvalSignature: string;
  approvalTimestamp: string;
  approvalNonce: string;
} {
  const approvalNonce = `${nonce}.approval`;
  return {
    approvalSignature: signOperatorRequest(secret, "approve", orderId, at, approvalNonce),
    approvalTimestamp: String(at),
    approvalNonce,
  };
}

async function expectChainError(
  fn: () => unknown,
  code: string,
  message?: RegExp,
): Promise<void> {
  try {
    await fn();
  } catch (error) {
    assert.ok(error instanceof ChainError, `expected ChainError, got ${String(error)}`);
    assert.equal(error.code, code);
    if (message !== undefined) assert.match(error.message, message);
    return;
  }
  assert.fail(`expected ChainError ${code}`);
}

function makeDesk(overrides: Partial<BtcDeskOptions> = {}): {
  desk: BtcDesk;
  watcher: ArrayWatcher;
  calls: string[];
  now: () => number;
  advance: (ms: number) => void;
} {
  let current = START;
  const watcher = new ArrayWatcher();
  const calls: string[] = [];
  const desk = new BtcDesk({
    operatorSecret: SECRET,
    priceSatsPerNightowl: 100_000n,
    maxSatsPerOrder: 1_000_000,
    watcher,
    payout: async (instruction) => {
      calls.push(instruction.orderId);
      return { txid: PAYOUT_TXID };
    },
    now: () => current,
    ...overrides,
  });
  return {
    desk,
    watcher,
    calls,
    now: () => current,
    advance(ms: number) {
      current += ms;
    },
  };
}

function payOrder(env: ReturnType<typeof makeDesk>, order: { orderId: string; btcAddress: string; sats: number }): void {
  env.watcher.record({
    txid: PAYMENT_TXID_1,
    address: order.btcAddress,
    sats: order.sats,
    confirmations: 3,
  });
}

test("signed operator price, caps and freshness control new quotes", async () => {
  const env = makeDesk({
    priceSatsPerNightowl: 200_000n,
    maxSatsPerOrder: 5_000_000,
    priceMaxAgeMs: 60_000,
  });
  try {
    const first = env.desk.createOrder({
      nightowlAddress: generateKeyPair().address,
      nightowlUnits: UNIT,
      buyerBtcRefundAddress: BUYER_ADDRESS,
    });
    assert.equal(first.sats, 200_000);
    env.advance(60_001);
    await expectChainError(
      () =>
        env.desk.createOrder({
          nightowlAddress: generateKeyPair().address,
          nightowlUnits: UNIT,
          buyerBtcRefundAddress: BUYER_ADDRESS,
        }),
      "price_stale",
    );
    const update = auth(SECRET, "price", "price-control", "price-nonce-1", env.now());
    const updated = env.desk.updatePrice("150000", update.authorization, update.meta);
    assert.equal(updated.satsPerNightowl, "150000");
    assert.equal(updated.stale, false);
    const second = env.desk.createOrder({
      nightowlAddress: generateKeyPair().address,
      nightowlUnits: UNIT,
      buyerBtcRefundAddress: BUYER_ADDRESS,
    });
    assert.equal(second.sats, 150_000);
    assert.equal(env.desk.getPrice().stale, false);
  } finally {
    env.desk.close();
  }
});

test("chain reconciliation detects balance mismatch, halts quotes and payouts, and clears on resume", async () => {
  const env = makeDesk();
  try {
    const order = env.desk.createOrder({
      nightowlAddress: generateKeyPair().address,
      nightowlUnits: UNIT,
      buyerBtcRefundAddress: BUYER_ADDRESS,
    });
    payOrder(env, order);
    assert.equal((await env.desk.checkPayment(order.orderId)).status, "paid");
    env.watcher.update(PAYMENT_TXID_1, { sats: order.sats - 1 });
    const failed = await env.desk.runReconciliation();
    assert.equal(failed.ok, false);
    assert.equal(failed.mismatches.length > 0, true);
    assert.equal(env.desk.getHealth().status, "degraded");
    await expectChainError(
      () =>
        env.desk.createOrder({
          nightowlAddress: generateKeyPair().address,
          nightowlUnits: UNIT,
          buyerBtcRefundAddress: BUYER_ADDRESS,
        }),
      "reconciliation_mismatch",
    );
    const payoutAuth = auth(SECRET, "payout", order.orderId, "recon-payout-1", env.now());
    await expectChainError(
      () => env.desk.payout(order.orderId, payoutAuth.authorization, payoutAuth.meta),
      "reconciliation_mismatch",
    );
    assert.equal(env.calls.length, 0);
    assert.equal(env.desk.getPayoutControl().paused, true);

    env.watcher.update(PAYMENT_TXID_1, { sats: order.sats });
    const recovered = await env.desk.runReconciliation();
    assert.equal(recovered.ok, true);
    assert.notEqual(env.desk.getPayoutControl().reason, null);
    const resume = auth(SECRET, "resume", "payout-control", "recon-resume-1", env.now());
    assert.equal(env.desk.resumePayouts(resume.authorization, resume.meta).paused, false);
    const after = env.desk.createOrder({
      nightowlAddress: generateKeyPair().address,
      nightowlUnits: UNIT,
      buyerBtcRefundAddress: BUYER_ADDRESS,
    });
    assert.equal(after.status, "awaiting_payment");
  } finally {
    env.desk.close();
  }
});

test("payout confirmation reconciliation moves a reorged payout back to a pending hold", async () => {
  let payoutFacts: PayoutTxFacts | null = null;
  const env = makeDesk({
    payoutTransactionLookup: {
      async getTransaction() {
        return payoutFacts;
      },
    },
  });
  try {
    const order = env.desk.createOrder({
      nightowlAddress: generateKeyPair().address,
      nightowlUnits: UNIT,
      buyerBtcRefundAddress: BUYER_ADDRESS,
    });
    payOrder(env, order);
    assert.equal((await env.desk.checkPayment(order.orderId)).status, "paid");
    const payoutAuth = auth(SECRET, "payout", order.orderId, "payout-reorg-1", env.now());
    assert.equal((await env.desk.payout(order.orderId, payoutAuth.authorization, payoutAuth.meta)).status, "paid_out");
    payoutFacts = {
      txid: PAYOUT_TXID,
      inChain: true,
      confirmations: 3,
      coin: null,
      from: null,
      to: order.nightowlAddress,
      amount: UNIT.toString(),
      memo: null,
    };
    assert.equal((await env.desk.runReconciliation()).ok, true);
    payoutFacts = { ...payoutFacts, confirmations: 0 };
    const reorged = await env.desk.runReconciliation();
    assert.equal(reorged.ok, false);
    assert.equal(reorged.payoutReorgs.length, 1);
    const held = env.desk.getOrder(order.orderId);
    assert.equal(held.status, "review_required");
    assert.equal(held.payoutTxid, null);
    assert.equal(held.payoutAttemptStatus, "pending");
    assert.equal(env.desk.listHolds()[0]?.orderId, order.orderId);
  } finally {
    env.desk.close();
  }
});

test("refund matching checks minimum buyer output, allowed outputs and split payments", () => {
  const orderAddress = OTHER_ADDRESS;
  const buyer = BUYER_ADDRESS;
  const facts: RefundTxFacts = {
    txid: REFUND_TXID,
    confirmations: 1,
    inputs: [
      { txid: PAYMENT_TXID_1, vout: 0, address: orderAddress, sats: 60_000n },
      { txid: PAYMENT_TXID_2, vout: 1, address: orderAddress, sats: 40_000n },
    ],
    outputs: [
      { address: buyer, sats: 95_000n },
      { address: orderAddress, sats: 4_000n },
    ],
  };
  const expected = {
    txid: REFUND_TXID,
    paymentTxid: `${PAYMENT_TXID_1},${PAYMENT_TXID_2}`,
    paymentAddress: orderAddress,
    paymentSats: 100_000n,
    orderBtcAddress: orderAddress,
    buyerRefundAddress: buyer,
    maxRefundFeeSats: 10_000,
  };
  assert.deepEqual(matchRefundTransaction(facts, expected), { ok: true, confirmations: 1 });
  const low = matchRefundTransaction(
    { ...facts, outputs: [{ address: buyer, sats: 1n }, { address: orderAddress, sats: 98_999n }] },
    expected,
  );
  assert.equal(low.ok, false);
  if (!low.ok) assert.equal(low.reason, "wrong_refund_output");
  const extra = matchRefundTransaction(
    {
      ...facts,
      outputs: [
        { address: buyer, sats: 95_000n },
        { address: "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq", sats: 4_000n },
      ],
    },
    expected,
  );
  assert.equal(extra.ok, false);
  if (!extra.ok) assert.equal(extra.reason, "wrong_refund_output");
  const missingInput = matchRefundTransaction(
    { ...facts, inputs: [facts.inputs[0]!] },
    expected,
  );
  assert.equal(missingInput.ok, false);
  if (!missingInput.ok) assert.equal(missingInput.reason, "wrong_payment_input");
});

test("split payment refund is accepted and settles the order", async () => {
  const lookupFacts: RefundTxFacts = {
    txid: REFUND_TXID,
    confirmations: 2,
    inputs: [
      { txid: PAYMENT_TXID_1, vout: 0, address: "", sats: 60_000n },
      { txid: PAYMENT_TXID_2, vout: 0, address: "", sats: 40_000n },
    ],
    outputs: [{ address: BUYER_ADDRESS, sats: 99_000n }],
  };
  const lookup: RefundTransactionLookup = {
    async getTransaction() {
      return lookupFacts;
    },
  };
  const env = makeDesk({ refundTransactionLookup: lookup });
  try {
    const order = env.desk.createOrder({
      nightowlAddress: generateKeyPair().address,
      nightowlUnits: UNIT,
      buyerBtcRefundAddress: BUYER_ADDRESS,
    });
    env.watcher.record({
      txid: PAYMENT_TXID_1,
      address: order.btcAddress,
      sats: 60_000,
      confirmations: 3,
    });
    env.watcher.record({
      txid: PAYMENT_TXID_2,
      address: order.btcAddress,
      sats: 40_000,
      confirmations: 3,
    });
    const paid = await env.desk.checkPayment(order.orderId);
    assert.equal(paid.status, "paid");
    assert.equal(paid.observedBtcTxid, `${PAYMENT_TXID_1},${PAYMENT_TXID_2}`);
    assert.equal(paid.observedSats, 100_000);
    lookupFacts.inputs[0]!.address = order.btcAddress;
    lookupFacts.inputs[1]!.address = order.btcAddress;
    const review = auth(SECRET, "review", order.orderId, "split-refund-1", env.now());
    const result = await env.desk.resolveReview(
      order.orderId,
      review.authorization,
      { action: "refund", reason: "split payment refund", txid: REFUND_TXID },
      review.meta,
    );
    assert.equal(result.status, "expired");
    assert.equal(result.reviewResolution, "refunded");
    assert.equal(result.refundTxid, REFUND_TXID);
  } finally {
    env.desk.close();
  }
});

test("treasury cache reserves open orders and rejects new quotes when short", async () => {
  const env = makeDesk({ treasuryBalance: async () => UNIT + UNIT / 2n });
  try {
    assert.equal((await env.desk.runReconciliation()).ok, true);
    const first = env.desk.createOrder({
      nightowlAddress: generateKeyPair().address,
      nightowlUnits: UNIT,
      buyerBtcRefundAddress: BUYER_ADDRESS,
    });
    assert.equal(first.nightowlUnits, UNIT.toString());
    await expectChainError(
      () =>
        env.desk.createOrder({
          nightowlAddress: generateKeyPair().address,
          nightowlUnits: UNIT,
          buyerBtcRefundAddress: BUYER_ADDRESS,
        }),
      "treasury_balance_low",
    );
  } finally {
    env.desk.close();
  }
});

test("audit write failure fails closed and blocks quotes and payouts", async () => {
  let failAudit = false;
  const auditLog = {
    record() {
      if (failAudit) throw new Error("audit disk full");
    },
    readEvents() {
      return [];
    },
    verify() {
      return { ok: true, events: 0, hashedEvents: 0, head: null };
    },
  } as unknown as NonNullable<BtcDeskOptions["auditLog"]>;
  const env = makeDesk({ auditLog });
  try {
    const first = env.desk.createOrder({
      nightowlAddress: generateKeyPair().address,
      nightowlUnits: UNIT,
      buyerBtcRefundAddress: BUYER_ADDRESS,
    });
    payOrder(env, first);
    assert.equal((await env.desk.checkPayment(first.orderId)).status, "paid");
    failAudit = true;
    await expectChainError(
      () =>
        env.desk.createOrder({
          nightowlAddress: generateKeyPair().address,
          nightowlUnits: UNIT,
          buyerBtcRefundAddress: BUYER_ADDRESS,
        }),
      "audit_failed",
    );
    const health = env.desk.getHealth();
    assert.equal(health.status, "degraded");
    assert.equal(health.auditWriteFailed, true);
    assert.equal(env.desk.listOrders().length, 1);
    const payoutAuth = auth(SECRET, "payout", first.orderId, "audit-payout-1", env.now());
    await expectChainError(
      () => env.desk.payout(first.orderId, payoutAuth.authorization, payoutAuth.meta),
      "audit_failed",
    );
    assert.equal(env.calls.length, 0);
  } finally {
    env.desk.close();
  }
});

test("buyer refund address is required and old orders without one cannot refund", async () => {
  const dir = mkdtempSync(join(tmpdir(), "btc-desk-required-refund-"));
  const statePath = join(dir, "orders.json");
  try {
    const oldDesk = new BtcDesk({
      operatorSecret: SECRET,
      priceSatsPerNightowl: 100_000n,
      maxSatsPerOrder: 1_000_000,
      watcher: new MockBtcWatcher(),
      payout: async () => ({ txid: PAYOUT_TXID }),
      statePath,
      now: () => START,
      quoteTtlMs: 1000,
    });
    const oldOrder = oldDesk.createOrder({
      nightowlAddress: generateKeyPair().address,
      nightowlUnits: UNIT,
    });
    oldDesk.close();

    const env = makeDesk({
      statePath,
      requireBuyerBtcRefundAddress: true,
    });
    try {
      env.advance(5000);
      assert.equal((await env.desk.checkPayment(oldOrder.orderId)).status, "expired");
      await expectChainError(
        () =>
          env.desk.createOrder({
            nightowlAddress: generateKeyPair().address,
            nightowlUnits: UNIT,
          }),
        "refund_address_required",
      );
      const created = env.desk.createOrder({
        nightowlAddress: generateKeyPair().address,
        nightowlUnits: UNIT,
        buyerBtcRefundAddress: BUYER_ADDRESS,
      });
      assert.equal(created.buyerBtcRefundAddress, BUYER_ADDRESS);
      const review = auth(SECRET, "review", oldOrder.orderId, "old-refund-1", env.now());
      await expectChainError(
        () =>
          env.desk.resolveReview(
            oldOrder.orderId,
            review.authorization,
            { action: "refund", reason: "no buyer address", txid: REFUND_TXID },
            review.meta,
          ),
        "refund_address_required",
      );
    } finally {
      env.desk.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("payment first seen before expiry can finish within the grace period", async () => {
  const env = makeDesk({ latePaymentGraceMs: 60_000 });
  try {
    const order = env.desk.createOrder({
      nightowlAddress: generateKeyPair().address,
      nightowlUnits: UNIT,
      buyerBtcRefundAddress: BUYER_ADDRESS,
    });
    env.watcher.record({
      txid: PAYMENT_TXID_1,
      address: order.btcAddress,
      sats: order.sats,
      confirmations: 0,
    });
    const seen = await env.desk.checkPayment(order.orderId);
    assert.equal(seen.status, "awaiting_payment");
    env.advance(10 * 60 * 1000 + 30_000);
    env.watcher.update(PAYMENT_TXID_1, { confirmations: 3 });
    const confirmed = await env.desk.checkPayment(order.orderId);
    assert.equal(confirmed.status, "paid");
  } finally {
    env.desk.close();
  }
});

test("operator roles and two-person approval gate large payouts and refunds", async () => {
  const authRoles = new OperatorAuth({
    secret: SECRET,
    readOnlySecret: READ_ONLY_SECRET,
    payoutSecret: PAYOUT_SECRET,
    approverSecret: APPROVER_SECRET,
    now: () => START,
  });
  try {
    const input = (nonce: string) => ({
      signature: signOperatorRequest(SECRET, "report", "holds", START, nonce),
      timestamp: String(START),
      nonce,
    });
    const readInput = (nonce: string) => ({
      signature: signOperatorRequest(READ_ONLY_SECRET, "report", "holds", START, nonce),
      timestamp: String(START),
      nonce,
    });
    const payoutInput = (nonce: string) => ({
      signature: signOperatorRequest(PAYOUT_SECRET, "payout", "order-1", START, nonce),
      timestamp: String(START),
      nonce,
    });
    assert.equal(authRoles.verify("report", "holds", input("role-admin-1")), true);
    assert.equal(authRoles.verify("report", "holds", readInput("role-read-1")), true);
    assert.equal(authRoles.verify("pause", "payout-control", readInput("role-read-2")), false);
    assert.equal(authRoles.verify("payout", "order-1", payoutInput("role-payout-1")), true);
    assert.equal(authRoles.verify("report", "holds", payoutInput("role-payout-2")), false);
    const approveInput = {
      signature: signOperatorRequest(APPROVER_SECRET, "approve", "order-1", START, "role-approve-1"),
      timestamp: String(START),
      nonce: "role-approve-1",
    };
    assert.equal(authRoles.verifyApproval("order-1", approveInput), true);
  } finally {
    authRoles.close();
  }

  const env = makeDesk({
    approverSecret: APPROVER_SECRET,
    dualApprovalNightowlUnits: UNIT,
    dualApprovalRefundSats: 50_000,
  });
  try {
    const order = env.desk.createOrder({
      nightowlAddress: generateKeyPair().address,
      nightowlUnits: UNIT,
      buyerBtcRefundAddress: BUYER_ADDRESS,
    });
    payOrder(env, order);
    assert.equal((await env.desk.checkPayment(order.orderId)).status, "paid");
    const payoutAuth = auth(SECRET, "payout", order.orderId, "dual-payout-1", env.now());
    await expectChainError(
      () => env.desk.payout(order.orderId, payoutAuth.authorization, payoutAuth.meta),
      "second_approval_required",
    );
    const wrongPayoutAuth = auth(SECRET, "payout", order.orderId, "dual-payout-2", env.now());
    const wrongApproval = auth(SECRET, "approve", order.orderId, "dual-wrong-1", env.now());
    await expectChainError(
      () =>
        env.desk.payout(order.orderId, wrongPayoutAuth.authorization, {
          ...wrongPayoutAuth.meta,
          approvalSignature: wrongApproval.authorization,
          approvalTimestamp: wrongApproval.meta.timestamp,
          approvalNonce: wrongApproval.meta.nonce,
        }),
      "invalid_second_approval",
    );
    const secondPayoutAuth = auth(SECRET, "payout", order.orderId, "dual-payout-3", env.now());
    const approved = await env.desk.payout(order.orderId, secondPayoutAuth.authorization, {
      ...secondPayoutAuth.meta,
      ...approval(APPROVER_SECRET, order.orderId, "dual-approve-3", env.now()),
    });
    assert.equal(approved.status, "paid_out");

    const refundOrder = env.desk.createOrder({
      nightowlAddress: generateKeyPair().address,
      nightowlUnits: UNIT,
      buyerBtcRefundAddress: BUYER_ADDRESS,
    });
    env.watcher.record({
      txid: PAYMENT_TXID_2,
      address: refundOrder.btcAddress,
      sats: refundOrder.sats - 1,
      confirmations: 3,
    });
    assert.equal((await env.desk.checkPayment(refundOrder.orderId)).status, "review_required");
    const refundAuth = auth(SECRET, "review", refundOrder.orderId, "dual-refund-1", env.now());
    await expectChainError(
      () =>
        env.desk.resolveReview(
          refundOrder.orderId,
          refundAuth.authorization,
          { action: "refund", reason: "buyer underpaid", txid: REFUND_TXID },
          refundAuth.meta,
        ),
      "second_approval_required",
    );
    const secondRefundAuth = auth(SECRET, "review", refundOrder.orderId, "dual-refund-2", env.now());
    const refunded = await env.desk.resolveReview(
      refundOrder.orderId,
      secondRefundAuth.authorization,
      { action: "refund", reason: "buyer underpaid", txid: REFUND_TXID },
      {
        ...secondRefundAuth.meta,
        ...approval(APPROVER_SECRET, refundOrder.orderId, "dual-approve-4", env.now()),
      },
    );
    assert.equal(refunded.status, "expired");
    assert.equal(refunded.reviewResolution, "refunded");
  } finally {
    env.desk.close();
  }
});

test("open-order caps, idempotent quotes, archive and state reload work", async () => {
  const dir = mkdtempSync(join(tmpdir(), "btc-desk-caps-"));
  const statePath = join(dir, "orders.json");
  try {
    const env = makeDesk({
      statePath,
      quoteTtlMs: 1000,
      maxOpenOrders: 2,
      maxOpenOrderSats: 150_000,
    });
    try {
      const first = env.desk.createOrder({
        nightowlAddress: generateKeyPair().address,
        nightowlUnits: UNIT,
        buyerBtcRefundAddress: BUYER_ADDRESS,
        idempotencyKey: "quote-key-1",
      });
      const retry = env.desk.createOrder({
        nightowlAddress: first.nightowlAddress,
        nightowlUnits: UNIT,
        buyerBtcRefundAddress: BUYER_ADDRESS,
        idempotencyKey: "quote-key-1",
      });
      assert.equal(retry.orderId, first.orderId);
      assert.equal(retry.btcAddress, first.btcAddress);
      await expectChainError(
        () =>
          env.desk.createOrder({
            nightowlAddress: first.nightowlAddress,
            nightowlUnits: UNIT * 2n,
            buyerBtcRefundAddress: BUYER_ADDRESS,
            idempotencyKey: "quote-key-1",
          }),
        "idempotency_conflict",
      );
      await expectChainError(
        () =>
          env.desk.createOrder({
            nightowlAddress: generateKeyPair().address,
            nightowlUnits: UNIT,
            buyerBtcRefundAddress: BUYER_ADDRESS,
          }),
        "order_limit_exceeded",
      );
      env.advance(2000);
      assert.equal((await env.desk.checkPayment(first.orderId)).status, "expired");
      const archiveAuth = auth(SECRET, "report", "order-archive", "archive-1", env.now());
      const archived = env.desk.archiveClosedOrders(
        archiveAuth.authorization,
        { before: env.now() },
        archiveAuth.meta,
      );
      assert.equal(archived.archived, 1);
      assert.equal(env.desk.listOrders().length, 0);
      assert.match(readFileSync(`${statePath}.archive.jsonl`, "utf8"), new RegExp(first.orderId));
      assert.equal(env.desk.findOrderIdByIdempotencyKey("quote-key-1"), null);
    } finally {
      env.desk.close();
    }

    const countDesk = makeDesk({ maxOpenOrders: 1 });
    try {
      countDesk.desk.createOrder({
        nightowlAddress: generateKeyPair().address,
        nightowlUnits: UNIT,
        buyerBtcRefundAddress: BUYER_ADDRESS,
      });
      await expectChainError(
        () =>
          countDesk.desk.createOrder({
            nightowlAddress: generateKeyPair().address,
            nightowlUnits: UNIT,
            buyerBtcRefundAddress: BUYER_ADDRESS,
          }),
        "order_limit_exceeded",
      );
    } finally {
      countDesk.desk.close();
    }

    const reopened = makeDesk({ statePath });
    try {
      const before = reopened.desk.listOrders().length;
      const reloaded = reopened.desk.createOrder({
        nightowlAddress: generateKeyPair().address,
        nightowlUnits: UNIT,
        buyerBtcRefundAddress: BUYER_ADDRESS,
        idempotencyKey: "quote-key-2",
      });
      assert.equal(reloaded.status, "awaiting_payment");
      assert.equal(reopened.desk.listOrders().length, before + 1);
    } finally {
      reopened.desk.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("HTTP routes expose status, price, idempotent quotes, per-client caps, reconciliation and archive", async () => {
  const dir = mkdtempSync(join(tmpdir(), "btc-desk-http-followup-"));
  const statePath = join(dir, "orders.json");
  let current = START;
  const watcher = new ArrayWatcher();
  const server = await startBtcDeskServer({
    host: "127.0.0.1",
    port: 0,
    env: { NIGHTOWL_BTC_DESK_OPERATOR_SECRET: SECRET },
    priceSatsPerNightowl: 100_000n,
    maxSatsPerOrder: 1_000_000,
    watcher,
    payout: async () => ({ txid: PAYOUT_TXID }),
    statePath,
    quoteTtlMs: 1000,
    maxOpenOrdersPerClient: 1,
    now: () => current,
    rateLimit: false,
  });
  const base = `http://127.0.0.1:${server.port}`;
  const now = () => current;
  const signedHeaders = (
    action: Parameters<typeof signOperatorRequest>[1],
    target: string,
    nonce: string,
  ): Record<string, string> => {
    const signed = auth(SECRET, action, target, nonce, now());
    return {
      "x-operator-signature": signed.authorization,
      "x-operator-timestamp": signed.meta.timestamp,
      "x-operator-nonce": signed.meta.nonce,
    };
  };
  try {
    const health = await fetch(`${base}/status`);
    assert.equal(health.status, 200);
    assert.equal(((await health.json()) as { status: string }).status, "ok");

    const quoteBody = JSON.stringify({
      nightowlAddress: generateKeyPair().address,
      nightowlUnits: UNIT.toString(),
      buyerBtcRefundAddress: BUYER_ADDRESS,
    });
    const quoteHeaders = { "content-type": "application/json", "idempotency-key": "http-key-1" };
    const quote1 = await fetch(`${base}/quote`, { method: "POST", headers: quoteHeaders, body: quoteBody });
    assert.equal(quote1.status, 200);
    const order = (await quote1.json()) as { orderId: string };
    const quoteRetry = await fetch(`${base}/quote`, { method: "POST", headers: quoteHeaders, body: quoteBody });
    assert.equal(quoteRetry.status, 200);
    assert.equal(((await quoteRetry.json()) as { orderId: string }).orderId, order.orderId);
    const limited = await fetch(`${base}/quote`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "http-key-2" },
      body: quoteBody,
    });
    assert.equal(limited.status, 409);
    assert.equal(((await limited.json()) as { code: string }).code, "order_limit_exceeded");

    const priceUpdate = await fetch(`${base}/price`, {
      method: "POST",
      headers: { "content-type": "application/json", ...signedHeaders("price", "price-control", "http-price-1") },
      body: JSON.stringify({ satsPerNightowl: "120000" }),
    });
    assert.equal(priceUpdate.status, 200);
    assert.equal(((await priceUpdate.json()) as { satsPerNightowl: string }).satsPerNightowl, "120000");
    assert.equal(((await (await fetch(`${base}/price`)).json()) as { satsPerNightowl: string }).satsPerNightowl, "120000");

    const recon = await fetch(`${base}/reconciliation/run`, {
      method: "POST",
      headers: signedHeaders("report", "reconciliation", "http-recon-1"),
    });
    assert.equal(recon.status, 200);
    assert.equal(((await recon.json()) as { ok: boolean }).ok, true);

    current += 2000;
    const expired = await fetch(`${base}/orders/${order.orderId}`);
    assert.equal(((await expired.json()) as { status: string }).status, "expired");
    const archive = await fetch(`${base}/orders/archive`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...signedHeaders("report", "order-archive", "http-archive-1"),
      },
      body: JSON.stringify({}),
    });
    assert.equal(archive.status, 200);
    assert.equal(((await archive.json()) as { archived: number }).archived, 1);
    assert.match(readFileSync(`${statePath}.archive.jsonl`, "utf8"), new RegExp(order.orderId));
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("per-client open-order cap persists across server restarts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "btc-desk-client-cap-restart-"));
  const statePath = join(dir, "orders.json");
  const current = START;
  const startServer = () =>
    startBtcDeskServer({
      host: "127.0.0.1",
      port: 0,
      env: { NIGHTOWL_BTC_DESK_OPERATOR_SECRET: SECRET },
      priceSatsPerNightowl: 100_000n,
      maxSatsPerOrder: 1_000_000,
      watcher: new ArrayWatcher(),
      payout: async () => ({ txid: PAYOUT_TXID }),
      statePath,
      maxOpenOrdersPerClient: 1,
      now: () => current,
      rateLimit: false,
    });
  const quoteBody = JSON.stringify({
    nightowlAddress: generateKeyPair().address,
    nightowlUnits: UNIT.toString(),
    buyerBtcRefundAddress: BUYER_ADDRESS,
  });
  let first: Awaited<ReturnType<typeof startServer>> | undefined;
  let second: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    first = await startServer();
    const firstQuote = await fetch(`http://127.0.0.1:${first.port}/quote`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "restart-key-1" },
      body: quoteBody,
    });
    assert.equal(firstQuote.status, 200);
    const firstOrder = (await firstQuote.json()) as { orderId: string };
    await first.stop();
    first = undefined;

    second = await startServer();
    const limitedQuote = await fetch(`http://127.0.0.1:${second.port}/quote`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "restart-key-2" },
      body: quoteBody,
    });
    assert.equal(limitedQuote.status, 409);
    assert.equal(((await limitedQuote.json()) as { code: string }).code, "order_limit_exceeded");
    assert.equal(second.desk.getOrder(firstOrder.orderId).status, "awaiting_payment");
    assert.equal(second.desk.listOrders().length, 1);
  } finally {
    await first?.stop();
    await second?.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("operator client second-approval headers gate a large HTTP payout", async () => {
  const dir = mkdtempSync(join(tmpdir(), "btc-desk-second-approval-http-"));
  const statePath = join(dir, "orders.json");
  const watcher = new ArrayWatcher();
  const payoutCalls: string[] = [];
  const server = await startBtcDeskServer({
    host: "127.0.0.1",
    port: 0,
    env: { NIGHTOWL_BTC_DESK_OPERATOR_SECRET: SECRET },
    priceSatsPerNightowl: 100_000n,
    maxSatsPerOrder: 1_000_000,
    watcher,
    payout: async (instruction) => {
      payoutCalls.push(instruction.orderId);
      return { txid: PAYOUT_TXID };
    },
    statePath,
    approverSecret: APPROVER_SECRET,
    dualApprovalNightowlUnits: UNIT,
    now: () => START,
    rateLimit: false,
  });
  const baseUrl = `http://127.0.0.1:${server.port}`;
  let nonceCounter = 0;
  const makeClient = (approverSecret?: string) => {
    return createBtcDeskOperatorClient({
      baseUrl,
      secret: SECRET,
      ...(approverSecret === undefined ? {} : { approverSecret }),
      now: () => START,
      nonce: () => `e2e-approval-nonce-${++nonceCounter}`,
    });
  };
  try {
    const quoteResponse = await fetch(`${baseUrl}/quote`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        nightowlAddress: generateKeyPair().address,
        nightowlUnits: UNIT.toString(),
        buyerBtcRefundAddress: BUYER_ADDRESS,
      }),
    });
    assert.equal(quoteResponse.status, 200);
    const order = (await quoteResponse.json()) as { orderId: string; btcAddress: string; sats: number };
    watcher.record({
      txid: PAYMENT_TXID_1,
      address: order.btcAddress,
      sats: order.sats,
      confirmations: 3,
    });
    const paidResponse = await fetch(`${baseUrl}/orders/${order.orderId}`);
    assert.equal(((await paidResponse.json()) as { status: string }).status, "paid");

    const missingApproval = makeClient();
    await expectChainError(() => missingApproval.payout(order.orderId), "second_approval_required");
    assert.equal(payoutCalls.length, 0);

    const wrongApproval = makeClient("wrong-approver-secret-000000000000000000000000");
    await expectChainError(() => wrongApproval.payout(order.orderId), "invalid_second_approval");
    assert.equal(payoutCalls.length, 0);
    assert.equal(server.desk.getOrder(order.orderId).status, "paid");

    const approvedClient = makeClient(APPROVER_SECRET);
    const result = await approvedClient.payout(order.orderId);
    assert.equal(result.status, "paid_out");
    assert.equal(result.txid, PAYOUT_TXID);
    assert.equal(payoutCalls.length, 1);
    assert.equal(server.desk.getOrder(order.orderId).status, "paid_out");
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("operator client second-approval headers gate a large HTTP refund", async () => {
  const dir = mkdtempSync(join(tmpdir(), "btc-desk-second-approval-refund-http-"));
  const statePath = join(dir, "orders.json");
  const watcher = new ArrayWatcher();
  const server = await startBtcDeskServer({
    host: "127.0.0.1",
    port: 0,
    env: { NIGHTOWL_BTC_DESK_OPERATOR_SECRET: SECRET },
    priceSatsPerNightowl: 100_000n,
    maxSatsPerOrder: 1_000_000,
    watcher,
    payout: async () => ({ txid: PAYOUT_TXID }),
    statePath,
    approverSecret: APPROVER_SECRET,
    dualApprovalRefundSats: 50_000,
    now: () => START,
    rateLimit: false,
  });
  const baseUrl = `http://127.0.0.1:${server.port}`;
  let nonceCounter = 0;
  const makeClient = (approverSecret?: string) => {
    return createBtcDeskOperatorClient({
      baseUrl,
      secret: SECRET,
      ...(approverSecret === undefined ? {} : { approverSecret }),
      now: () => START,
      nonce: () => `e2e-refund-approval-nonce-${++nonceCounter}`,
    });
  };
  try {
    const quoteResponse = await fetch(`${baseUrl}/quote`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        nightowlAddress: generateKeyPair().address,
        nightowlUnits: UNIT.toString(),
        buyerBtcRefundAddress: BUYER_ADDRESS,
      }),
    });
    assert.equal(quoteResponse.status, 200);
    const order = (await quoteResponse.json()) as { orderId: string; btcAddress: string; sats: number };
    watcher.record({
      txid: PAYMENT_TXID_2,
      address: order.btcAddress,
      sats: order.sats - 1,
      confirmations: 3,
    });
    const reviewResponse = await fetch(`${baseUrl}/orders/${order.orderId}`);
    assert.equal(((await reviewResponse.json()) as { status: string }).status, "review_required");

    const refundInput = { reason: "buyer underpaid", txid: REFUND_TXID };
    const missingApproval = makeClient();
    await expectChainError(
      () => missingApproval.refund(order.orderId, refundInput),
      "second_approval_required",
    );
    assert.equal(server.desk.getOrder(order.orderId).status, "review_required");

    const wrongApproval = makeClient("wrong-approver-secret-000000000000000000000000");
    await expectChainError(
      () => wrongApproval.refund(order.orderId, refundInput),
      "invalid_second_approval",
    );
    assert.equal(server.desk.getOrder(order.orderId).status, "review_required");
    assert.equal(server.desk.getOrder(order.orderId).reviewResolution, null);

    const approvedClient = makeClient(APPROVER_SECRET);
    const result = await approvedClient.refund(order.orderId, refundInput);
    assert.equal(result.status, "expired");
    assert.equal(result.reviewResolution, "refunded");
    assert.equal(result.refundTxid, REFUND_TXID);
    assert.equal(server.desk.getOrder(order.orderId).status, "expired");
    assert.equal(server.desk.getOrder(order.orderId).reviewResolution, "refunded");
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
