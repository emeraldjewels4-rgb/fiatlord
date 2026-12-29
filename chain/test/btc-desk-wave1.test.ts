import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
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
  ReviewInput,
} from "../src/btc-desk.ts";
import { OperatorAuth, signOperatorRequest } from "../src/btc-desk-auth.ts";
import type { OperatorAction } from "../src/btc-desk-auth.ts";
import type {
  PayoutBroadcastLookup,
  PayoutBroadcastScanResult,
} from "../src/btc-desk-broadcast.ts";
import { writeJsonStateFile } from "../src/btc-desk-state.ts";
import { generateKeyPair } from "../src/crypto.ts";
import { ChainError } from "../src/errors.ts";
import { UNIT } from "../src/units.ts";
import { tempDir } from "./helpers.ts";

const PRICE = 100_000n;
const MAX_SATS = 150_000;
const START = 1_700_000_000_000;
const HASH = "ab".repeat(32);

function auth(secret: string, action: OperatorAction, orderId: string, nonce: string, at = START) {
  return {
    authorization: signOperatorRequest(secret, action, orderId, at, nonce),
    meta: { timestamp: String(at), nonce },
  };
}

function legacy(secret: string, orderId: string) {
  return { authorization: signPayoutAuthorization(secret, orderId), meta: {} };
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

function makeLookup(config: {
  head?: number;
  scanError?: Error;
  headError?: Error;
  result?: PayoutBroadcastScanResult | ((attemptId: string, fromHeight: number) => PayoutBroadcastScanResult);
} = {}) {
  let head = config.head ?? 10;
  const calls: Array<{ attemptId: string; fromHeight: number }> = [];
  const lookup: PayoutBroadcastLookup = {
    async headHeight() {
      if (config.headError) throw config.headError;
      return head;
    },
    async scan(attemptId, fromHeight) {
      calls.push({ attemptId, fromHeight });
      if (config.scanError) throw config.scanError;
      if (config.result !== undefined) {
        return typeof config.result === "function"
          ? config.result(attemptId, fromHeight)
          : config.result;
      }
      return { found: false, fromHeight, toHeight: head, headHash: HASH };
    },
  };
  return {
    lookup,
    calls,
    setHead(value: number) {
      head = value;
    },
  };
}

interface EnvOptions {
  secret?: string;
  address?: string;
  watcher?: BtcWatcher;
  payout?: PayoutNightowl;
  statePath?: string;
  auditPath?: string;
  nonceStatePath?: string;
  lookup?: PayoutBroadcastLookup;
  allowedNightowlAddresses?: string[];
  maxPayoutUnitsPerWindow?: bigint;
  payoutWindowMs?: number;
  treasuryBalance?: () => Promise<bigint>;
  stateWriter?: (statePath: string, payload: unknown, options?: { backup?: boolean }) => void;
  start?: number;
  allowLegacyAuthForTests?: boolean;
}

function makeDesk(options: EnvOptions = {}) {
  const secret = options.secret ?? randomBytes(32).toString("hex");
  const watcher = options.watcher ?? new MockBtcWatcher();
  const calls: PayoutInstruction[] = [];
  let now = options.start ?? START;
  let nextOrder = 0;
  let nextAddress = 0;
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
    newBtcAddress: () => `mockbtc1qwave1${++nextAddress}`,
    statePath: options.statePath,
    auditPath: options.auditPath,
    nonceStatePath: options.nonceStatePath,
    payoutBroadcastLookup: options.lookup,
    allowedNightowlAddresses: options.allowedNightowlAddresses,
    maxPayoutUnitsPerWindow: options.maxPayoutUnitsPerWindow,
    payoutWindowMs: options.payoutWindowMs,
    treasuryBalance: options.treasuryBalance,
    stateWriter: options.stateWriter,
    allowLegacyAuthForTests: options.allowLegacyAuthForTests ?? true,
  });
  const address = options.address ?? generateKeyPair().address;
  return {
    desk,
    watcher,
    secret,
    address,
    calls,
    now: () => now,
    advance(ms: number) {
      now += ms;
    },
  };
}

async function markPaid(env: ReturnType<typeof makeDesk>, units = UNIT) {
  const order = env.desk.createOrder({ nightowlAddress: env.address, nightowlUnits: units });
  (env.watcher as MockBtcWatcher).record({
    txid: `btc-${order.orderId}`,
    address: order.btcAddress,
    sats: order.sats,
    confirmations: order.requiredConfirmations,
  });
  const paid = await env.desk.checkPayment(order.orderId);
  assert.equal(paid.status, "paid");
  return paid;
}

async function makePendingState(options: {
  statePath: string;
  auditPath?: string;
  startHeight?: number | null;
  units?: bigint;
}) {
  const env = makeDesk({ statePath: options.statePath, auditPath: options.auditPath });
  const paid = await markPaid(env, options.units ?? UNIT);
  env.desk.close();
  const stored = JSON.parse(await readFile(options.statePath, "utf8")) as {
    orders: Array<Record<string, unknown>>;
  };
  const order = stored.orders.find((entry) => entry.orderId === paid.orderId)!;
  order.status = "paid";
  order.paidAt = START;
  order.payoutAttempt = {
    id: "attempt-1",
    startedAt: START,
    status: "pending",
    txid: null,
    ...(options.startHeight === undefined ? {} : { startHeight: options.startHeight }),
  };
  await writeFile(options.statePath, `${JSON.stringify(stored, null, 2)}\n`);
  return { secret: env.secret, orderId: paid.orderId, watcher: env.watcher, address: env.address };
}

function makeFailingWriter() {
  let failAt: number | null = null;
  const state = {
    writes: 0,
    setFailAt(value: number | null) {
      failAt = value;
    },
    writer: (statePath: string, payload: unknown, options?: { backup?: boolean }) => {
      state.writes += 1;
      if (failAt === state.writes) {
        throw new ChainError("cannot write BTC desk state", "state_write_failed");
      }
      writeJsonStateFile(statePath, payload, options);
    },
  };
  return state;
}

test("retry_payout blocks on a found broadcast, blocks without coverage, and allows a clear scan", async () => {
  for (const mode of ["found", "uncovered", "clear"] as const) {
    const directory = await tempDir();
    const statePath = join(directory, "orders.json");
    const auditPath = join(directory, "audit.jsonl");
    const pending = await makePendingState({ statePath, auditPath, startHeight: 5 });
    const head = 10;
    const lookup =
      mode === "found"
        ? makeLookup({ head, result: { found: true, txid: "cc".repeat(32) } })
        : mode === "uncovered"
          ? makeLookup({
              head,
              result: { found: false, fromHeight: 5, toHeight: 6, headHash: HASH },
            })
          : makeLookup({
              head,
              result: { found: false, fromHeight: 5, toHeight: 10, headHash: HASH },
            });
    const env = makeDesk({
      secret: pending.secret,
      statePath,
      auditPath,
      watcher: pending.watcher,
      lookup: lookup.lookup,
      address: pending.address,
    });
    const review = auth(pending.secret, "review", pending.orderId, `retry-${mode}-nonce`);
    const input: ReviewInput = { action: "retry_payout", reason: "check before retry" };
    if (mode === "found") {
      await expectChainError(
        () => env.desk.resolveReview(pending.orderId, review.authorization, input, review.meta),
        "payout_broadcast_found",
        /cc{4}|use confirm_payout/,
      );
      assert.equal(lookup.calls[0]?.fromHeight, 5);
      assert.ok(env.desk.readAuditEvents().some((event) => event.type === "payout_retry_blocked"));
    } else if (mode === "uncovered") {
      await expectChainError(
        () => env.desk.resolveReview(pending.orderId, review.authorization, input, review.meta),
        "payout_lookup_uncovered",
        /did not prove coverage/,
      );
    } else {
      const retried = await env.desk.resolveReview(
        pending.orderId,
        review.authorization,
        input,
        review.meta,
      );
      assert.equal(retried.status, "paid");
      assert.equal(retried.reviewResolution, "payout_retried");
      const pay = legacy(pending.secret, pending.orderId);
      const paid = await env.desk.payout(pending.orderId, pay.authorization, pay.meta);
      assert.equal(paid.status, "paid_out");
      assert.equal(env.calls.length, 1);
    }
    assert.equal(env.calls.length, mode === "clear" ? 1 : 0);
    env.desk.close();
  }
});

test("startup reconciliation records a found broadcast and fails closed on missing proof or short treasury", async () => {
  {
    const directory = await tempDir();
    const statePath = join(directory, "orders.json");
    const auditPath = join(directory, "audit.jsonl");
    const pending = await makePendingState({ statePath, auditPath, startHeight: 5 });
    const lookup = makeLookup({ head: 10, result: { found: true, txid: "dd".repeat(32) } });
    const env = makeDesk({
      secret: pending.secret,
      statePath,
      auditPath,
      watcher: pending.watcher,
      lookup: lookup.lookup,
    });
    await env.desk.reconcileStartup();
    assert.deepEqual(lookup.calls[0], { attemptId: "attempt-1", fromHeight: 5 });
    const stored = JSON.parse(await readFile(statePath, "utf8")) as {
      orders: Array<Record<string, unknown>>;
    };
    const storedOrder = stored.orders.find((entry) => entry.orderId === pending.orderId)!;
    assert.equal((storedOrder.payoutAttempt as { txid: string | null }).txid, "dd".repeat(32));
    assert.ok(env.desk.readAuditEvents().some((event) => event.type === "startup_broadcast_found"));
    env.desk.close();
  }

  {
    const directory = await tempDir();
    const statePath = join(directory, "orders.json");
    const pending = await makePendingState({ statePath });
    const lookup = makeLookup({ head: 10 });
    const env = makeDesk({
      secret: pending.secret,
      statePath,
      watcher: pending.watcher,
      lookup: lookup.lookup,
    });
    await env.desk.reconcileStartup();
    assert.equal(lookup.calls[0]?.fromHeight, 0, "an old attempt with no startHeight scans from 0");
    env.desk.close();
  }

  {
    const directory = await tempDir();
    const statePath = join(directory, "orders.json");
    const pending = await makePendingState({ statePath, startHeight: 5 });
    const lookup = makeLookup({
      head: 10,
      result: { found: false, fromHeight: 5, toHeight: 6, headHash: HASH },
    });
    const env = makeDesk({
      secret: pending.secret,
      statePath,
      watcher: pending.watcher,
      lookup: lookup.lookup,
    });
    await expectChainError(
      () => env.desk.reconcileStartup(),
      "startup_reconciliation_failed",
      /did not prove block coverage/,
    );
    env.desk.close();
  }

  {
    const directory = await tempDir();
    const statePath = join(directory, "orders.json");
    const pending = await makePendingState({ statePath, units: UNIT });
    const failed = makeDesk({
      secret: pending.secret,
      statePath,
      watcher: pending.watcher,
      treasuryBalance: async () => {
        throw new Error("node down");
      },
    });
    await expectChainError(
      () => failed.desk.reconcileStartup(),
      "startup_treasury_failed",
      /treasury balance check failed/,
    );
    failed.desk.close();

    const stored = JSON.parse(await readFile(statePath, "utf8")) as {
      orders: Array<Record<string, unknown>>;
    };
    const order = stored.orders.find((entry) => entry.orderId === pending.orderId)!;
    order.status = "paid";
    order.paidAt = START;
    order.payoutAttempt = {
      id: "attempt-1",
      startedAt: START,
      status: "pending",
      txid: null,
      startHeight: 5,
    };
    await writeFile(statePath, `${JSON.stringify(stored, null, 2)}\n`);

    const short = makeDesk({
      secret: pending.secret,
      statePath,
      watcher: pending.watcher,
      treasuryBalance: async () => UNIT - 1n,
    });
    await expectChainError(
      () => short.desk.reconcileStartup(),
      "startup_treasury_short",
      /pending holds need/,
    );
    short.desk.close();

    const ok = makeDesk({
      secret: pending.secret,
      statePath,
      watcher: pending.watcher,
      treasuryBalance: async () => UNIT,
    });
    await ok.desk.reconcileStartup();
    await ok.desk.reconcileStartup();
    ok.desk.close();
  }
});

test("payout saves startHeight and fails closed if headHeight fails", async () => {
  const failing = makeLookup({ headError: new Error("node down") });
  const env = makeDesk({ lookup: failing.lookup });
  const paid = await markPaid(env);
  const pay = legacy(env.secret, paid.orderId);
  await expectChainError(
    () => env.desk.payout(paid.orderId, pay.authorization, pay.meta),
    "payout_lookup_failed",
    /failed before send/,
  );
  assert.equal(env.calls.length, 0);
  assert.equal(env.desk.getOrder(paid.orderId).payoutAttemptStatus, null);
  assert.equal(env.desk.getOrder(paid.orderId).status, "paid");
  env.desk.close();

  const directory = await tempDir();
  const statePath = join(directory, "orders.json");
  const lookup = makeLookup({ head: 7 });
  const okEnv = makeDesk({ statePath, lookup: lookup.lookup });
  const okPaid = await markPaid(okEnv);
  const okPay = legacy(okEnv.secret, okPaid.orderId);
  await okEnv.desk.payout(okPaid.orderId, okPay.authorization, okPay.meta);
  const stored = JSON.parse(await readFile(statePath, "utf8")) as {
    orders: Array<Record<string, unknown>>;
  };
  const storedOrder = stored.orders.find((entry) => entry.orderId === okPaid.orderId)!;
  assert.equal((storedOrder.payoutAttempt as { startHeight: number }).startHeight, 7);
  okEnv.desk.close();
});

test("destination allowlist blocks new orders and payouts for old orders", async () => {
  const allowedAddress = generateKeyPair().address;
  const otherAddress = generateKeyPair().address;
  const env = makeDesk({ allowedNightowlAddresses: [allowedAddress], address: allowedAddress });
  await expectChainError(
    () => env.desk.createOrder({ nightowlAddress: otherAddress, nightowlUnits: UNIT }),
    "address_not_allowed",
    /allowlist/,
  );
  const order = env.desk.createOrder({ nightowlAddress: allowedAddress, nightowlUnits: UNIT });
  assert.equal(order.nightowlAddress, allowedAddress);

  const directory = await tempDir();
  const statePath = join(directory, "orders.json");
  const oldEnv = makeDesk({ statePath });
  const paid = await markPaid(oldEnv);
  oldEnv.desk.close();
  const restricted = makeDesk({
    secret: oldEnv.secret,
    statePath,
    watcher: oldEnv.watcher,
    allowedNightowlAddresses: [otherAddress],
  });
  const pay = legacy(oldEnv.secret, paid.orderId);
  await expectChainError(
    () => restricted.desk.payout(paid.orderId, pay.authorization, pay.meta),
    "payout_address_not_allowed",
    /allowlist/,
  );
  assert.equal(restricted.calls.length, 0);
  restricted.desk.close();
});

test("payout window cap blocks over-limit payouts, resets after the window, and honors concurrent reservations", async () => {
  const env = makeDesk({ maxPayoutUnitsPerWindow: UNIT, payoutWindowMs: 1_000 });
  const first = await markPaid(env);
  const firstPay = legacy(env.secret, first.orderId);
  assert.equal(
    (await env.desk.payout(first.orderId, firstPay.authorization, firstPay.meta)).status,
    "paid_out",
  );
  const second = await markPaid(env);
  const secondPay = legacy(env.secret, second.orderId);
  await expectChainError(
    () => env.desk.payout(second.orderId, secondPay.authorization, secondPay.meta),
    "payout_limit_exceeded",
    /window limit/,
  );
  assert.equal(env.calls.length, 1);
  env.advance(1_001);
  assert.equal(
    (await env.desk.payout(second.orderId, secondPay.authorization, secondPay.meta)).status,
    "paid_out",
  );
  assert.equal(env.calls.length, 2);
  env.desk.close();

  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started!: () => void;
  const startedPromise = new Promise<void>((resolve) => {
    started = resolve;
  });
  const concurrent = makeDesk({
    maxPayoutUnitsPerWindow: UNIT,
    payout: async () => {
      started();
      await gate;
      return { txid: "concurrent-tx" };
    },
  });
  const one = await markPaid(concurrent);
  const two = await markPaid(concurrent);
  const onePay = legacy(concurrent.secret, one.orderId);
  const twoPay = legacy(concurrent.secret, two.orderId);
  const firstRun = concurrent.desk.payout(one.orderId, onePay.authorization, onePay.meta);
  await startedPromise;
  await expectChainError(
    () => concurrent.desk.payout(two.orderId, twoPay.authorization, twoPay.meta),
    "payout_limit_exceeded",
    /window limit/,
  );
  release();
  assert.equal((await firstRun).status, "paid_out");
  assert.equal(concurrent.calls.length, 1);
  concurrent.desk.close();
});

test("two concurrent payouts both fit a cap of two units without double counting", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let startedCount = 0;
  let bothStarted!: () => void;
  const bothStartedPromise = new Promise<void>((resolve) => {
    bothStarted = resolve;
  });
  const env = makeDesk({
    maxPayoutUnitsPerWindow: 2n * UNIT,
    payout: async (instruction) => {
      startedCount += 1;
      if (startedCount === 2) bothStarted();
      await gate;
      return { txid: `fit-${instruction.orderId}` };
    },
  });
  const one = await markPaid(env);
  const two = await markPaid(env);
  const onePay = legacy(env.secret, one.orderId);
  const twoPay = legacy(env.secret, two.orderId);
  const firstRun = env.desk.payout(one.orderId, onePay.authorization, onePay.meta);
  const secondRun = env.desk.payout(two.orderId, twoPay.authorization, twoPay.meta);
  await bothStartedPromise;
  release();
  const [first, second] = await Promise.all([firstRun, secondRun]);
  assert.equal(first.status, "paid_out");
  assert.equal(second.status, "paid_out");
  assert.equal(env.calls.length, 2);
  env.desk.close();
});

test("nonce cache locks, writes version 2, rejects clock rollback and reads version 1", async () => {
  const directory = await tempDir();
  const secret = randomBytes(32).toString("hex");
  const noncePath = join(directory, "nonce.json");
  let now = START;
  const auth = new OperatorAuth({ secret, now: () => now, nonceStatePath: noncePath });
  assert.equal(
    auth.verify("payout", "order-1", {
      signature: signOperatorRequest(secret, "payout", "order-1", START, "nonce-12345678"),
      timestamp: String(START),
      nonce: "nonce-12345678",
    }),
    true,
  );
  assert.equal(existsSync(`${noncePath}.lock`), true);
  auth.close();
  assert.equal(existsSync(`${noncePath}.lock`), false);
  const stored = JSON.parse(await readFile(noncePath, "utf8")) as {
    version: number;
    updatedAt: number;
    nonces: Array<{ nonce: string; expiresAt: number }>;
  };
  assert.equal(stored.version, 2);
  assert.equal(stored.updatedAt, START);
  assert.equal(stored.nonces.some((entry) => entry.nonce === "nonce-12345678"), true);

  assert.throws(
    () =>
      new OperatorAuth({
        secret,
        now: () => START - 1,
        nonceStatePath: noncePath,
      }),
    (error: unknown) => {
      assert.ok(error instanceof ChainError);
      assert.equal(error.code, "clock_rollback");
      return true;
    },
  );

  const later = new OperatorAuth({ secret, now: () => START + 1, nonceStatePath: noncePath });
  assert.equal(
    later.verify("payout", "order-1", {
      signature: signOperatorRequest(secret, "payout", "order-1", START + 1, "nonce-87654321"),
      timestamp: String(START + 1),
      nonce: "nonce-87654321",
    }),
    true,
  );
  later.close();

  const v1Path = join(directory, "nonce-v1.json");
  await writeFile(
    v1Path,
    JSON.stringify({
      version: 1,
      nonces: [{ nonce: "old-nonce-123", expiresAt: START + 600_000 }],
    }),
  );
  const fromV1 = new OperatorAuth({ secret, now: () => START, nonceStatePath: v1Path });
  assert.equal(
    fromV1.verify("payout", "order-1", {
      signature: signOperatorRequest(secret, "payout", "order-1", START, "old-nonce-123"),
      timestamp: String(START),
      nonce: "old-nonce-123",
    }),
    false,
    "a nonce saved in version 1 is still treated as used",
  );
  fromV1.close();

  const lockedPath = join(directory, "nonce-locked.json");
  await mkdir(dirname(lockedPath), { recursive: true });
  await writeFile(
    `${lockedPath}.lock`,
    JSON.stringify({ pid: process.ppid, token: "other", createdAt: START }),
  );
  assert.throws(
    () =>
      new OperatorAuth({
        secret,
        now: () => START,
        nonceStatePath: lockedPath,
      }),
    (error: unknown) => {
      assert.ok(error instanceof ChainError);
      assert.equal(error.code, "state_locked");
      return true;
    },
  );
});

test("state write failures roll back in-memory state and recover as holds on restart", async () => {
  {
    const directory = await tempDir();
    const statePath = join(directory, "orders.json");
    const writer = makeFailingWriter();
    const env = makeDesk({ statePath, stateWriter: writer.writer });
    writer.setFailAt(1);
    await expectChainError(
      () => env.desk.createOrder({ nightowlAddress: env.address, nightowlUnits: UNIT }),
      "state_write_failed",
      /cannot write BTC desk state/,
    );
    assert.equal(env.desk.listOrders().length, 0);
    env.desk.close();
    const restarted = makeDesk({ statePath });
    assert.equal(restarted.desk.listOrders().length, 0);
    restarted.desk.close();
  }

  {
    const directory = await tempDir();
    const statePath = join(directory, "orders.json");
    const writer = makeFailingWriter();
    const env = makeDesk({ statePath, stateWriter: writer.writer });
    await markPaid(env);
    const pause = auth(env.secret, "pause", "payout-control", "pause-fail-nonce");
    writer.setFailAt(writer.writes + 1);
    await expectChainError(
      () => env.desk.pausePayouts("maintenance", pause.authorization, pause.meta),
      "state_write_failed",
      /cannot write BTC desk state/,
    );
    assert.equal(env.desk.getPayoutControl().paused, false);
    env.desk.close();
    const restarted = makeDesk({ secret: env.secret, statePath, watcher: env.watcher });
    assert.equal(restarted.desk.getPayoutControl().paused, false);
    restarted.desk.close();
  }

  {
    const directory = await tempDir();
    const statePath = join(directory, "orders.json");
    const writer = makeFailingWriter();
    const env = makeDesk({ statePath, stateWriter: writer.writer });
    const paid = await markPaid(env);
    const pay = legacy(env.secret, paid.orderId);
    writer.setFailAt(writer.writes + 1);
    await expectChainError(
      () => env.desk.payout(paid.orderId, pay.authorization, pay.meta),
      "state_write_failed",
      /cannot write BTC desk state/,
    );
    assert.equal(env.calls.length, 0);
    const view = env.desk.getOrder(paid.orderId);
    assert.equal(view.status, "paid");
    assert.equal(view.payoutAttemptStatus, null);
    env.desk.close();
    const restarted = makeDesk({ secret: env.secret, statePath, watcher: env.watcher });
    assert.equal(restarted.desk.getOrder(paid.orderId).status, "paid");
    restarted.desk.close();
  }

  for (const mode of ["send_failed", "bad_receipt", "final_save"] as const) {
    const directory = await tempDir();
    const statePath = join(directory, "orders.json");
    const writer = makeFailingWriter();
    let sent = 0;
    const env = makeDesk({
      statePath,
      stateWriter: writer.writer,
      payout: async () => {
        sent += 1;
        if (mode === "send_failed") throw new Error("send failed");
        if (mode === "bad_receipt") return { txid: "" };
        return { txid: "real-tx-1" };
      },
    });
    const paid = await markPaid(env);
    const pay = legacy(env.secret, paid.orderId);
    writer.setFailAt(writer.writes + 3);
    await expectChainError(
      () => env.desk.payout(paid.orderId, pay.authorization, pay.meta),
      "state_write_failed",
      /cannot write BTC desk state/,
    );
    assert.equal(sent, 1);
    const view = env.desk.getOrder(paid.orderId);
    assert.equal(view.status, "review_required");
    assert.equal(view.payoutAttemptStatus, "pending");
    assert.equal(view.payoutTxid, null);
    env.desk.close();
    const stored = JSON.parse(await readFile(statePath, "utf8")) as {
      orders: Array<Record<string, unknown>>;
    };
    const saved = stored.orders.find((entry) => entry.orderId === paid.orderId)!;
    assert.equal(saved.status, "paid");
    assert.equal((saved.payoutAttempt as { status: string }).status, "pending");
    const restarted = makeDesk({
      secret: env.secret,
      statePath,
      watcher: env.watcher,
      payout: async () => ({ txid: "should-not-send" }),
    });
    const recovered = restarted.desk.getOrder(paid.orderId);
    assert.equal(recovered.status, "review_required");
    assert.equal(recovered.payoutAttemptStatus, "pending");
    restarted.desk.close();
  }

  for (const actionName of ["confirm_payout", "retry_payout"] as const) {
    const directory = await tempDir();
    const statePath = join(directory, "orders.json");
    const auditPath = join(directory, "audit.jsonl");
    const pending = await makePendingState({ statePath, auditPath, startHeight: 1 });
    const writer = makeFailingWriter();
    const env = makeDesk({
      secret: pending.secret,
      statePath,
      auditPath,
      watcher: pending.watcher,
      stateWriter: writer.writer,
    });
    const input: ReviewInput =
      actionName === "confirm_payout"
        ? { action: "confirm_payout", reason: "failed save", txid: "nx-1" }
        : { action: "retry_payout", reason: "failed save" };
    const resolution = actionName === "confirm_payout" ? "payout_confirmed" : "payout_retried";
    const review = auth(pending.secret, "review", pending.orderId, `fail-${actionName}-nonce`);
    writer.setFailAt(writer.writes + 1);
    await expectChainError(
      () => env.desk.resolveReview(pending.orderId, review.authorization, input, review.meta),
      "state_write_failed",
      /cannot write BTC desk state/,
    );
    const view = env.desk.getOrder(pending.orderId);
    assert.equal(view.status, "review_required");
    assert.equal(view.payoutAttemptStatus, "pending");
    assert.equal(view.payoutTxid, null);
    const failedEvents = env.desk.readAuditEvents();
    assert.equal(
      failedEvents.some(
        (event) =>
          event.type === "order_status_changed" &&
          (event.details as { resolution?: string } | undefined)?.resolution === resolution,
      ),
      false,
      "a rolled-back review must not leave a status-change audit event",
    );
    assert.equal(
      failedEvents.some(
        (event) =>
          event.type === "review_resolved" &&
          (event.details as { action?: string } | undefined)?.action === actionName,
      ),
      false,
      "a rolled-back review must not leave a review-resolved audit event",
    );
    env.desk.close();
    const restarted = makeDesk({ secret: pending.secret, statePath, auditPath, watcher: pending.watcher });
    assert.equal(restarted.desk.getOrder(pending.orderId).status, "review_required");
    assert.equal(restarted.desk.getOrder(pending.orderId).payoutAttemptStatus, "pending");
    const okReview = auth(pending.secret, "review", pending.orderId, `ok-${actionName}-nonce`);
    await restarted.desk.resolveReview(pending.orderId, okReview.authorization, input, okReview.meta);
    const okEvents = restarted.desk
      .readAuditEvents()
      .filter(
        (event) =>
          event.type === "order_status_changed" &&
          (event.details as { resolution?: string } | undefined)?.resolution === resolution,
      );
    assert.equal(okEvents.length, 1, "a successful review writes the status event once");
    restarted.desk.close();
  }
});
