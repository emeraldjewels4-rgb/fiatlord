import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BtcDesk, MockBtcWatcher, OPERATOR_SECRET_ENV } from "../src/btc-desk.ts";
import type { BtcWatcher, PayoutNightowl } from "../src/btc-desk.ts";
import { signOperatorRequest } from "../src/btc-desk-auth.ts";
import type { OperatorAction } from "../src/btc-desk-auth.ts";
import { payoutAttemptMemo } from "../src/btc-desk-payout-memo.ts";
import { startBtcDeskServer } from "../src/btc-desk-server.ts";
import {
  createElectrumRefundTransactionLookup,
  createRpcPayoutTransactionLookup,
  matchPayoutTransaction,
  matchRefundTransaction,
} from "../src/btc-desk-tx-verify.ts";
import type {
  PayoutTransactionLookup,
  PayoutTxFacts,
  RefundTransactionLookup,
  RefundTxFacts,
} from "../src/btc-desk-tx-verify.ts";
import { generateKeyPair } from "../src/crypto.ts";
import { ChainError } from "../src/errors.ts";
import { UNIT } from "../src/units.ts";
import { tempDir } from "./helpers.ts";

const PRICE = 100_000n;
const MAX_SATS = 150_000;
const START = 1_700_000_000_000;
const BTC_TXID = "be".repeat(32);
const PAYOUT_TXID = "ab".repeat(32);
const REFUND_TXID = "cd".repeat(32);
const BTC_REFUND_ADDRESS = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";
const OTHER_BTC_ADDRESS = "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa";
const TESTNET_BTC_ADDRESS = "mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn";
const RAW_SCRIPTHASH = "8b01df4e368ea28f8dc0423bcf7a4923e3a12d307c875e47a0cfbf90b5c39161";

function auth(
  secret: string,
  action: OperatorAction,
  orderId: string,
  nonce: string,
  at = START,
) {
  return {
    authorization: signOperatorRequest(secret, action, orderId, at, nonce),
    meta: { timestamp: String(at), nonce },
  };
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

function failureEvents(desk: BtcDesk): Array<{ action?: string; reason?: string }> {
  return desk
    .readAuditEvents()
    .filter((event) => event.type === "transaction_verification_failed")
    .map((event) => (event.details ?? {}) as { action?: string; reason?: string });
}

async function makePendingDesk(
  lookup: PayoutTransactionLookup,
): Promise<{
  desk: BtcDesk;
  orderId: string;
  secret: string;
  statePath: string;
  auditPath: string;
  btcAddress: string;
  nightowlAddress: string;
}> {
  const directory = await tempDir();
  const statePath = join(directory, "orders.json");
  const auditPath = join(directory, "audit.jsonl");
  const secret = randomBytes(32).toString("hex");
  const watcher = new MockBtcWatcher();
  const nightowlAddress = generateKeyPair().address;
  const first = new BtcDesk({
    operatorSecret: secret,
    priceSatsPerNightowl: PRICE,
    maxSatsPerOrder: MAX_SATS,
    watcher,
    payout: async () => ({ txid: PAYOUT_TXID }),
    now: () => START,
    newOrderId: () => "order-pending",
    newBtcAddress: () => "mockbtc1qpending",
    statePath,
    auditPath,
  });
  const order = first.createOrder({ nightowlAddress, nightowlUnits: UNIT });
  watcher.record({
    txid: BTC_TXID,
    address: order.btcAddress,
    sats: order.sats,
    confirmations: 3,
  });
  const paid = await first.checkPayment(order.orderId);
  assert.equal(paid.status, "paid");
  first.close();

  const stored = JSON.parse(await readFile(statePath, "utf8")) as {
    orders: Array<Record<string, unknown>>;
  };
  const saved = stored.orders.find((entry) => entry.orderId === order.orderId)!;
  saved.status = "review_required";
  saved.paidAt = null;
  saved.payoutAttempt = {
    id: "attempt-1",
    startedAt: START,
    status: "pending",
    txid: null,
    startHeight: 1,
  };
  await writeFile(statePath, JSON.stringify(stored));

  const desk = new BtcDesk({
    operatorSecret: secret,
    priceSatsPerNightowl: PRICE,
    maxSatsPerOrder: MAX_SATS,
    watcher,
    payout: async () => ({ txid: PAYOUT_TXID }),
    now: () => START,
    newBtcAddress: () => "mockbtc1qpending",
    statePath,
    auditPath,
    payoutTransactionLookup: lookup,
    allowLegacyAuthForTests: false,
  });
  return {
    desk,
    orderId: order.orderId,
    secret,
    statePath,
    auditPath,
    btcAddress: order.btcAddress,
    nightowlAddress,
  };
}

async function makeRefundDesk(
  lookup?: RefundTransactionLookup,
  options: { payout?: PayoutNightowl; now?: () => number } = {},
): Promise<{
  desk: BtcDesk;
  watcher: MockBtcWatcher;
  secret: string;
  statePath: string;
  auditPath: string;
  nightowlAddress: string;
  advance(ms: number): void;
}> {
  const directory = await tempDir();
  const statePath = join(directory, "orders.json");
  const auditPath = join(directory, "audit.jsonl");
  const secret = randomBytes(32).toString("hex");
  const watcher = new MockBtcWatcher();
  let now = START;
  const desk = new BtcDesk({
    operatorSecret: secret,
    priceSatsPerNightowl: PRICE,
    maxSatsPerOrder: MAX_SATS,
    watcher,
    payout: options.payout ?? (async () => ({ txid: PAYOUT_TXID })),
    now: options.now ?? (() => now),
    newOrderId: () => "order-refund",
    newBtcAddress: () => "mockbtc1qrefund",
    statePath,
    auditPath,
    refundTransactionLookup: lookup,
  });
  return {
    desk,
    watcher,
    secret,
    statePath,
    auditPath,
    nightowlAddress: generateKeyPair().address,
    advance(ms: number) {
      now += ms;
    },
  };
}

test("payout transaction lookup reads the node REST reply and fails closed", async () => {
  const to = generateKeyPair().address;
  let requestedUrl = "";
  const factsBody = {
    hash: PAYOUT_TXID,
    inChain: true,
    confirmations: 2,
    height: 10,
    tx: {
      from: generateKeyPair().address,
      to,
      amount: UNIT.toString(),
      memo: "nightowl-btc-desk-payout:attempt-1",
      fee: "1",
      nonce: 1,
    },
  };
  let response: Response = new Response(JSON.stringify(factsBody), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
  const lookup = createRpcPayoutTransactionLookup({
    rpcUrl: "http://node.local:8545/",
    fetchImpl: async (input) => {
      requestedUrl = String(input);
      return response;
    },
  });
  const facts = await lookup.getTransaction(PAYOUT_TXID.toUpperCase());
  assert.equal(
    requestedUrl,
    `http://node.local:8545/api/tx/${PAYOUT_TXID}`,
  );
  assert.deepEqual(facts, {
    txid: PAYOUT_TXID,
    inChain: true,
    confirmations: 2,
    coin: null,
    from: factsBody.tx.from,
    to,
    amount: UNIT.toString(),
    memo: "nightowl-btc-desk-payout:attempt-1",
  });

  response = new Response("not found", { status: 404 });
  assert.equal(await lookup.getTransaction(PAYOUT_TXID), null);

  response = new Response("error", { status: 500 });
  await expectChainError(
    () => lookup.getTransaction(PAYOUT_TXID),
    "transaction_lookup_failed",
    /HTTP 500/,
  );

  response = new Response("not json", { status: 200 });
  await expectChainError(
    () => lookup.getTransaction(PAYOUT_TXID),
    "transaction_lookup_failed",
    /not JSON/,
  );

  const throwing = createRpcPayoutTransactionLookup({
    rpcUrl: "http://node.local:8545",
    fetchImpl: async () => {
      throw new Error("connection refused");
    },
  });
  await expectChainError(
    () => throwing.getTransaction(PAYOUT_TXID),
    "transaction_lookup_failed",
    /lookup failed/,
  );
});

test("payout transaction matching checks confirmation, asset, destination, amount and memo", () => {
  const to = generateKeyPair().address;
  const base: PayoutTxFacts = {
    txid: PAYOUT_TXID,
    inChain: true,
    confirmations: 2,
    coin: null,
    from: generateKeyPair().address,
    to,
    amount: UNIT.toString(),
    memo: "nightowl-btc-desk-payout:attempt-1",
  };
  const expected = {
    txid: PAYOUT_TXID,
    to,
    units: UNIT,
    memo: "nightowl-btc-desk-payout:attempt-1",
  };
  assert.deepEqual(matchPayoutTransaction(base, expected), { ok: true, confirmations: 2 });
  assert.equal(matchPayoutTransaction({ ...base, inChain: false, confirmations: 0 }, expected).ok, false);
  assert.equal(matchPayoutTransaction({ ...base, coin: "ZPC" }, expected).ok, false);
  assert.equal(matchPayoutTransaction({ ...base, to: generateKeyPair().address }, expected).ok, false);
  assert.equal(matchPayoutTransaction({ ...base, amount: (UNIT + 1n).toString() }, expected).ok, false);
  assert.equal(matchPayoutTransaction({ ...base, memo: "wrong" }, expected).ok, false);
  assert.equal(
    matchPayoutTransaction({ ...base, txid: BTC_TXID }, expected).ok,
    false,
  );
});

test("confirm_payout checks node facts and keeps failed orders unchanged", async () => {
  let facts: PayoutTxFacts | null = null;
  let lookupThrows = false;
  const calls: string[] = [];
  const lookup: PayoutTransactionLookup = {
    async getTransaction(txid) {
      calls.push(txid);
      if (lookupThrows) throw new Error("node down");
      return facts;
    },
  };
  const env = await makePendingDesk(lookup);
  try {
    const expectedMemo = payoutAttemptMemo("attempt-1");
    const base: PayoutTxFacts = {
      txid: PAYOUT_TXID,
      inChain: true,
      confirmations: 2,
      coin: null,
      from: generateKeyPair().address,
      to: env.nightowlAddress,
      amount: UNIT.toString(),
      memo: expectedMemo,
    };
    const initialState = await readFile(env.statePath, "utf8");
    const beforeCalls = calls.length;

    const fail = async (
      index: number,
      txid: string,
      config: {
        code: string;
        message: RegExp;
        reason: string;
        facts?: PayoutTxFacts | null;
        throws?: boolean;
      },
    ) => {
      facts = config.facts ?? null;
      lookupThrows = config.throws === true;
      const review = auth(env.secret, "review", env.orderId, `payout-fail-${index}`);
      await expectChainError(
        () =>
          env.desk.resolveReview(
            env.orderId,
            review.authorization,
            { action: "confirm_payout", reason: "check payout", txid },
            review.meta,
          ),
        config.code,
        config.message,
      );
      const view = env.desk.getOrder(env.orderId);
      assert.equal(view.status, "review_required");
      assert.equal(view.payoutTxid, null);
      assert.equal(view.payoutAttemptStatus, "pending");
      assert.equal(await readFile(env.statePath, "utf8"), initialState);
      const events = failureEvents(env.desk);
      assert.equal(events.at(-1)?.action, "confirm_payout");
      assert.equal(events.at(-1)?.reason, config.reason);
    };

    await fail(1, "not-a-txid", {
      code: "transaction_verification_failed",
      message: /64 hex/,
      reason: "invalid_txid",
    });
    assert.equal(calls.length, beforeCalls);
    await fail(2, PAYOUT_TXID, {
      code: "transaction_lookup_failed",
      message: /lookup failed/,
      reason: "lookup_failed",
      throws: true,
    });
    await fail(3, PAYOUT_TXID, {
      code: "transaction_verification_failed",
      message: /was not found/,
      reason: "not_found",
      facts: null,
    });
    await fail(4, PAYOUT_TXID, {
      code: "transaction_verification_failed",
      message: /not confirmed/,
      reason: "unconfirmed",
      facts: { ...base, inChain: false, confirmations: 0 },
    });
    await fail(5, PAYOUT_TXID, {
      code: "transaction_verification_failed",
      message: /not native NIGHTOWL/,
      reason: "wrong_asset",
      facts: { ...base, coin: "ZPC" },
    });
    await fail(6, PAYOUT_TXID, {
      code: "transaction_verification_failed",
      message: /destination/,
      reason: "wrong_destination",
      facts: { ...base, to: generateKeyPair().address },
    });
    await fail(7, PAYOUT_TXID, {
      code: "transaction_verification_failed",
      message: /amount/,
      reason: "wrong_amount",
      facts: { ...base, amount: (UNIT + 1n).toString() },
    });
    await fail(8, PAYOUT_TXID, {
      code: "transaction_verification_failed",
      message: /memo/,
      reason: "wrong_memo",
      facts: { ...base, memo: "nightowl-btc-desk-payout:other" },
    });

    facts = base;
    lookupThrows = false;
    const review = auth(env.secret, "review", env.orderId, "payout-ok-1");
    const result = await env.desk.resolveReview(
      env.orderId,
      review.authorization,
      { action: "confirm_payout", reason: "checked node", txid: PAYOUT_TXID.toUpperCase() },
      review.meta,
    );
    assert.equal(result.status, "paid_out");
    assert.equal(result.payoutTxid, PAYOUT_TXID);
    assert.equal(result.payoutAttemptStatus, "confirmed");
    assert.equal(calls.at(-1), PAYOUT_TXID);
    const resolved = env.desk
      .readAuditEvents()
      .find(
        (event) =>
          event.type === "review_resolved" &&
          (event.details as { action?: string } | undefined)?.action === "confirm_payout",
      );
    assert.deepEqual(
      (resolved?.details as { verification?: unknown } | undefined)?.verification,
      { kind: "payout", confirmations: 2 },
    );
  } finally {
    env.desk.close();
  }
});

test("refund checks the recorded BTC payment and keeps failed orders unchanged", async () => {
  let facts: RefundTxFacts | null = null;
  let lookupThrows = false;
  const calls: string[] = [];
  const lookup: RefundTransactionLookup = {
    async getTransaction(txid) {
      calls.push(txid);
      if (lookupThrows) throw new Error("electrum down");
      return facts;
    },
  };
  const env = await makeRefundDesk(lookup);
  try {
    const order = env.desk.createOrder({
      nightowlAddress: env.nightowlAddress,
      nightowlUnits: UNIT,
    });
    const observedSats = order.sats - 1;
    env.watcher.record({
      txid: BTC_TXID,
      address: order.btcAddress,
      sats: observedSats,
      confirmations: 3,
    });
    const reviewed = await env.desk.checkPayment(order.orderId);
    assert.equal(reviewed.status, "review_required");
    assert.equal(reviewed.btcTxid, null);
    assert.equal(reviewed.observedBtcTxid, BTC_TXID);
    assert.equal(reviewed.observedSats, observedSats);
    const stored = JSON.parse(await readFile(env.statePath, "utf8")) as {
      orders: Array<Record<string, unknown>>;
    };
    assert.equal(stored.orders[0]!.observedBtcTxid, BTC_TXID);
    assert.equal(stored.orders[0]!.observedSats, observedSats);

    const externalAddress = generateKeyPair().address;
    const base: RefundTxFacts = {
      txid: REFUND_TXID,
      confirmations: 2,
      inputs: [
        {
          txid: BTC_TXID,
          vout: 0,
          address: order.btcAddress,
          sats: BigInt(observedSats),
        },
      ],
      outputs: [{ address: externalAddress, sats: BigInt(observedSats - 1_000) }],
    };
    const initialState = await readFile(env.statePath, "utf8");

    const fail = async (
      index: number,
      txid: string,
      config: {
        code: string;
        message: RegExp;
        reason: string;
        facts?: RefundTxFacts | null;
        throws?: boolean;
      },
    ) => {
      facts = config.facts ?? null;
      lookupThrows = config.throws === true;
      const review = auth(env.secret, "review", order.orderId, `refund-fail-${index}`);
      await expectChainError(
        () =>
          env.desk.resolveReview(
            order.orderId,
            review.authorization,
            { action: "refund", reason: "refund buyer", txid },
            review.meta,
          ),
        config.code,
        config.message,
      );
      const view = env.desk.getOrder(order.orderId);
      assert.equal(view.status, "review_required");
      assert.equal(view.refundTxid, null);
      assert.equal(view.observedBtcTxid, BTC_TXID);
      assert.equal(view.observedSats, observedSats);
      assert.equal(await readFile(env.statePath, "utf8"), initialState);
      const events = failureEvents(env.desk);
      assert.equal(events.at(-1)?.action, "refund");
      assert.equal(events.at(-1)?.reason, config.reason);
    };

    await fail(1, "bad", {
      code: "transaction_verification_failed",
      message: /64 hex/,
      reason: "invalid_txid",
    });
    assert.equal(calls.length, 0);
    await fail(2, REFUND_TXID, {
      code: "transaction_lookup_failed",
      message: /lookup failed/,
      reason: "lookup_failed",
      throws: true,
    });
    await fail(3, REFUND_TXID, {
      code: "transaction_verification_failed",
      message: /was not found/,
      reason: "not_found",
      facts: null,
    });
    await fail(4, REFUND_TXID, {
      code: "transaction_verification_failed",
      message: /not confirmed/,
      reason: "unconfirmed",
      facts: { ...base, confirmations: 0 },
    });
    await fail(5, REFUND_TXID, {
      code: "transaction_verification_failed",
      message: /does not spend/,
      reason: "wrong_payment_input",
      facts: {
        ...base,
        inputs: [{ ...base.inputs[0]!, sats: BigInt(observedSats - 1) }],
      },
    });
    await fail(6, REFUND_TXID, {
      code: "transaction_verification_failed",
      message: /no output outside/,
      reason: "no_external_output",
      facts: {
        ...base,
        outputs: [{ address: order.btcAddress, sats: BigInt(observedSats - 1_000) }],
      },
    });

    facts = base;
    lookupThrows = false;
    const review = auth(env.secret, "review", order.orderId, "refund-ok-1");
    const result = await env.desk.resolveReview(
      order.orderId,
      review.authorization,
      { action: "refund", reason: "sent back", txid: REFUND_TXID.toUpperCase() },
      review.meta,
    );
    assert.equal(result.status, "expired");
    assert.equal(result.refundTxid, REFUND_TXID);
    assert.equal(result.reviewResolution, "refunded");
    assert.equal(calls.at(-1), REFUND_TXID);
    const resolved = env.desk
      .readAuditEvents()
      .find(
        (event) =>
          event.type === "review_resolved" &&
          (event.details as { action?: string } | undefined)?.action === "refund",
      );
    assert.deepEqual(
      (resolved?.details as { verification?: unknown } | undefined)?.verification,
      { kind: "refund", confirmations: 2 },
    );
    const saved = JSON.parse(await readFile(env.statePath, "utf8")) as {
      orders: Array<Record<string, unknown>>;
    };
    assert.equal(saved.orders[0]!.refundTxid, REFUND_TXID);
    assert.equal(saved.orders[0]!.observedBtcTxid, BTC_TXID);
    assert.equal(saved.orders[0]!.observedSats, observedSats);
  } finally {
    env.desk.close();
  }
});

test("orders store an optional buyer BTC refund address and reject bad addresses", async () => {
  const directory = await tempDir();
  const statePath = join(directory, "orders.json");
  const secret = randomBytes(32).toString("hex");
  let nextOrder = 0;
  const createDesk = () =>
    new BtcDesk({
      operatorSecret: secret,
      priceSatsPerNightowl: PRICE,
      maxSatsPerOrder: MAX_SATS,
      watcher: new MockBtcWatcher(),
      payout: async () => ({ txid: PAYOUT_TXID }),
      now: () => START,
      newOrderId: () => `order-buyer-${++nextOrder}`,
      newBtcAddress: () => `mockbtc1qbuyer${nextOrder}`,
      statePath,
    });
  const nightowlAddress = generateKeyPair().address;
  const desk = createDesk();
  try {
    const withBuyer = desk.createOrder({
      nightowlAddress,
      nightowlUnits: UNIT,
      buyerBtcRefundAddress: `  ${BTC_REFUND_ADDRESS.toUpperCase()}\n`,
    });
    assert.equal(withBuyer.buyerBtcRefundAddress, BTC_REFUND_ADDRESS);
    const withoutBuyer = desk.createOrder({ nightowlAddress, nightowlUnits: UNIT });
    assert.equal(withoutBuyer.buyerBtcRefundAddress, null);
    const saved = JSON.parse(await readFile(statePath, "utf8")) as {
      orders: Array<Record<string, unknown>>;
    };
    assert.equal(saved.orders[0]!.buyerBtcRefundAddress, BTC_REFUND_ADDRESS);
    assert.equal(saved.orders[1]!.buyerBtcRefundAddress, null);

    for (const bad of ["", "not-an-address", TESTNET_BTC_ADDRESS, RAW_SCRIPTHASH, 42]) {
      await expectChainError(
        () =>
          desk.createOrder({
            nightowlAddress,
            nightowlUnits: UNIT,
            buyerBtcRefundAddress: bad as string,
          }),
        "bad_address",
        /invalid buyer BTC refund address/,
      );
    }
    assert.equal(desk.listOrders().length, 2);
  } finally {
    desk.close();
  }

  const saved = JSON.parse(await readFile(statePath, "utf8")) as {
    orders: Array<Record<string, unknown>>;
  };
  delete saved.orders[1]!.buyerBtcRefundAddress;
  await writeFile(statePath, JSON.stringify(saved));
  const reopened = createDesk();
  try {
    assert.equal(reopened.getOrder("order-buyer-2").buyerBtcRefundAddress, null);
  } finally {
    reopened.close();
  }

  saved.orders[0]!.buyerBtcRefundAddress = "not-an-address";
  await writeFile(statePath, JSON.stringify(saved));
  assert.throws(
    () => createDesk(),
    (error: unknown) => error instanceof ChainError && error.code === "state_corrupt",
  );

  const sameAddressDesk = new BtcDesk({
    operatorSecret: secret,
    priceSatsPerNightowl: PRICE,
    maxSatsPerOrder: MAX_SATS,
    watcher: new MockBtcWatcher(),
    payout: async () => ({ txid: PAYOUT_TXID }),
    now: () => START,
    newOrderId: () => "order-same-address",
    newBtcAddress: () => BTC_REFUND_ADDRESS,
    statePath: join(directory, "same-address.json"),
  });
  try {
    await expectChainError(
      () =>
        sameAddressDesk.createOrder({
          nightowlAddress: generateKeyPair().address,
          nightowlUnits: UNIT,
          buyerBtcRefundAddress: BTC_REFUND_ADDRESS.toUpperCase(),
        }),
      "bad_address",
      /must differ from the order BTC address/,
    );
  } finally {
    sameAddressDesk.close();
  }
});

test("refund must pay the stored buyer BTC refund address", async () => {
  let facts: RefundTxFacts | null = null;
  const lookup: RefundTransactionLookup = {
    async getTransaction() {
      return facts;
    },
  };
  const env = await makeRefundDesk(lookup);
  try {
    const order = env.desk.createOrder({
      nightowlAddress: env.nightowlAddress,
      nightowlUnits: UNIT,
      buyerBtcRefundAddress: BTC_REFUND_ADDRESS,
    });
    const observedSats = order.sats - 1;
    env.watcher.record({
      txid: BTC_TXID,
      address: order.btcAddress,
      sats: observedSats,
      confirmations: 3,
    });
    const reviewed = await env.desk.checkPayment(order.orderId);
    assert.equal(reviewed.status, "review_required");
    const base: RefundTxFacts = {
      txid: REFUND_TXID,
      confirmations: 2,
      inputs: [
        {
          txid: BTC_TXID,
          vout: 0,
          address: order.btcAddress,
          sats: BigInt(observedSats),
        },
      ],
      outputs: [{ address: BTC_REFUND_ADDRESS, sats: BigInt(observedSats - 1_000) }],
    };
    const initialState = await readFile(env.statePath, "utf8");
    const fail = async (
      index: number,
      badFacts: RefundTxFacts,
      message: RegExp,
    ): Promise<void> => {
      facts = badFacts;
      const review = auth(env.secret, "review", order.orderId, `buyer-refund-fail-${index}`);
      await expectChainError(
        () =>
          env.desk.resolveReview(
            order.orderId,
            review.authorization,
            { action: "refund", reason: "refund buyer", txid: REFUND_TXID },
            review.meta,
          ),
        "transaction_verification_failed",
        message,
      );
      const view = env.desk.getOrder(order.orderId);
      assert.equal(view.status, "review_required");
      assert.equal(view.refundTxid, null);
      assert.equal(await readFile(env.statePath, "utf8"), initialState);
      const events = failureEvents(env.desk);
      assert.equal(events.at(-1)?.action, "refund");
      assert.equal(events.at(-1)?.reason, "wrong_refund_destination");
    };

    await fail(
      1,
      {
        ...base,
        outputs: [{ address: OTHER_BTC_ADDRESS, sats: BigInt(observedSats - 1_000) }],
      },
      /does not pay the buyer refund address/,
    );
    await fail(
      2,
      { ...base, outputs: [{ address: BTC_REFUND_ADDRESS, sats: 0n }] },
      /does not pay the buyer refund address/,
    );
    await fail(
      3,
      { ...base, outputs: [{ address: order.btcAddress, sats: BigInt(observedSats - 1_000) }] },
      /does not pay the buyer refund address/,
    );

    facts = base;
    const review = auth(env.secret, "review", order.orderId, "buyer-refund-ok-1");
    const result = await env.desk.resolveReview(
      order.orderId,
      review.authorization,
      { action: "refund", reason: "sent to buyer", txid: REFUND_TXID.toUpperCase() },
      review.meta,
    );
    assert.equal(result.status, "expired");
    assert.equal(result.refundTxid, REFUND_TXID);
    assert.equal(result.reviewResolution, "refunded");
    const resolved = env.desk
      .readAuditEvents()
      .find(
        (event) =>
          event.type === "review_resolved" &&
          (event.details as { action?: string } | undefined)?.action === "refund",
      );
    assert.deepEqual(
      (resolved?.details as { verification?: unknown } | undefined)?.verification,
      { kind: "refund", confirmations: 2 },
    );
  } finally {
    env.desk.close();
  }
});

test("refund matching requires the buyer address when one is stored", () => {
  const orderAddress = "bc1qnjg0jd8228aq7egyzacy8cys3knf9xvrerkf9g";
  const facts: RefundTxFacts = {
    txid: REFUND_TXID,
    confirmations: 1,
    inputs: [{ txid: BTC_TXID, vout: 0, address: orderAddress, sats: 100_000n }],
    outputs: [{ address: BTC_REFUND_ADDRESS, sats: 50_000n }],
  };
  const expected = {
    txid: REFUND_TXID,
    paymentTxid: BTC_TXID,
    paymentAddress: orderAddress,
    paymentSats: 100_000n,
    orderBtcAddress: orderAddress,
    buyerRefundAddress: BTC_REFUND_ADDRESS,
  };
  assert.deepEqual(matchRefundTransaction(facts, expected), { ok: true, confirmations: 1 });
  assert.deepEqual(
    matchRefundTransaction(
      { ...facts, outputs: [{ address: OTHER_BTC_ADDRESS, sats: 50_000n }] },
      expected,
    ),
    {
      ok: false,
      reason: "wrong_refund_destination",
      message: "BTC refund transaction does not pay the buyer refund address",
    },
  );
  assert.equal(
    matchRefundTransaction(
      { ...facts, outputs: [{ address: BTC_REFUND_ADDRESS, sats: 0n }] },
      expected,
    ).ok,
    false,
  );
  assert.equal(
    matchRefundTransaction(
      { ...facts, outputs: [{ address: BTC_REFUND_ADDRESS.toUpperCase(), sats: 50_000n }] },
      expected,
    ).ok,
    true,
  );
  assert.equal(
    matchRefundTransaction(facts, { ...expected, buyerRefundAddress: orderAddress }).ok,
    false,
  );
});

test("refund without a recorded BTC payment fails before lookup", async () => {
  let lookupCalls = 0;
  const lookup: RefundTransactionLookup = {
    async getTransaction() {
      lookupCalls += 1;
      return null;
    },
  };
  const directory = await tempDir();
  const statePath = join(directory, "orders.json");
  const secret = randomBytes(32).toString("hex");
  let currentNow = START;
  const desk = new BtcDesk({
    operatorSecret: secret,
    priceSatsPerNightowl: PRICE,
    maxSatsPerOrder: MAX_SATS,
    watcher: new MockBtcWatcher(),
    payout: async () => ({ txid: PAYOUT_TXID }),
    now: () => currentNow,
    newOrderId: () => "order-expired",
    newBtcAddress: () => "mockbtc1qexpired",
    statePath,
    refundTransactionLookup: lookup,
  });
  try {
    const unpaid = desk.createOrder({
      nightowlAddress: generateKeyPair().address,
      nightowlUnits: UNIT,
    });
    currentNow = START + 20 * 60 * 1000;
    const expired = await desk.checkPayment(unpaid.orderId);
    assert.equal(expired.status, "expired");
    const review = auth(secret, "review", unpaid.orderId, "refund-no-payment", currentNow);
    await expectChainError(
      () =>
        desk.resolveReview(
          unpaid.orderId,
          review.authorization,
          { action: "refund", reason: "no payment", txid: REFUND_TXID },
          review.meta,
        ),
      "transaction_verification_failed",
      /no recorded BTC payment/,
    );
    assert.equal(lookupCalls, 0);
  } finally {
    desk.close();
  }
});

test("refund transaction lookup resolves previous outputs and fails over between Electrum URLs", async () => {
  const orderAddress = generateKeyPair().address;
  const refundAddress = generateKeyPair().address;
  const previousTxid = "ef".repeat(32);
  const transactions = new Map<string, unknown>([
    [
      REFUND_TXID,
      {
        txid: REFUND_TXID,
        confirmations: 2,
        vin: [{ txid: previousTxid, vout: 1 }],
        vout: [
          { value: "0.0005", scriptPubKey: { address: refundAddress } },
          { value: 0.00001, scriptPubKey: { addresses: [orderAddress] } },
        ],
      },
    ],
    [
      previousTxid,
      {
        txid: previousTxid,
        confirmations: 10,
        vin: [],
        vout: [
          { value: "0.0001", scriptPubKey: { address: orderAddress } },
          { value: "0.001", scriptPubKey: { addresses: [orderAddress] } },
        ],
      },
    ],
  ]);
  let served = 0;
  const lookup = createElectrumRefundTransactionLookup({
    rpcUrls: ["http://electrum-one", "http://electrum-two"],
    createClient(url) {
      return {
        async transaction(txid: string) {
          if (url === "http://electrum-one") {
            throw new ChainError("first endpoint down", "bitcoin_unreachable");
          }
          served += 1;
          const tx = transactions.get(txid);
          if (tx === undefined) throw new ChainError("not found", "not_found");
          return tx;
        },
      };
    },
  });
  const facts = await lookup.getTransaction(REFUND_TXID.toUpperCase());
  assert.equal(served, 2);
  assert.ok(facts !== null);
  assert.equal(facts.txid, REFUND_TXID);
  assert.equal(facts.confirmations, 2);
  assert.equal(facts.inputs[0]!.txid, previousTxid);
  assert.equal(facts.inputs[0]!.address, orderAddress);
  assert.equal(facts.inputs[0]!.sats, 100_000n);
  assert.equal(facts.outputs.length, 2);
  assert.equal(facts.outputs[0]!.address, refundAddress);
  assert.equal(facts.outputs[0]!.sats, 50_000n);
  assert.equal(facts.outputs[1]!.address, orderAddress);
  assert.equal(facts.outputs[1]!.sats, 1_000n);

  const missing = createElectrumRefundTransactionLookup({
    rpcUrls: ["http://electrum-one"],
    createClient() {
      return {
        async transaction() {
          throw new ChainError("not found", "not_found");
        },
      };
    },
  });
  assert.equal(await missing.getTransaction(REFUND_TXID), null);

  const malformed = createElectrumRefundTransactionLookup({
    rpcUrls: ["http://electrum-one"],
    createClient() {
      return {
        async transaction() {
          return { txid: REFUND_TXID, confirmations: 1, vin: "bad", vout: [] };
        },
      };
    },
  });
  await expectChainError(
    () => malformed.getTransaction(REFUND_TXID),
    "transaction_lookup_failed",
    /input or output list/,
  );

  const match = matchRefundTransaction(facts!, {
    txid: REFUND_TXID,
    paymentTxid: previousTxid,
    paymentAddress: orderAddress,
    paymentSats: 100_000n,
    orderBtcAddress: orderAddress,
  });
  assert.deepEqual(match, { ok: true, confirmations: 2 });
});

test("server maps transaction check failures to 409 and 503", async () => {
  const secret = randomBytes(32).toString("hex");
  const watcher = new MockBtcWatcher();
  let mode: "null" | "throw" = "null";
  let nextOrder = 0;
  let nextAddress = 0;
  const server = await startBtcDeskServer({
    host: "127.0.0.1",
    port: 0,
    env: { [OPERATOR_SECRET_ENV]: secret },
    priceSatsPerNightowl: PRICE,
    maxSatsPerOrder: MAX_SATS,
    minConfirmations: 3,
    watcher,
    payout: async () => ({ txid: PAYOUT_TXID }),
    newOrderId: () => `http-order-${++nextOrder}`,
    newBtcAddress: () => `mockbtc1qhttp${++nextAddress}`,
    now: () => START,
    rateLimit: false,
    refundTransactionLookup: {
      async getTransaction() {
        if (mode === "throw") throw new Error("electrum down");
        return null;
      },
    },
  });
  try {
    const base = `http://127.0.0.1:${server.port}`;
    const badQuoteResponse = await fetch(`${base}/quote`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        nightowlAddress: generateKeyPair().address,
        nightowlUnits: UNIT.toString(),
        buyerBtcRefundAddress: TESTNET_BTC_ADDRESS,
      }),
    });
    assert.equal(badQuoteResponse.status, 400);
    assert.equal(((await badQuoteResponse.json()) as { code: string }).code, "bad_address");
    const quoteResponse = await fetch(`${base}/quote`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        nightowlAddress: generateKeyPair().address,
        nightowlUnits: UNIT.toString(),
        buyerBtcRefundAddress: BTC_REFUND_ADDRESS,
      }),
    });
    assert.equal(quoteResponse.status, 200);
    const quote = (await quoteResponse.json()) as {
      orderId: string;
      btcAddress: string;
      sats: number;
      buyerBtcRefundAddress: string | null;
    };
    assert.equal(quote.buyerBtcRefundAddress, BTC_REFUND_ADDRESS);
    watcher.record({
      txid: BTC_TXID,
      address: quote.btcAddress,
      sats: quote.sats - 1,
      confirmations: 3,
    });
    const orderResponse = await fetch(`${base}/orders/${quote.orderId}`);
    assert.equal(((await orderResponse.json()) as { status: string }).status, "review_required");

    const postReview = async (nonce: string): Promise<Response> => {
      const timestamp = String(START);
      return await fetch(`${base}/orders/${quote.orderId}/review`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-operator-signature": signOperatorRequest(secret, "review", quote.orderId, START, nonce),
          "x-operator-timestamp": timestamp,
          "x-operator-nonce": nonce,
        },
        body: JSON.stringify({
          action: "refund",
          reason: "check refund",
          txid: REFUND_TXID,
        }),
      });
    };

    mode = "null";
    const notFound = await postReview("http-refund-1");
    assert.equal(notFound.status, 409);
    assert.equal(((await notFound.json()) as { code: string }).code, "transaction_verification_failed");
    mode = "throw";
    const lookupFailed = await postReview("http-refund-2");
    assert.equal(lookupFailed.status, 503);
    assert.equal(((await lookupFailed.json()) as { code: string }).code, "transaction_lookup_failed");
  } finally {
    await server.stop();
  }
});
