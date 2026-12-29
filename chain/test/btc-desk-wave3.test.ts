import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { MockBtcWatcher, OPERATOR_SECRET_ENV } from "../src/btc-desk.ts";
import {
  BtcDeskAuditAnchor,
  buildHeartbeatPayload,
  startBtcDeskHeartbeat,
} from "../src/btc-desk-heartbeat.ts";
import type {
  AnchorAlert,
  HeartbeatPayload,
} from "../src/btc-desk-heartbeat.ts";
import { BtcDeskAuditLog, verifyAuditLog } from "../src/btc-desk-audit.ts";
import { startBtcDeskServer } from "../src/btc-desk-server.ts";
import type { BtcDeskServerOptions } from "../src/btc-desk-server.ts";
import { generateKeyPair } from "../src/crypto.ts";
import { ChainError } from "../src/errors.ts";
import { UNIT } from "../src/units.ts";
import { tempDir } from "./helpers.ts";

const PRICE = 100_000n;
const MAX_SATS = 150_000;
const START = 1_700_000_000_000;
const ZERO_MAC = "0".repeat(64);

async function waitFor(
  check: () => boolean | Promise<boolean>,
  message = "condition",
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`timed out waiting for ${message}`);
}

test("heartbeat sender posts counts and audit head, records generic failure, and stops", async () => {
  const directory = await tempDir();
  const auditPath = join(directory, "audit.jsonl");
  const secret = randomBytes(32).toString("hex");
  let now = 1000;
  const auditLog = new BtcDeskAuditLog({ path: auditPath, secret, now: () => now++ });
  auditLog.record("order_created", "order-1");
  auditLog.record("status_changed", "order-1");
  const head = auditLog.head();
  assert.equal(head.ok, true);
  assert.equal(head.seq, 2);

  const desk = {
    getPayoutControl: () => ({ paused: true }),
    listHolds: () => [{ orderId: "order-1" }, { orderId: "order-2" }],
  };
  const url = "https://heartbeat.example.test/hook?token=supersecret";
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fakeFetch = (async (callUrl: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(callUrl), init: init ?? {} });
    return new Response("ok", { status: 200 });
  }) as typeof fetch;
  const heartbeat = startBtcDeskHeartbeat({
    url,
    intervalMs: 60_000,
    fetchImpl: fakeFetch,
    now: () => START,
    desk,
    auditLog,
  });
  try {
    assert.equal(await heartbeat.sendOnce(), true);
  } finally {
    heartbeat.stop();
  }
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, url);
  assert.equal(calls[0]?.init.method, "POST");
  assert.deepEqual(calls[0]?.init.headers, { "content-type": "application/json" });
  const body = JSON.parse(String(calls[0]?.init.body)) as HeartbeatPayload;
  assert.deepEqual(body, {
    service: "nightowl-btc-desk",
    status: "ok",
    at: START,
    paused: true,
    openHolds: 2,
    audit: { seq: head.seq, mac: head.mac },
    auditOk: true,
  });
  const bodyText = JSON.stringify(body);
  assert.equal(bodyText.includes(secret), false);
  assert.equal(bodyText.includes("supersecret"), false);
  assert.equal(bodyText.includes("orderId"), false);

  // A send failure records one generic event without the URL or error text.
  const failurePath = join(directory, "failure-audit.jsonl");
  let failureNow = 2000;
  const failureLog = new BtcDeskAuditLog({
    path: failurePath,
    secret,
    now: () => failureNow++,
  });
  failureLog.record("order_created", "order-1");
  const failingHeartbeat = startBtcDeskHeartbeat({
    url,
    intervalMs: 60_000,
    fetchImpl: (async () => {
      throw new Error(`network failed for ${url} with ${secret}`);
    }) as typeof fetch,
    now: () => START,
    desk,
    auditLog: failureLog,
  });
  try {
    assert.equal(await failingHeartbeat.sendOnce(), false);
  } finally {
    failingHeartbeat.stop();
  }
  const events = failureLog.readEvents();
  assert.equal(events.length, 2);
  assert.equal(events[1]?.type, "heartbeat_failed");
  assert.equal(events[1]?.orderId, null);
  assert.deepEqual(events[1]?.details, { error: "heartbeat send failed" });
  const failureText = await readFile(failurePath, "utf8");
  assert.equal(failureText.includes(secret), false);
  assert.equal(failureText.includes("supersecret"), false);
  assert.equal(failureText.includes("network failed"), false);
  assert.equal(failureLog.head().seq, 2);

  // Non-2xx responses are also failures.
  const badStatusHeartbeat = startBtcDeskHeartbeat({
    url,
    intervalMs: 60_000,
    fetchImpl: (async () => new Response("bad", { status: 503 })) as typeof fetch,
    desk,
    auditLog: failureLog,
  });
  try {
    assert.equal(await badStatusHeartbeat.sendOnce(), false);
  } finally {
    badStatusHeartbeat.stop();
  }
  assert.equal(failureLog.readEvents().filter((event) => event.type === "heartbeat_failed").length, 2);
  assert.equal(failureLog.head().seq, 3);
});

test("outside audit anchor refuses an unconfirmed first pin and detects a deleted tail", async () => {
  const directory = await tempDir();
  const auditPath = join(directory, "audit.jsonl");
  const anchorPath = join(directory, "outside-storage", "anchor.json");
  const secret = randomBytes(32).toString("hex");
  let auditNow = 1000;
  const auditLog = new BtcDeskAuditLog({ path: auditPath, secret, now: () => auditNow++ });
  auditLog.record("order_created", "order-1");
  auditLog.record("status_changed", "order-1");
  auditLog.record("payout_confirmed", "order-1");
  const verified = verifyAuditLog(auditPath, { secret });
  assert.equal(verified.ok, true);
  assert.equal(verified.head.seq, 3);

  let clock = 10_000;
  const alerts: AnchorAlert[] = [];
  const anchor = new BtcDeskAuditAnchor({
    path: anchorPath,
    now: () => clock,
    maxSilenceMs: 1_000,
    onAlert: (alert) => {
      alerts.push(alert);
    },
  });
  const desk = {
    getPayoutControl: () => ({ paused: true }),
    listHolds: () => [{ orderId: "order-1" }],
  };
  const payload = buildHeartbeatPayload(desk, auditLog, clock);
  assert.deepEqual(payload, {
    service: "nightowl-btc-desk",
    status: "ok",
    at: clock,
    paused: true,
    openHolds: 1,
    audit: verified.head,
    auditOk: true,
  });

  // The first heartbeat cannot become the baseline by itself.
  let result = await anchor.receive(payload);
  assert.equal(result.ok, false);
  assert.equal(result.alerts[0]?.code, "anchor_not_confirmed");
  assert.equal(anchor.snapshot().anchor, null);
  assert.equal(existsSync(anchorPath), false);

  // A failed verify result does not set the baseline.
  result = await anchor.acceptVerifyResult({ ok: false, head: verified.head });
  assert.equal(result.ok, false);
  assert.equal(result.alerts[0]?.code, "audit_not_ok");
  assert.equal(anchor.snapshot().anchor, null);
  assert.equal(existsSync(anchorPath), false);

  // A valid GET /audit/verify result sets the first baseline and persists it.
  result = await anchor.acceptVerifyResult(verified);
  assert.equal(result.ok, true);
  assert.deepEqual(anchor.snapshot().anchor, verified.head);
  assert.equal(existsSync(anchorPath), true);
  const stored = JSON.parse(await readFile(anchorPath, "utf8")) as Record<string, unknown>;
  assert.equal(stored.seq, 3);
  assert.equal(stored.mac, verified.head.mac);
  assert.equal(JSON.stringify(stored).includes(secret), false);

  // The same pin is accepted and refreshes liveness.
  clock += 100;
  result = await anchor.receive(payload);
  assert.equal(result.ok, true);
  assert.deepEqual(result.alerts, []);
  assert.equal(anchor.snapshot().lastHeartbeatAt, clock);

  // Delete the tail event. The local log is still a valid shorter chain,
  // but the outside anchor sees the lower sequence and alerts.
  const fullText = await readFile(auditPath, "utf8");
  const lines = fullText.trim().split("\n");
  await writeFile(auditPath, `${lines.slice(0, 2).join("\n")}\n`, "utf8");
  const shortened = verifyAuditLog(auditPath, { secret });
  assert.equal(shortened.ok, true);
  assert.equal(shortened.head.seq, 2);
  const shortenedPayload = buildHeartbeatPayload(desk, auditLog, clock);
  assert.deepEqual(shortenedPayload.audit, shortened.head);
  assert.equal(shortenedPayload.auditOk, true);
  clock += 100;
  result = await anchor.receive(shortenedPayload);
  assert.equal(result.ok, false);
  assert.equal(result.alerts[0]?.code, "audit_seq_regressed");
  assert.deepEqual(result.alerts[0]?.expected, verified.head);
  assert.deepEqual(result.alerts[0]?.received, shortened.head);
  assert.deepEqual(anchor.snapshot().anchor, verified.head);

  // Same sequence with a different MAC alerts.
  result = await anchor.receive({
    ...payload,
    audit: { seq: 3, mac: "ff".repeat(32) },
  });
  assert.equal(result.ok, false);
  assert.equal(result.alerts[0]?.code, "audit_mac_changed");
  assert.deepEqual(anchor.snapshot().anchor, verified.head);

  // auditOk false alerts and never moves the anchor.
  result = await anchor.receive({ ...payload, auditOk: false });
  assert.equal(result.ok, false);
  assert.equal(result.alerts[0]?.code, "audit_not_ok");
  assert.deepEqual(anchor.snapshot().anchor, verified.head);

  // Restore the full log and append a fourth event: the anchor advances.
  await writeFile(auditPath, fullText, "utf8");
  const nextLog = new BtcDeskAuditLog({ path: auditPath, secret, now: () => auditNow++ });
  nextLog.record("review_resolved", "order-1");
  const nextPayload = buildHeartbeatPayload(desk, nextLog, clock);
  assert.equal(nextPayload.audit.seq, 4);
  clock += 100;
  result = await anchor.receive(nextPayload);
  assert.equal(result.ok, true);
  assert.deepEqual(anchor.snapshot().anchor, nextPayload.audit);

  // Missing heartbeats alert once, then reset after a new heartbeat.
  clock += 1_001;
  result = await anchor.checkTimeout();
  assert.equal(result.ok, false);
  assert.equal(result.alerts[0]?.code, "heartbeat_timeout");
  result = await anchor.checkTimeout();
  assert.equal(result.ok, true);
  assert.deepEqual(result.alerts, []);
  clock += 100;
  result = await anchor.receive(nextPayload);
  assert.equal(result.ok, true);
  clock += 1_001;
  result = await anchor.checkTimeout();
  assert.equal(result.ok, false);
  assert.equal(result.alerts[0]?.code, "heartbeat_timeout");

  // The anchor survives a restart from its own file.
  const reloaded = new BtcDeskAuditAnchor({
    path: anchorPath,
    now: () => clock,
    maxSilenceMs: 1_000,
  });
  assert.deepEqual(reloaded.snapshot().anchor, nextPayload.audit);
  assert.equal(reloaded.snapshot().timeoutAlerted, true);
  result = await reloaded.receive(shortenedPayload);
  assert.equal(result.ok, false);
  assert.equal(result.alerts[0]?.code, "audit_seq_regressed");
  result = await reloaded.receive({ service: "wrong" });
  assert.equal(result.ok, false);
  assert.equal(result.alerts[0]?.code, "heartbeat_invalid");
  assert.equal(alerts.length > 0, true);

  // Operator confirmation can set the first baseline; a bad head cannot.
  const operatorAnchor = new BtcDeskAuditAnchor({
    path: join(directory, "operator-anchor.json"),
    now: () => clock,
  });
  result = await operatorAnchor.confirmAnchor({ seq: 1, mac: "bad" });
  assert.equal(result.ok, false);
  assert.equal(result.alerts[0]?.code, "heartbeat_invalid");
  assert.equal(operatorAnchor.snapshot().anchor, null);
  result = await operatorAnchor.confirmAnchor({ seq: 0, mac: ZERO_MAC });
  assert.equal(result.ok, true);
  result = await operatorAnchor.receive({
    ...payload,
    audit: { seq: 0, mac: ZERO_MAC },
  });
  assert.equal(result.ok, true);

  const badPath = join(directory, "bad-anchor.json");
  await writeFile(badPath, "not json", "utf8");
  assert.throws(
    () => new BtcDeskAuditAnchor({ path: badPath }),
    (error: unknown) =>
      error instanceof ChainError &&
      error.code === "bad_config" &&
      /anchor file is invalid/.test(error.message),
  );
});

function serverOptions(extra: Partial<BtcDeskServerOptions> = {}): BtcDeskServerOptions {
  const secret = randomBytes(32).toString("hex");
  return {
    host: "127.0.0.1",
    port: 0,
    env: { [OPERATOR_SECRET_ENV]: secret },
    priceSatsPerNightowl: PRICE,
    maxSatsPerOrder: MAX_SATS,
    minConfirmations: 3,
    watcher: new MockBtcWatcher(),
    payout: async (instruction) => ({ txid: `payout-${instruction.orderId}` }),
    newBtcAddress: () => "mockbtc1qwave3",
    rateLimit: false,
    ...extra,
  };
}

test("server heartbeat sends audit head and counts on the interval and stops with the server", async () => {
  const directory = await tempDir();
  const auditPath = join(directory, "server-audit.jsonl");
  const secret = randomBytes(32).toString("hex");
  const options = serverOptions({
    env: { [OPERATOR_SECRET_ENV]: secret },
    auditPath,
    heartbeatUrl: "https://heartbeat.example.test/server?token=supersecret",
    heartbeatIntervalMs: 10,
  });
  const bodies: HeartbeatPayload[] = [];
  let calls = 0;
  options.heartbeatFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    calls += 1;
    bodies.push(JSON.parse(String(init?.body)) as HeartbeatPayload);
    return new Response("ok", { status: 200 });
  }) as typeof fetch;
  const server = await startBtcDeskServer(options);
  try {
    const base = `http://127.0.0.1:${server.port}`;
    const address = generateKeyPair().address;
    const quoteResponse = await fetch(`${base}/quote`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ nightowlAddress: address, nightowlUnits: UNIT.toString() }),
    });
    assert.equal(quoteResponse.status, 200);
    const quote = (await quoteResponse.json()) as { orderId: string; btcAddress: string; sats: number };
    (options.watcher as MockBtcWatcher).record({
      txid: "btc-heartbeat-hold-1",
      address: quote.btcAddress,
      sats: quote.sats - 1,
      confirmations: 3,
    });
    const holdResponse = await fetch(`${base}/orders/${quote.orderId}`);
    assert.equal(((await holdResponse.json()) as { status: string }).status, "review_required");

    await waitFor(() => bodies.some((body) => body.openHolds === 1), "heartbeat with one hold");
    const body = bodies.find((entry) => entry.openHolds === 1)!;
    assert.equal(body.service, "nightowl-btc-desk");
    assert.equal(body.status, "ok");
    assert.equal(typeof body.at, "number");
    assert.equal(body.paused, false);
    assert.equal(body.openHolds, 1);
    assert.equal(body.auditOk, true);
    assert.match(body.audit.mac, /^[0-9a-f]{64}$/);
    assert.ok(body.audit.seq > 0);
    const events = server.desk.readAuditEvents();
    assert.equal(
      events.some((event) => event.seq === body.audit.seq && event.mac === body.audit.mac),
      true,
    );
    const bodyText = JSON.stringify(body);
    assert.equal(bodyText.includes(secret), false);
    assert.equal(bodyText.includes("supersecret"), false);
    assert.equal(bodyText.includes(address), false);
    assert.equal(bodyText.includes(quote.orderId), false);
  } finally {
    await server.stop();
  }
  await new Promise((resolve) => setTimeout(resolve, 30));
  const afterStop = calls;
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(calls, afterStop, "the heartbeat timer must stop with the server");
});

test("heartbeat env config works, records failure events, and rejects bad values", async () => {
  const secret = randomBytes(32).toString("hex");
  const envBodies: HeartbeatPayload[] = [];
  const envServer = await startBtcDeskServer(
    serverOptions({
      env: {
        [OPERATOR_SECRET_ENV]: secret,
        NIGHTOWL_BTC_DESK_HEARTBEAT_URL: "https://heartbeat.example.test/env",
        NIGHTOWL_BTC_DESK_HEARTBEAT_INTERVAL_MS: "10",
      },
      heartbeatFetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        envBodies.push(JSON.parse(String(init?.body)) as HeartbeatPayload);
        return new Response("ok", { status: 200 });
      }) as typeof fetch,
    }),
  );
  try {
    await waitFor(() => envBodies.length >= 1, "env heartbeat");
    assert.equal(envBodies[0]?.service, "nightowl-btc-desk");
    assert.equal(envBodies[0]?.auditOk, true);
    assert.equal(JSON.stringify(envBodies).includes(secret), false);
  } finally {
    await envServer.stop();
  }

  const directory = await tempDir();
  const auditPath = join(directory, "failure-audit.jsonl");
  let failureCalls = 0;
  const failingServer = await startBtcDeskServer(
    serverOptions({
      env: { [OPERATOR_SECRET_ENV]: secret },
      auditPath,
      heartbeatUrl: "https://heartbeat.example.test/fail?token=supersecret",
      heartbeatIntervalMs: 10,
      heartbeatFetch: (async () => {
        failureCalls += 1;
        throw new Error(`cannot reach https://heartbeat.example.test/fail?token=supersecret ${secret}`);
      }) as typeof fetch,
    }),
  );
  try {
    await waitFor(
      () => failingServer.desk.readAuditEvents().some((event) => event.type === "heartbeat_failed"),
      "heartbeat_failed audit event",
    );
    await waitFor(() => failureCalls >= 2, "heartbeat retries after failure");
    const failure = failingServer.desk
      .readAuditEvents()
      .find((event) => event.type === "heartbeat_failed");
    assert.deepEqual(failure?.details, { error: "heartbeat send failed" });
    const auditText = await readFile(auditPath, "utf8");
    assert.equal(auditText.includes(secret), false);
    assert.equal(auditText.includes("supersecret"), false);
    assert.equal(auditText.includes("cannot reach"), false);
  } finally {
    await failingServer.stop();
  }

  await assert.rejects(
    startBtcDeskServer(
      serverOptions({
        env: { [OPERATOR_SECRET_ENV]: secret },
        heartbeatUrl: "ftp://heartbeat.example.test",
      }),
    ),
    (error: unknown) => error instanceof ChainError && error.code === "bad_config",
  );
  await assert.rejects(
    startBtcDeskServer(
      serverOptions({
        env: {
          [OPERATOR_SECRET_ENV]: secret,
          NIGHTOWL_BTC_DESK_HEARTBEAT_URL: "https://heartbeat.example.test",
          NIGHTOWL_BTC_DESK_HEARTBEAT_INTERVAL_MS: "0",
        },
      }),
    ),
    (error: unknown) =>
      error instanceof ChainError &&
      error.code === "bad_config" &&
      /heartbeatIntervalMs|positive whole number/.test(error.message),
  );
  await assert.rejects(
    startBtcDeskServer(
      serverOptions({
        env: {
          [OPERATOR_SECRET_ENV]: secret,
          NIGHTOWL_BTC_DESK_HEARTBEAT_URL: "https://heartbeat.example.test",
          NIGHTOWL_BTC_DESK_HEARTBEAT_INTERVAL_MS: "abc",
        },
      }),
    ),
    (error: unknown) => error instanceof ChainError && error.code === "bad_config",
  );
});
