import assert from "node:assert/strict";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import {
  BtcDeskAuditLog,
  buildReconciliationReport,
  createWebhookNotifier,
  readAuditEvents,
} from "../src/btc-desk-audit.ts";
import type { BtcDeskEvent, ReconciliationInputOrder } from "../src/btc-desk-audit.ts";
import { tempDir } from "./helpers.ts";

test("audit log appends JSON lines and reads back valid events", async () => {
  const directory = await tempDir();
  const path = join(directory, "nested", "audit.jsonl");
  let now = 1000;
  const seen: BtcDeskEvent[] = [];
  const log = new BtcDeskAuditLog({
    path,
    secret: "test-audit-secret",
    now: () => now++,
    onEvent: (event) => {
      seen.push(event);
    },
  });

  log.record("order_created", "order-1", { sats: 100_000 });
  log.record("status_changed", "order-1", { from: "confirming", to: "paid" });

  const events = log.readEvents();
  assert.equal(events.length, 2);
  assert.equal(events[0]?.at, 1000);
  assert.equal(events[0]?.type, "order_created");
  assert.equal(events[0]?.orderId, "order-1");
  assert.deepEqual(events[0]?.details, { sats: 100_000 });
  assert.equal(events[0]?.seq, 1);
  assert.match(events[0]?.mac ?? "", /^[0-9a-f]{64}$/);
  assert.equal(events[1]?.seq, 2);
  assert.equal(events[1]?.type, "status_changed");
  assert.deepEqual(seen, events);
  assert.deepEqual(readAuditEvents(path), events);

  const text = await readFile(path, "utf8");
  assert.equal(text.trim().split("\n").length, 2);
  assert.equal(text.includes("secret"), false);
});

test("audit log ignores malformed lines and bad alert callbacks", async () => {
  const directory = await tempDir();
  const path = join(directory, "audit.jsonl");
  await writeFile(
    path,
    [
      "not json",
      JSON.stringify({ at: "bad", type: "x", orderId: null }),
      JSON.stringify({ at: 1, type: "order_created", orderId: "order-1" }),
      "",
      "{broken",
      JSON.stringify({ at: 2, type: "payout_sent", orderId: null, details: { txid: "abc" } }),
    ].join("\n"),
    "utf8",
  );
  await chmod(path, 0o600);

  assert.deepEqual(readAuditEvents(path), [
    { at: 1, type: "order_created", orderId: "order-1" },
    { at: 2, type: "payout_sent", orderId: null, details: { txid: "abc" } },
  ]);
  assert.deepEqual(readAuditEvents(join(directory, "missing.jsonl")), []);

  let syncCalls = 0;
  let asyncCalls = 0;
  const syncLog = new BtcDeskAuditLog({
    secret: "test-audit-secret",
    onEvent: () => {
      syncCalls += 1;
      throw new Error("sync alert failure");
    },
  });
  assert.doesNotThrow(() => syncLog.record("order_created", "order-1"));
  assert.equal(syncCalls, 1);

  const asyncLog = new BtcDeskAuditLog({
    secret: "test-audit-secret",
    onEvent: async () => {
      asyncCalls += 1;
      throw new Error("async alert failure");
    },
  });
  assert.doesNotThrow(() => asyncLog.record("order_created", "order-1"));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(asyncCalls, 1);
});

test("webhook notifier posts events and fails on HTTP or timeout", async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const notifier = createWebhookNotifier({
    url: "https://alerts.example.test/hook",
    fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return new Response("ok", { status: 200 });
    }) as typeof fetch,
  });
  const event: BtcDeskEvent = {
    at: 10,
    type: "order_review_required",
    orderId: "order-1",
    details: { reason: "reorg" },
  };
  await notifier(event);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, "https://alerts.example.test/hook");
  assert.equal(calls[0]?.init.method, "POST");
  assert.deepEqual(calls[0]?.init.headers, { "content-type": "application/json" });
  assert.equal(calls[0]?.init.body, JSON.stringify(event));

  const failing = createWebhookNotifier({
    url: "https://alerts.example.test/hook",
    fetchImpl: (async () => new Response("bad", { status: 503 })) as typeof fetch,
  });
  await assert.rejects(failing(event), /HTTP 503/);

  const timingOut = createWebhookNotifier({
    url: "https://alerts.example.test/hook",
    timeoutMs: 20,
    fetchImpl: ((_url: string | URL | Request, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      })) as typeof fetch,
  });
  await assert.rejects(timingOut(event), /timed out after 20 ms/);

  assert.throws(() => createWebhookNotifier({ url: "  " }), /must not be empty/);
  assert.throws(
    () => createWebhookNotifier({ url: "https://example.test", timeoutMs: 0 }),
    /positive whole number/,
  );
});

test("reconciliation report totals orders and events in a time range", () => {
  const orders: ReconciliationInputOrder[] = [
    {
      orderId: "order-1",
      status: "paid_out",
      sats: 100_000,
      nightowlUnits: "100000000",
      btcTxid: "btc-1",
      payoutTxid: "pay-1",
      createdAt: 100,
    },
    {
      orderId: "order-2",
      status: "paid",
      sats: 50_000,
      nightowlUnits: "50000000",
      btcTxid: "btc-2",
      payoutTxid: null,
      createdAt: 200,
    },
    {
      orderId: "order-3",
      status: "review_required",
      sats: 25_000,
      nightowlUnits: "25000000",
      btcTxid: null,
      payoutTxid: null,
      reorgHold: true,
      createdAt: 300,
    },
    {
      orderId: "order-4",
      status: "expired",
      sats: 10_000,
      nightowlUnits: "10000000",
      btcTxid: null,
      payoutTxid: null,
      refundTxid: "refund-4",
      createdAt: 400,
    },
  ];
  const events: BtcDeskEvent[] = [
    { at: 150, type: "status_changed", orderId: "order-1" },
    { at: 250, type: "payout_sent", orderId: "order-1", details: { txid: "pay-1" } },
    { at: 350, type: "refund_sent", orderId: "order-4" },
    { at: 450, type: "refund_sent", orderId: null },
  ];

  const all = buildReconciliationReport(orders, events);
  assert.equal(all.from, null);
  assert.equal(all.to, 450);
  assert.equal(all.orderCount, 4);
  assert.deepEqual(all.statusCounts, {
    paid_out: 1,
    paid: 1,
    review_required: 1,
    expired: 1,
  });
  assert.equal(all.satsPaid, 150_000);
  assert.equal(all.satsPaidOut, 100_000);
  assert.equal(all.nightowlUnitsPaidOut, "100000000");
  assert.equal(all.nightowlUnitsPending, "75000000");
  assert.equal(all.reviewRequired, 1);
  assert.equal(all.reorgHolds, 1);
  assert.equal(all.refunds, 2);
  assert.equal(all.payouts, 1);
  assert.equal(all.events, 4);

  const middle = buildReconciliationReport(orders, events, { from: 200, to: 350 });
  assert.equal(middle.from, 200);
  assert.equal(middle.to, 350);
  assert.equal(middle.orderCount, 2);
  assert.deepEqual(middle.statusCounts, { paid: 1, review_required: 1 });
  assert.equal(middle.satsPaid, 50_000);
  assert.equal(middle.satsPaidOut, 0);
  assert.equal(middle.events, 2);
  assert.equal(middle.refunds, 1);

  const empty = buildReconciliationReport([], []);
  assert.equal(empty.from, null);
  assert.equal(empty.to, 0);
  assert.equal(empty.orderCount, 0);
  assert.deepEqual(empty.statusCounts, {});
  assert.equal(empty.satsPaid, 0);
  assert.equal(empty.refunds, 0);
  assert.equal(empty.events, 0);
});
