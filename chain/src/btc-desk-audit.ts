/**
 * Append-only audit events, optional webhook alerts and reconciliation totals
 * for the NIGHTOWL BTC desk.
 *
 * Events hold public order data and operator actions only. Never put secrets,
 * signatures or private keys in an event.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

export interface BtcDeskEvent {
  at: number;
  type: string;
  orderId: string | null;
  details?: Record<string, unknown>;
}

export interface BtcDeskAuditLogOptions {
  path?: string;
  onEvent?: (event: BtcDeskEvent) => void | Promise<void>;
  now?: () => number;
}

function parseEventLine(line: string): BtcDeskEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const raw = parsed as Record<string, unknown>;
  if (typeof raw.at !== "number" || !Number.isFinite(raw.at)) return null;
  if (typeof raw.type !== "string" || raw.type.trim() === "") return null;
  if (raw.orderId !== null && typeof raw.orderId !== "string") return null;
  if (raw.details !== undefined) {
    if (typeof raw.details !== "object" || raw.details === null || Array.isArray(raw.details)) {
      return null;
    }
  }
  return {
    at: raw.at,
    type: raw.type,
    orderId: raw.orderId as string | null,
    ...(raw.details === undefined ? {} : { details: raw.details as Record<string, unknown> }),
  };
}

export function readAuditEvents(path: string): BtcDeskEvent[] {
  if (!existsSync(path)) return [];
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  const events: BtcDeskEvent[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === "") continue;
    const event = parseEventLine(line);
    if (event !== null) events.push(event);
  }
  return events;
}

export class BtcDeskAuditLog {
  private readonly path: string | null;
  private readonly onEvent: ((event: BtcDeskEvent) => void | Promise<void>) | null;
  private readonly clock: () => number;

  constructor(options: BtcDeskAuditLogOptions = {}) {
    this.path = options.path?.trim() ? options.path.trim() : null;
    this.onEvent = options.onEvent ?? null;
    this.clock = options.now ?? (() => Date.now());
  }

  record(type: string, orderId: string | null, details?: Record<string, unknown>): BtcDeskEvent {
    const event: BtcDeskEvent = {
      at: this.clock(),
      type,
      orderId,
      ...(details === undefined ? {} : { details }),
    };
    if (this.path !== null) {
      mkdirSync(dirname(this.path), { recursive: true });
      appendFileSync(this.path, `${JSON.stringify(event)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
    }
    if (this.onEvent !== null) {
      try {
        const result = this.onEvent(event);
        if (result && typeof (result as Promise<void>).then === "function") {
          void Promise.resolve(result).catch(() => {});
        }
      } catch {
        // Alerts must never break an order operation.
      }
    }
    return event;
  }

  readEvents(): BtcDeskEvent[] {
    return this.path === null ? [] : readAuditEvents(this.path);
  }
}

export interface WebhookNotifierOptions {
  url: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export function createWebhookNotifier(
  options: WebhookNotifierOptions,
): (event: BtcDeskEvent) => Promise<void> {
  const url = options.url.trim();
  if (url === "") throw new Error("webhook URL must not be empty");
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 5_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error("webhook timeoutMs must be a positive whole number");
  }
  return async (event: BtcDeskEvent): Promise<void> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
    try {
      const response = await fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(event),
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`BTC desk webhook failed with HTTP ${response.status}`);
      }
    } catch (error) {
      if (controller.signal.aborted) {
        throw new Error(`BTC desk webhook timed out after ${timeoutMs} ms`);
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  };
}

export interface ReconciliationInputOrder {
  orderId: string;
  status: string;
  sats: number;
  nightowlUnits: string;
  btcTxid: string | null;
  payoutTxid: string | null;
  refundTxid?: string | null;
  reorgHold?: boolean;
  createdAt?: number;
}

export interface ReconciliationReport {
  from: number | null;
  to: number;
  orderCount: number;
  statusCounts: Record<string, number>;
  satsPaid: number;
  satsPaidOut: number;
  nightowlUnitsPaidOut: string;
  nightowlUnitsPending: string;
  reviewRequired: number;
  reorgHolds: number;
  refunds: number;
  payouts: number;
  events: number;
}

export interface ReconciliationOptions {
  from?: number;
  to?: number;
}

function inRange(
  at: number | undefined,
  from: number | null,
  to: number,
  includeMissing: boolean,
): boolean {
  if (at === undefined) return includeMissing;
  if (!Number.isFinite(at)) return false;
  if (from !== null && at < from) return false;
  return at <= to;
}

export function buildReconciliationReport(
  orders: ReconciliationInputOrder[],
  events: BtcDeskEvent[] = [],
  options: ReconciliationOptions = {},
): ReconciliationReport {
  const from = options.from ?? null;
  let latest = 0;
  for (const order of orders) {
    if (order.createdAt !== undefined && Number.isFinite(order.createdAt)) {
      latest = Math.max(latest, order.createdAt);
    }
  }
  for (const event of events) {
    if (Number.isFinite(event.at)) latest = Math.max(latest, event.at);
  }
  const to = options.to ?? latest;

  const selectedOrders = orders.filter((order) =>
    inRange(order.createdAt, from, to, true),
  );
  const selectedEvents = events.filter((event) => inRange(event.at, from, to, false));

  const statusCounts: Record<string, number> = {};
  let satsPaid = 0;
  let satsPaidOut = 0;
  let unitsPaidOut = 0n;
  let unitsPending = 0n;
  let reviewRequired = 0;
  let reorgHolds = 0;
  let payouts = 0;
  const refundedOrderIds = new Set<string>();

  for (const order of selectedOrders) {
    statusCounts[order.status] = (statusCounts[order.status] ?? 0) + 1;
    const units = BigInt(order.nightowlUnits);
    if (order.status === "paid" || order.status === "paid_out") {
      satsPaid += order.sats;
    }
    if (order.status === "paid_out") {
      satsPaidOut += order.sats;
      unitsPaidOut += units;
      if (order.payoutTxid !== null && order.payoutTxid.trim() !== "") payouts += 1;
    } else if (order.status !== "expired") {
      unitsPending += units;
    }
    if (order.status === "review_required") reviewRequired += 1;
    if (order.reorgHold === true) reorgHolds += 1;
    if (order.refundTxid !== undefined && order.refundTxid !== null && order.refundTxid.trim() !== "") {
      refundedOrderIds.add(order.orderId);
    }
  }

  let refunds = refundedOrderIds.size;
  for (const event of selectedEvents) {
    if (!/refund/i.test(event.type)) continue;
    if (event.orderId !== null && refundedOrderIds.has(event.orderId)) continue;
    refunds += 1;
  }

  return {
    from,
    to,
    orderCount: selectedOrders.length,
    statusCounts,
    satsPaid,
    satsPaidOut,
    nightowlUnitsPaidOut: unitsPaidOut.toString(),
    nightowlUnitsPending: unitsPending.toString(),
    reviewRequired,
    reorgHolds,
    refunds,
    payouts,
    events: selectedEvents.length,
  };
}
