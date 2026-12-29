import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import {
  MockBtcWatcher,
  OPERATOR_SECRET_ENV,
  signPayoutAuthorization,
} from "../src/btc-desk.ts";
import type {
  BtcPaymentObservation,
  BtcWatcher,
  PayoutInstruction,
  PayoutNightowl,
} from "../src/btc-desk.ts";
import { startBtcDeskServer } from "../src/btc-desk-server.ts";
import type { BtcDeskServerOptions } from "../src/btc-desk-server.ts";
import { readAuditEvents } from "../src/btc-desk-audit.ts";
import { signOperatorRequest } from "../src/btc-desk-auth.ts";
import { generateKeyPair } from "../src/crypto.ts";
import { ChainError } from "../src/errors.ts";
import { UNIT } from "../src/units.ts";
import { tempDir } from "./helpers.ts";

const PRICE = 100_000n;
const MAX_SATS = 150_000;
const START = 1_700_000_000_000;
const WATCH_ONLY_ZPUB =
  "zpub6rFR7y4Q2AijBEqTUquhVz398htDFrtymD9xYYfG1m4wAcvPhXNfE3EfH1r1ADqtfSdVCToUG868RvUUkgDKf31mGDtKsAYz2oz2AGutZYs";
const WATCH_ONLY_ADDRESS_0 = "bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu";
const WATCH_ONLY_ADDRESS_1 = "bc1qnjg0jd8228aq7egyzacy8cys3knf9xvrerkf9g";

interface ServerOptions {
  env?: NodeJS.ProcessEnv;
  payout?: PayoutNightowl;
  realPayout?: boolean;
  secret?: string;
  statePath?: string;
  watcher?: BtcWatcher;
  auditPath?: string;
  allowLegacyAuthForTests?: boolean;
  previousOperatorSecrets?: string[];
  monitorIntervalMs?: number;
  pendingPayoutAlertMs?: number;
  webhookUrl?: string;
  webhookFetch?: typeof fetch;
  rateLimit?: { limit: number; windowMs: number } | false;
  pauseOnReorg?: boolean;
  now?: () => number;
  addressIndexPath?: string;
  watchOnlyXpub?: string;
  newOrderId?: () => string;
}

async function startEnv(options: ServerOptions = {}) {
  const secret = options.secret ?? randomBytes(32).toString("hex");
  const watcher = options.watcher ?? new MockBtcWatcher();
  const payouts: PayoutInstruction[] = [];
  let nextOrder = 0;
  let nextAddress = 0;
  const serverOptions: BtcDeskServerOptions = {
    host: "127.0.0.1",
    port: 0,
    env: options.env ?? { [OPERATOR_SECRET_ENV]: secret },
    priceSatsPerNightowl: PRICE,
    maxSatsPerOrder: MAX_SATS,
    minConfirmations: 3,
    watcher,
    payout: async (instruction) => {
      payouts.push(instruction);
      if (options.payout) return options.payout(instruction);
      return { txid: `payout-${instruction.orderId}` };
    },
    realPayout: options.realPayout,
    newOrderId: options.newOrderId ?? (() => `order-${++nextOrder}`),
    newBtcAddress:
      options.watchOnlyXpub !== undefined
        ? undefined
        : () => `mockbtc1qsrv${++nextAddress}`,
    watchOnlyXpub: options.watchOnlyXpub,
    statePath: options.statePath,
    auditPath: options.auditPath,
    allowLegacyAuthForTests: options.allowLegacyAuthForTests,
    previousOperatorSecrets: options.previousOperatorSecrets,
    monitorIntervalMs: options.monitorIntervalMs,
    pendingPayoutAlertMs: options.pendingPayoutAlertMs,
    webhookUrl: options.webhookUrl,
    webhookFetch: options.webhookFetch,
    rateLimit: options.rateLimit,
    pauseOnReorg: options.pauseOnReorg,
    now: options.now,
    addressIndexPath: options.addressIndexPath,
  };
  const server = await startBtcDeskServer(serverOptions);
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

function freshHeaders(
  secret: string,
  action: "payout" | "review" | "pause" | "resume" | "report",
  orderId: string,
  nonce: string,
  timestamp = START,
): Record<string, string> {
  return {
    "x-operator-signature": signOperatorRequest(secret, action, orderId, timestamp, nonce),
    "x-operator-timestamp": String(timestamp),
    "x-operator-nonce": nonce,
  };
}

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("condition did not become true before the timeout");
}

test("HTTP review, pause/resume, report and fresh operator auth work end to end", async () => {
  const directory = await tempDir();
  const auditPath = join(directory, "audit.jsonl");
  const env = await startEnv({
    auditPath,
    now: () => START,
  });
  try {
    const quoteResponse = await postJson(`${env.base}/quote`, {
      nightowlAddress: env.address,
      nightowlUnits: UNIT.toString(),
    });
    assert.equal(quoteResponse.status, 200);
    const quote = (await quoteResponse.json()) as { orderId: string; btcAddress: string; sats: number };
    (env.watcher as MockBtcWatcher).record({
      txid: "btc-http-wrong",
      address: quote.btcAddress,
      sats: quote.sats - 1,
      confirmations: 3,
    });
    const reviewOrder = await fetch(`${env.base}/orders/${quote.orderId}`);
    assert.equal(((await reviewOrder.json()) as { status: string }).status, "review_required");

    const legacyReview = await postJson(
      `${env.base}/orders/${quote.orderId}/review`,
      { action: "refund", reason: "wrong amount", txid: "btc-refund-http" },
      { "x-operator-signature": signPayoutAuthorization(env.secret, quote.orderId) },
    );
    assert.equal(legacyReview.status, 401);
    const reviewHeaders = freshHeaders(env.secret, "review", quote.orderId, "http-review-1");
    const reviewed = await postJson(
      `${env.base}/orders/${quote.orderId}/review`,
      { action: "refund", reason: "wrong amount", txid: "btc-refund-http" },
      reviewHeaders,
    );
    assert.equal(reviewed.status, 200);
    const reviewedOrder = (await reviewed.json()) as {
      status: string;
      refundTxid: string;
      reviewResolution: string;
    };
    assert.equal(reviewedOrder.status, "expired");
    assert.equal(reviewedOrder.refundTxid, "btc-refund-http");
    assert.equal(reviewedOrder.reviewResolution, "refunded");

    const pauseHeaders = freshHeaders(env.secret, "pause", "payout-control", "http-pause-1");
    const pause = await postJson(
      `${env.base}/payouts/pause`,
      { reason: "maintenance window" },
      pauseHeaders,
    );
    assert.equal(pause.status, 200);
    assert.equal(((await pause.json()) as { paused: boolean }).paused, true);
    const status = await fetch(`${env.base}/payouts/status`);
    assert.equal(status.status, 200);
    assert.equal(((await status.json()) as { paused: boolean; reason: string }).paused, true);

    const resumeHeaders = freshHeaders(env.secret, "resume", "payout-control", "http-resume-1");
    const resume = await postJson(`${env.base}/payouts/resume`, {}, resumeHeaders);
    assert.equal(resume.status, 200);
    assert.equal(((await resume.json()) as { paused: boolean }).paused, false);

    const reportNoAuth = await fetch(`${env.base}/reconciliation`);
    assert.equal(reportNoAuth.status, 401);
    const reportHeaders = freshHeaders(env.secret, "report", "reconciliation", "http-report-1");
    const reportResponse = await fetch(`${env.base}/reconciliation`, { headers: reportHeaders });
    assert.equal(reportResponse.status, 200);
    const report = (await reportResponse.json()) as {
      orderCount: number;
      statusCounts: Record<string, number>;
      refunds: number;
    };
    assert.equal(report.orderCount, 1);
    assert.equal(report.statusCounts.expired, 1);
    assert.equal(report.refunds, 1);

    const auditText = await readFile(auditPath, "utf8");
    const events = readAuditEvents(auditPath);
    assert.ok(events.some((event) => event.type === "review_resolved"));
    assert.ok(events.some((event) => event.type === "payouts_paused"));
    assert.ok(events.some((event) => event.type === "payouts_resumed"));
    assert.equal(auditText.includes(env.secret), false);
    assert.equal(auditText.includes(reviewHeaders["x-operator-signature"]!), false);
  } finally {
    await env.server.stop();
  }
});

test("HTTP quote rate limit returns 429 and leaves health open", async () => {
  const env = await startEnv({ rateLimit: { limit: 2, windowMs: 60_000 } });
  try {
    for (let i = 0; i < 2; i += 1) {
      const response = await postJson(`${env.base}/quote`, {
        nightowlAddress: env.address,
        nightowlUnits: UNIT.toString(),
      });
      assert.equal(response.status, 200);
    }
    const limited = await postJson(`${env.base}/quote`, {
      nightowlAddress: env.address,
      nightowlUnits: UNIT.toString(),
    });
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get("retry-after")) >= 1);
    assert.deepEqual(await limited.json(), {
      error: "rate limit exceeded",
      code: "rate_limited",
    });
    const health = await fetch(`${env.base}/health`);
    assert.equal(health.status, 200);
  } finally {
    await env.server.stop();
  }
});

test("background monitor records audit events and sends webhook alerts", async () => {
  const directory = await tempDir();
  const auditPath = join(directory, "monitor-audit.jsonl");
  const webhookBodies: Array<Record<string, unknown>> = [];
  const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    if (typeof init?.body === "string") {
      webhookBodies.push(JSON.parse(init.body) as Record<string, unknown>);
    }
    return new Response("ok", { status: 200 });
  }) as typeof fetch;
  const env = await startEnv({
    auditPath,
    monitorIntervalMs: 10,
    webhookUrl: "https://alerts.invalid/hook",
    webhookFetch: fakeFetch,
  });
  try {
    const quoteResponse = await postJson(`${env.base}/quote`, {
      nightowlAddress: env.address,
      nightowlUnits: UNIT.toString(),
    });
    assert.equal(quoteResponse.status, 200);
    const quote = (await quoteResponse.json()) as { orderId: string; btcAddress: string; sats: number };
    (env.watcher as MockBtcWatcher).record({
      txid: "btc-monitor-1",
      address: quote.btcAddress,
      sats: quote.sats,
      confirmations: 3,
    });

    await waitFor(async () => {
      const events = readAuditEvents(auditPath);
      return events.some(
        (event) => event.orderId === quote.orderId && event.type === "monitor_status_changed",
      );
    });
    assert.equal(env.server.desk.getOrder(quote.orderId).status, "paid");
    await waitFor(() =>
      webhookBodies.some(
        (event) => event.type === "monitor_status_changed" && event.orderId === quote.orderId,
      ),
    );
    assert.equal(JSON.stringify(webhookBodies).includes(env.secret), false);
  } finally {
    await env.server.stop();
  }
});

test("background monitor alerts through audit and webhook for a stale pending payout", async () => {
  const directory = await tempDir();
  const statePath = join(directory, "stale-orders.json");
  const auditPath = join(directory, "stale-audit.jsonl");
  const webhookBodies: Array<Record<string, unknown>> = [];
  const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    if (typeof init?.body === "string") {
      webhookBodies.push(JSON.parse(init.body) as Record<string, unknown>);
    }
    return new Response("ok", { status: 200 });
  }) as typeof fetch;

  const first = await startEnv({ statePath, now: () => START });
  let orderId = "";
  try {
    const quoteResponse = await postJson(`${first.base}/quote`, {
      nightowlAddress: first.address,
      nightowlUnits: UNIT.toString(),
    });
    assert.equal(quoteResponse.status, 200);
    const quote = (await quoteResponse.json()) as { orderId: string; btcAddress: string; sats: number };
    orderId = quote.orderId;
    (first.watcher as MockBtcWatcher).record({
      txid: "btc-stale-monitor-1",
      address: quote.btcAddress,
      sats: quote.sats,
      confirmations: 3,
    });
    const paidResponse = await fetch(`${first.base}/orders/${quote.orderId}`);
    assert.equal(((await paidResponse.json()) as { status: string }).status, "paid");
  } finally {
    await first.server.stop();
  }

  const stored = JSON.parse(await readFile(statePath, "utf8")) as {
    orders: Array<Record<string, unknown>>;
  };
  const order = stored.orders.find((entry) => entry.orderId === orderId)!;
  order.status = "paid";
  order.paidAt = START;
  order.payoutAttempt = {
    id: "stale-crash-attempt",
    startedAt: START - 600_000,
    status: "pending",
    txid: null,
  };
  await writeFile(statePath, `${JSON.stringify(stored, null, 2)}\n`);

  const second = await startEnv({
    statePath,
    secret: first.secret,
    watcher: first.watcher,
    auditPath,
    monitorIntervalMs: 10,
    webhookUrl: "https://alerts.invalid/hook",
    webhookFetch: fakeFetch,
  });
  try {
    await waitFor(async () => {
      const events = readAuditEvents(auditPath);
      return events.some(
        (event) =>
          event.type === "monitor_payout_pending_too_long" &&
          event.orderId === orderId &&
          event.details?.attemptId === "stale-crash-attempt",
      );
    });
    await waitFor(() =>
      webhookBodies.some(
        (event) =>
          event.type === "monitor_payout_pending_too_long" && event.orderId === orderId,
      ),
    );
    const alert = readAuditEvents(auditPath).find(
      (event) =>
        event.type === "monitor_payout_pending_too_long" && event.orderId === orderId,
    );
    assert.equal(alert?.details?.attemptId, "stale-crash-attempt");
    assert.equal(alert?.details?.thresholdMs, 300_000);
    assert.equal(second.server.desk.getOrder(orderId).status, "review_required");
    await new Promise((resolve) => setTimeout(resolve, 40));
    const alerts = readAuditEvents(auditPath).filter(
      (event) =>
        event.type === "monitor_payout_pending_too_long" && event.orderId === orderId,
    );
    assert.equal(alerts.length, 1);
  } finally {
    await second.server.stop();
  }
});

test("real payouts require fresh operator auth and a treasury balance check", async () => {
  const secret = randomBytes(32).toString("hex");
  const base: BtcDeskServerOptions = {
    host: "127.0.0.1",
    port: 0,
    env: { [OPERATOR_SECRET_ENV]: secret },
    priceSatsPerNightowl: PRICE,
    maxSatsPerOrder: MAX_SATS,
    minConfirmations: 3,
    watcher: new MockBtcWatcher(),
    payout: async () => ({ txid: "real-payout" }),
    realPayout: true,
    newBtcAddress: () => "mockbtc1qrealonly",
    now: () => START,
  };
  const expectBadConfig = async (promise: Promise<unknown>, message: RegExp): Promise<void> => {
    await assert.rejects(promise, (error: unknown) => {
      assert.ok(error instanceof ChainError);
      assert.equal(error.code, "bad_config");
      assert.match(error.message, message);
      return true;
    });
  };

  await expectBadConfig(startBtcDeskServer(base), /treasury balance check/);
  await expectBadConfig(
    startBtcDeskServer({ ...base, treasuryBalance: async () => UNIT, allowLegacyAuthForTests: true }),
    /fresh operator auth/,
  );
  await expectBadConfig(
    startBtcDeskServer({ ...base, treasuryBalance: async () => UNIT }),
    /payout broadcast lookup/,
  );
  const payoutBroadcastLookup = {
    async headHeight() {
      return 1;
    },
    async scan(_attemptId: string, fromHeight: number) {
      return {
        found: false as const,
        fromHeight,
        toHeight: 1,
        headHash: "ab".repeat(32),
      };
    },
  };
  await expectBadConfig(
    startBtcDeskServer({
      ...base,
      treasuryBalance: async () => UNIT,
      payoutBroadcastLookup,
    }),
    /payout transaction lookup/,
  );
  const payoutTransactionLookup = {
    async getTransaction() {
      return null;
    },
  };
  await expectBadConfig(
    startBtcDeskServer({
      ...base,
      treasuryBalance: async () => UNIT,
      payoutBroadcastLookup,
      payoutTransactionLookup,
    }),
    /refund transaction lookup/,
  );
  const refundTransactionLookup = {
    async getTransaction() {
      return null;
    },
  };

  const server = await startBtcDeskServer({
    ...base,
    treasuryBalance: async () => UNIT,
    payoutBroadcastLookup,
    payoutTransactionLookup,
    refundTransactionLookup,
  });
  try {
    const baseUrl = `http://127.0.0.1:${server.port}`;
    const legacy = await postJson(
      `${baseUrl}/payouts/pause`,
      { reason: "test" },
      { "x-operator-signature": signPayoutAuthorization(secret, "payout-control") },
    );
    assert.equal(legacy.status, 401);
    const headers = freshHeaders(secret, "pause", "payout-control", "real-payout-pause-1");
    const paused = await postJson(`${baseUrl}/payouts/pause`, { reason: "test" }, headers);
    assert.equal(paused.status, 200);
  } finally {
    await server.stop();
  }
});

test("server reads payout allowlist and limit env and rejects bad limit values", async () => {
  const secret = randomBytes(32).toString("hex");
  const allowed = generateKeyPair().address;
  const other = generateKeyPair().address;
  const env = await startEnv({
    secret,
    rateLimit: false,
    env: {
      [OPERATOR_SECRET_ENV]: secret,
      NIGHTOWL_BTC_DESK_ALLOWED_NIGHTOWL_ADDRESSES: allowed,
      NIGHTOWL_BTC_DESK_MAX_PAYOUT_UNITS: UNIT.toString(),
      NIGHTOWL_BTC_DESK_PAYOUT_WINDOW_MS: "60000",
    },
  });
  try {
    const blocked = await postJson(`${env.base}/quote`, {
      nightowlAddress: other,
      nightowlUnits: UNIT.toString(),
    });
    assert.equal(blocked.status, 400);
    assert.equal(((await blocked.json()) as { code: string }).code, "address_not_allowed");
    const ok = await postJson(`${env.base}/quote`, {
      nightowlAddress: allowed,
      nightowlUnits: UNIT.toString(),
    });
    assert.equal(ok.status, 200);
  } finally {
    await env.server.stop();
  }

  await assert.rejects(
    startEnv({
      secret,
      env: { [OPERATOR_SECRET_ENV]: secret, NIGHTOWL_BTC_DESK_MAX_PAYOUT_UNITS: "0" },
    }),
    (error: unknown) => error instanceof ChainError && error.code === "bad_config",
  );
});

test("operator routes require timestamp and nonce headers by default", async () => {
  const env = await startEnv({ now: () => START });
  try {
    const quoteResponse = await postJson(`${env.base}/quote`, {
      nightowlAddress: env.address,
      nightowlUnits: UNIT.toString(),
    });
    assert.equal(quoteResponse.status, 200);
    const quote = (await quoteResponse.json()) as { orderId: string };
    const routes: Array<{
      action: "payout" | "review" | "pause" | "resume" | "report";
      target: string;
      path: string;
      body?: unknown;
    }> = [
      { action: "payout", target: quote.orderId, path: `/orders/${quote.orderId}/payout` },
      {
        action: "review",
        target: quote.orderId,
        path: `/orders/${quote.orderId}/review`,
        body: { action: "reject", reason: "test" },
      },
      { action: "pause", target: "payout-control", path: "/payouts/pause", body: { reason: "test" } },
      { action: "resume", target: "payout-control", path: "/payouts/resume", body: {} },
      { action: "report", target: "reconciliation", path: "/reconciliation" },
    ];
    for (const route of routes) {
      const signature = signOperatorRequest(
        env.secret,
        route.action,
        route.target,
        START,
        `route-headers-${route.action}-1`,
      );
      const response =
        route.body === undefined
          ? await fetch(`${env.base}${route.path}`, {
              method: route.action === "report" ? "GET" : "POST",
              headers: { "x-operator-signature": signature },
            })
          : await postJson(`${env.base}${route.path}`, route.body, {
              "x-operator-signature": signature,
            });
      assert.equal(response.status, 401, `${route.action} requires timestamp and nonce`);
      assert.equal(
        ((await response.json()) as { code: string }).code,
        "invalid_operator_authorization",
      );
    }
    const legacy = await fetch(`${env.base}/orders/${quote.orderId}/payout`, {
      method: "POST",
      headers: { "x-operator-signature": signPayoutAuthorization(env.secret, quote.orderId) },
    });
    assert.equal(legacy.status, 401, "legacy payout signatures are rejected by default");
  } finally {
    await env.server.stop();
  }
});

test("a fresh-auth nonce cannot be replayed after a server restart", async () => {
  const directory = await tempDir();
  const statePath = join(directory, "orders.json");
  const secret = randomBytes(32).toString("hex");
  const first = await startEnv({ secret, statePath, now: () => START });
  try {
    const headers = freshHeaders(secret, "pause", "payout-control", "restart-replay-nonce-1");
    const paused = await postJson(`${first.base}/payouts/pause`, { reason: "before restart" }, headers);
    assert.equal(paused.status, 200);
  } finally {
    await first.server.stop();
  }

  const second = await startEnv({ secret, statePath, now: () => START });
  try {
    const replayHeaders = freshHeaders(secret, "pause", "payout-control", "restart-replay-nonce-1");
    const replay = await postJson(
      `${second.base}/payouts/pause`,
      { reason: "after restart" },
      replayHeaders,
    );
    assert.equal(replay.status, 401);
    assert.equal(
      ((await replay.json()) as { code: string }).code,
      "invalid_operator_authorization",
    );

    const fresh = freshHeaders(secret, "pause", "payout-control", "restart-replay-nonce-2");
    const pausedAgain = await postJson(`${second.base}/payouts/pause`, { reason: "new nonce" }, fresh);
    assert.equal(pausedAgain.status, 200);
  } finally {
    await second.server.stop();
  }
});

test("allowLegacyAuthForTests allows legacy payout signatures in tests", async () => {
  const env = await startEnv({ allowLegacyAuthForTests: true });
  try {
    const quoteResponse = await postJson(`${env.base}/quote`, {
      nightowlAddress: env.address,
      nightowlUnits: UNIT.toString(),
    });
    assert.equal(quoteResponse.status, 200);
    const quote = (await quoteResponse.json()) as { orderId: string; btcAddress: string; sats: number };
    (env.watcher as MockBtcWatcher).record({
      txid: "btc-legacy-opt-out-1",
      address: quote.btcAddress,
      sats: quote.sats,
      confirmations: 3,
    });
    const paid = await fetch(`${env.base}/orders/${quote.orderId}`);
    assert.equal(((await paid.json()) as { status: string }).status, "paid");
    const payout = await fetch(`${env.base}/orders/${quote.orderId}/payout`, {
      method: "POST",
      headers: { "x-operator-signature": signPayoutAuthorization(env.secret, quote.orderId) },
    });
    assert.equal(payout.status, 200);
    assert.equal(((await payout.json()) as { status: string }).status, "paid_out");
  } finally {
    await env.server.stop();
  }
});

test("watcher outage fails closed on status and payout without sending NIGHTOWL", async () => {
  const base = new MockBtcWatcher();
  let failing = false;
  const watcher: BtcWatcher = {
    async observe(address, expectedSats) {
      if (failing) throw new ChainError("watcher down", "watcher_unavailable");
      return base.observe(address, expectedSats);
    },
    async observeAll(address): Promise<BtcPaymentObservation[]> {
      if (failing) throw new ChainError("watcher down", "watcher_unavailable");
      const one = await base.observe(address);
      return one === null ? [] : [one];
    },
  };
  const env = await startEnv({ watcher, allowLegacyAuthForTests: true });
  try {
    const quoteResponse = await postJson(`${env.base}/quote`, {
      nightowlAddress: env.address,
      nightowlUnits: UNIT.toString(),
    });
    const quote = (await quoteResponse.json()) as { orderId: string; btcAddress: string; sats: number };
    base.record({
      txid: "btc-outage-1",
      address: quote.btcAddress,
      sats: quote.sats,
      confirmations: 3,
    });
    const paidResponse = await fetch(`${env.base}/orders/${quote.orderId}`);
    assert.equal(((await paidResponse.json()) as { status: string }).status, "paid");

    failing = true;
    const statusResponse = await fetch(`${env.base}/orders/${quote.orderId}`);
    assert.equal(statusResponse.status, 503);
    assert.equal(((await statusResponse.json()) as { code: string }).code, "watcher_unavailable");

    const payoutResponse = await proxyPost(`${env.base}/orders/${quote.orderId}/payout`, {
      "x-operator-signature": signPayoutAuthorization(env.secret, quote.orderId),
    });
    assert.equal(payoutResponse.status, 503);
    assert.equal(((await payoutResponse.json()) as { code: string }).code, "watcher_unavailable");
    assert.equal(env.payouts.length, 0);
  } finally {
    await env.server.stop();
  }
});

async function proxyPost(url: string, headers: Record<string, string>): Promise<Response> {
  return fetch(url, { method: "POST", headers });
}

test("durable address index avoids address reuse after the order file is lost", async () => {
  const directory = await tempDir();
  const statePath = join(directory, "orders.json");
  const addressIndexPath = join(directory, "address-index.json");
  let nextOrder = 0;
  const first = await startEnv({
    watchOnlyXpub: WATCH_ONLY_ZPUB,
    statePath,
    addressIndexPath,
    newOrderId: () => `order-a-${++nextOrder}`,
  });
  try {
    const quote = await postJson(`${first.base}/quote`, {
      nightowlAddress: first.address,
      nightowlUnits: UNIT.toString(),
    });
    assert.equal(((await quote.json()) as { btcAddress: string }).btcAddress, WATCH_ONLY_ADDRESS_0);
  } finally {
    await first.server.stop();
  }

  await unlink(statePath);
  const second = await startEnv({
    watchOnlyXpub: WATCH_ONLY_ZPUB,
    statePath,
    addressIndexPath,
    newOrderId: () => `order-b-${++nextOrder}`,
  });
  try {
    const quote = await postJson(`${second.base}/quote`, {
      nightowlAddress: second.address,
      nightowlUnits: UNIT.toString(),
    });
    assert.equal(((await quote.json()) as { btcAddress: string }).btcAddress, WATCH_ONLY_ADDRESS_1);
  } finally {
    await second.server.stop();
  }
});
