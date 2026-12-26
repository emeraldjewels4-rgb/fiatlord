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
