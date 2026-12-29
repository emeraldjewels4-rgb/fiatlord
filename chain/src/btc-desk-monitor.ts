/**
 * Background order monitor for the BTC desk.
 *
 * It refreshes only open orders, reports status changes and watcher failures,
 * alerts when a payout attempt stays pending for too long, and limits how many
 * payment checks run at once.
 */

import { ChainError, errorMessage } from "./errors.ts";

const OPEN_STATUSES = new Set(["awaiting_payment", "confirming", "paid"]);
const DEFAULT_CONCURRENCY = 4;
export const DEFAULT_PENDING_PAYOUT_ALERT_MS = 5 * 60_000;

export interface MonitorOrder {
  orderId: string;
  status: string;
  reorgHold?: boolean;
  payoutAttemptId?: string | null;
  payoutAttemptStatus?: string | null;
  payoutAttemptStartedAt?: number | null;
}

export interface MonitorDesk {
  listOrders(): MonitorOrder[];
  checkPayment(orderId: string): Promise<{ orderId: string; status: string }>;
  runReconciliation?(): Promise<{ ok: boolean; mismatches?: string[]; hold?: string | null }>;
}

export interface MonitorEvent {
  type: "status_changed" | "check_failed" | "payout_attempt_pending_too_long" | "reconciliation_failed";
  orderId: string;
  from: string;
  to?: string;
  error?: string;
  attemptId?: string;
  startedAt?: number;
  ageMs?: number;
  thresholdMs?: number;
}

export interface BtcDeskMonitorOptions {
  desk: MonitorDesk;
  intervalMs: number;
  onEvent?: (event: MonitorEvent) => void | Promise<void>;
  concurrency?: number;
  /** Alert when a pending payout attempt is at least this old; 0 disables it. */
  pendingPayoutAlertMs?: number;
  now?: () => number;
}

export interface BtcDeskMonitor {
  stop(): void;
  runOnce(): Promise<void>;
}

function isOpenOrder(order: MonitorOrder): boolean {
  if (OPEN_STATUSES.has(order.status)) return true;
  return order.status === "review_required" && order.reorgHold === true;
}

export function startBtcDeskMonitor(options: BtcDeskMonitorOptions): BtcDeskMonitor {
  if (
    typeof options.desk?.listOrders !== "function" ||
    typeof options.desk?.checkPayment !== "function"
  ) {
    throw new ChainError("a desk with listOrders and checkPayment is required", "bad_config");
  }
  if (!Number.isSafeInteger(options.intervalMs) || options.intervalMs <= 0) {
    throw new ChainError("monitor intervalMs must be a positive whole number", "bad_config");
  }
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new ChainError("monitor concurrency must be a whole number of at least 1", "bad_config");
  }
  const pendingPayoutAlertMs = options.pendingPayoutAlertMs ?? DEFAULT_PENDING_PAYOUT_ALERT_MS;
  if (!Number.isSafeInteger(pendingPayoutAlertMs) || pendingPayoutAlertMs < 0) {
    throw new ChainError(
      "monitor pendingPayoutAlertMs must be a non-negative whole number",
      "bad_config",
    );
  }
  const desk = options.desk;
  const onEvent = options.onEvent;
  const clock = options.now ?? (() => Date.now());
  const alertedAttempts = new Map<string, string>();
  let running: Promise<void> | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;

  const emit = async (event: MonitorEvent): Promise<void> => {
    if (!onEvent) return;
    try {
      await onEvent(event);
    } catch {
      // An alert callback must not stop other order checks.
    }
  };

  const sweepPendingPayouts = async (): Promise<void> => {
    const at = clock();
    const live = new Map<string, string>();
    for (const order of desk.listOrders()) {
      if (order.payoutAttemptStatus !== "pending") continue;
      const attemptId =
        typeof order.payoutAttemptId === "string" ? order.payoutAttemptId.trim() : "";
      const startedAt = order.payoutAttemptStartedAt;
      if (attemptId === "" || typeof startedAt !== "number" || !Number.isFinite(startedAt)) {
        continue;
      }
      live.set(order.orderId, attemptId);
      if (pendingPayoutAlertMs === 0) continue;
      const ageMs = at - startedAt;
      if (ageMs < pendingPayoutAlertMs) continue;
      if (alertedAttempts.get(order.orderId) === attemptId) continue;
      alertedAttempts.set(order.orderId, attemptId);
      await emit({
        type: "payout_attempt_pending_too_long",
        orderId: order.orderId,
        from: order.status,
        attemptId,
        startedAt,
        ageMs,
        thresholdMs: pendingPayoutAlertMs,
      });
    }
    for (const [orderId, attemptId] of [...alertedAttempts]) {
      if (live.get(orderId) !== attemptId) alertedAttempts.delete(orderId);
    }
  };

  const runOnce = async (): Promise<void> => {
    if (running) return running;
    running = (async () => {
      const orders = desk.listOrders().filter(isOpenOrder);
      let next = 0;
      const worker = async (): Promise<void> => {
        for (;;) {
          const index = next;
          next += 1;
          const order = orders[index];
          if (!order) return;
          try {
            const updated = await desk.checkPayment(order.orderId);
            if (updated.status !== order.status) {
              await emit({
                type: "status_changed",
                orderId: order.orderId,
                from: order.status,
                to: updated.status,
              });
            }
          } catch (error) {
            await emit({
              type: "check_failed",
              orderId: order.orderId,
              from: order.status,
              error: errorMessage(error),
            });
          }
        }
      };
      const workers = Math.min(concurrency, Math.max(1, orders.length));
      await Promise.all(Array.from({ length: workers }, () => worker()));
      await sweepPendingPayouts();
      if (typeof desk.runReconciliation === "function") {
        try {
          const result = await desk.runReconciliation();
          if (result !== null && typeof result === "object" && result.ok === false) {
            await emit({
              type: "reconciliation_failed",
              orderId: "reconciliation",
              from: "reconciliation",
              error: (result.mismatches ?? []).join("; ").slice(0, 500),
            });
          }
        } catch (error) {
          await emit({
            type: "reconciliation_failed",
            orderId: "reconciliation",
            from: "reconciliation",
            error: errorMessage(error),
          });
        }
      }
    })();
    try {
      await running;
    } finally {
      running = null;
    }
  };

  timer = setInterval(() => {
    void runOnce();
  }, options.intervalMs);
  if (typeof timer.unref === "function") timer.unref();

  return {
    runOnce,
    stop(): void {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    },
  };
}
