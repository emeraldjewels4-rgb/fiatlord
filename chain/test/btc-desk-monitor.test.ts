import assert from "node:assert/strict";
import { test } from "node:test";
import { startBtcDeskMonitor } from "../src/btc-desk-monitor.ts";
import type { MonitorDesk, MonitorEvent, MonitorOrder } from "../src/btc-desk-monitor.ts";
import { ChainError } from "../src/errors.ts";

function deskWith(
  orders: MonitorOrder[],
  check: (orderId: string) => Promise<{ orderId: string; status: string }>,
): MonitorDesk {
  return {
    listOrders: () => orders.map((order) => ({ ...order })),
    checkPayment: check,
  };
}

test("monitor scans only open orders and reports status changes", async () => {
  const checked: string[] = [];
  const orders: MonitorOrder[] = [
    { orderId: "awaiting", status: "awaiting_payment" },
    { orderId: "confirming", status: "confirming" },
    { orderId: "paid", status: "paid" },
    { orderId: "reorg", status: "review_required", reorgHold: true },
    { orderId: "manual", status: "review_required" },
    { orderId: "done", status: "paid_out" },
    { orderId: "late", status: "expired" },
  ];
  const desk = deskWith(orders, async (orderId) => {
    checked.push(orderId);
    if (orderId === "confirming") return { orderId, status: "paid" };
    if (orderId === "reorg") return { orderId, status: "paid" };
    return { orderId, status: orders.find((o) => o.orderId === orderId)!.status };
  });
  const events: MonitorEvent[] = [];
  const monitor = startBtcDeskMonitor({
    desk,
    intervalMs: 60_000,
    concurrency: 1,
    onEvent: (event) => {
      events.push(event);
    },
  });
  try {
    await monitor.runOnce();
  } finally {
    monitor.stop();
  }
  assert.deepEqual(checked, ["awaiting", "confirming", "paid", "reorg"]);
  assert.deepEqual(events, [
    { type: "status_changed", orderId: "confirming", from: "confirming", to: "paid" },
    { type: "status_changed", orderId: "reorg", from: "review_required", to: "paid" },
  ]);
});

test("monitor catches one order failure and keeps checking the rest", async () => {
  const checked: string[] = [];
  const desk = deskWith(
    [
      { orderId: "a", status: "awaiting_payment" },
      { orderId: "b", status: "confirming" },
      { orderId: "c", status: "paid" },
    ],
    async (orderId) => {
      checked.push(orderId);
      if (orderId === "a") throw new ChainError("watcher unavailable", "watcher_unavailable");
      return { orderId, status: "paid" };
    },
  );
  const events: MonitorEvent[] = [];
  const monitor = startBtcDeskMonitor({
    desk,
    intervalMs: 60_000,
    concurrency: 1,
    onEvent: (event) => {
      events.push(event);
    },
  });
  try {
    await monitor.runOnce();
  } finally {
    monitor.stop();
  }
  assert.deepEqual(checked, ["a", "b", "c"]);
  assert.equal(events.length, 2);
  assert.deepEqual(events[0], {
    type: "check_failed",
    orderId: "a",
    from: "awaiting_payment",
    error: "watcher unavailable",
  });
  assert.deepEqual(events[1], { type: "status_changed", orderId: "b", from: "confirming", to: "paid" });
});

test("monitor bounds concurrency and skips overlapping runs", async () => {
  const orders: MonitorOrder[] = Array.from({ length: 8 }, (_, index) => ({
    orderId: `order-${index}`,
    status: "awaiting_payment",
  }));
  let active = 0;
  let maxActive = 0;
  let checks = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const desk = deskWith(orders, async (orderId) => {
    checks += 1;
    active += 1;
    maxActive = Math.max(maxActive, active);
    if (checks <= 3) await gate;
    active -= 1;
    return { orderId, status: "confirming" };
  });
  const monitor = startBtcDeskMonitor({ desk, intervalMs: 60_000, concurrency: 3 });
  try {
    const first = monitor.runOnce();
    const second = monitor.runOnce();
    release();
    await Promise.all([first, second]);
    await monitor.runOnce();
  } finally {
    monitor.stop();
  }
  assert.equal(maxActive, 3);
  assert.equal(checks, 16);
});

test("monitor alerts once when a pending payout attempt stays too long", async () => {
  const now = 1_700_000_000_000;
  const orders: MonitorOrder[] = [
    {
      orderId: "crash",
      status: "review_required",
      payoutAttemptId: "attempt-old",
      payoutAttemptStatus: "pending",
      payoutAttemptStartedAt: now - 120_000,
    },
    {
      orderId: "paid",
      status: "paid",
      payoutAttemptId: "attempt-paid",
      payoutAttemptStatus: "pending",
      payoutAttemptStartedAt: now - 60_000,
    },
    {
      orderId: "fresh",
      status: "paid",
      payoutAttemptId: "attempt-fresh",
      payoutAttemptStatus: "pending",
      payoutAttemptStartedAt: now - 1_000,
    },
    {
      orderId: "failed",
      status: "review_required",
      payoutAttemptId: "attempt-failed",
      payoutAttemptStatus: "failed",
      payoutAttemptStartedAt: now - 600_000,
    },
    {
      orderId: "done",
      status: "paid_out",
      payoutAttemptId: "attempt-done",
      payoutAttemptStatus: "confirmed",
      payoutAttemptStartedAt: now - 600_000,
    },
  ];
  const events: MonitorEvent[] = [];
  const monitor = startBtcDeskMonitor({
    desk: deskWith(orders, async (orderId) => ({
      orderId,
      status: orders.find((order) => order.orderId === orderId)!.status,
    })),
    intervalMs: 60_000,
    pendingPayoutAlertMs: 60_000,
    now: () => now,
    onEvent: (event) => {
      events.push(event);
    },
  });
  try {
    await monitor.runOnce();
    assert.deepEqual(events, [
      {
        type: "payout_attempt_pending_too_long",
        orderId: "crash",
        from: "review_required",
        attemptId: "attempt-old",
        startedAt: now - 120_000,
        ageMs: 120_000,
        thresholdMs: 60_000,
      },
      {
        type: "payout_attempt_pending_too_long",
        orderId: "paid",
        from: "paid",
        attemptId: "attempt-paid",
        startedAt: now - 60_000,
        ageMs: 60_000,
        thresholdMs: 60_000,
      },
    ]);

    await monitor.runOnce();
    assert.equal(events.length, 2, "the same attempt must alert only once");

    orders[0]!.payoutAttemptId = "attempt-retry";
    orders[0]!.payoutAttemptStartedAt = now - 61_000;
    await monitor.runOnce();
    assert.equal(events.length, 3);
    assert.equal(events[2]!.attemptId, "attempt-retry");

    orders[0]!.payoutAttemptId = "attempt-cleared";
    orders[0]!.payoutAttemptStartedAt = now - 1_000;
    await monitor.runOnce();
    orders[0]!.payoutAttemptId = "attempt-retry";
    orders[0]!.payoutAttemptStartedAt = now - 61_000;
    await monitor.runOnce();
    assert.equal(events.length, 4);
  } finally {
    monitor.stop();
  }
});

test("monitor can disable pending payout alerts", async () => {
  const now = 1_700_000_000_000;
  const events: MonitorEvent[] = [];
  const monitor = startBtcDeskMonitor({
    desk: deskWith(
      [
        {
          orderId: "crash",
          status: "review_required",
          payoutAttemptId: "attempt-old",
          payoutAttemptStatus: "pending",
          payoutAttemptStartedAt: now - 600_000,
        },
      ],
      async (orderId) => ({ orderId, status: "review_required" }),
    ),
    intervalMs: 60_000,
    pendingPayoutAlertMs: 0,
    now: () => now,
    onEvent: (event) => {
      events.push(event);
    },
  });
  try {
    await monitor.runOnce();
  } finally {
    monitor.stop();
  }
  assert.deepEqual(events, []);
});

test("monitor validates config and supports timer run and stop", async () => {
  const desk = deskWith([{ orderId: "one", status: "awaiting_payment" }], async (orderId) => ({
    orderId,
    status: "confirming",
  }));
  assert.throws(
    () => startBtcDeskMonitor({ desk, intervalMs: 0 }),
    (error: unknown) => error instanceof ChainError && error.code === "bad_config",
  );
  assert.throws(
    () => startBtcDeskMonitor({ desk, intervalMs: 1000, concurrency: 0 }),
    (error: unknown) => error instanceof ChainError && error.code === "bad_config",
  );
  assert.throws(
    () => startBtcDeskMonitor({ desk, intervalMs: 1000, pendingPayoutAlertMs: -1 }),
    (error: unknown) => error instanceof ChainError && error.code === "bad_config",
  );

  let checks = 0;
  const timedDesk = deskWith([{ orderId: "one", status: "awaiting_payment" }], async (orderId) => {
    checks += 1;
    return { orderId, status: "confirming" };
  });
  const monitor = startBtcDeskMonitor({ desk: timedDesk, intervalMs: 5 });
  try {
    await new Promise((resolve) => setTimeout(resolve, 30));
  } finally {
    monitor.stop();
  }
  assert.ok(checks >= 1);
  const afterStop = checks;
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(checks, afterStop);
});
