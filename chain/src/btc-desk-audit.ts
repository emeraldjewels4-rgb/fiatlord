/**
 * Append-only audit events, optional webhook alerts and reconciliation totals
 * for the NIGHTOWL BTC desk.
 *
 * Events hold public order data and operator actions only. Never put secrets,
 * signatures or private keys in an event. New events carry a sequence and an
 * HMAC chain MAC keyed by a key derived from the operator secret.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

const AUDIT_KEY_DOMAIN = "nightowl-btc-desk/audit-key";
const ZERO_MAC = "0".repeat(64);
const HEX64_PATTERN = /^[0-9a-f]{64}$/i;

export interface BtcDeskEvent {
  at: number;
  type: string;
  orderId: string | null;
  details?: Record<string, unknown>;
  seq?: number;
  mac?: string;
}

export interface AuditHead {
  seq: number;
  mac: string;
}

export interface AuditVerifyResult {
  ok: boolean;
  events: BtcDeskEvent[];
  hashedEvents: number;
  head: AuditHead;
  error?: string;
}

export interface BtcDeskAuditLogOptions {
  path?: string;
  onEvent?: (event: BtcDeskEvent) => void | Promise<void>;
  now?: () => number;
  /** Operator secret used to derive the audit MAC key. */
  secret: string;
  /** Previous operator secrets accepted during key rotation. */
  previousSecrets?: string[];
}

export interface AuditVerifyOptions {
  secret: string;
  previousSecrets?: string[];
}

function requireSecret(secret: unknown, label: string): string {
  if (typeof secret !== "string" || secret.trim() === "") {
    throw new Error(`${label} is required`);
  }
  return secret;
}

function auditKey(secret: string): string {
  return createHmac("sha256", secret).update(AUDIT_KEY_DOMAIN).digest("hex");
}

function auditMac(key: string, canonical: string): string {
  return createHmac("sha256", key).update(canonical).digest("hex");
}

function auditCanonical(
  prevMac: string,
  seq: number,
  at: number,
  type: string,
  orderId: string | null,
  details: Record<string, unknown> | undefined,
): string {
  return JSON.stringify({
    prevMac,
    seq,
    at,
    type,
    orderId,
    details: details ?? null,
  });
}

function safeHexEqual(expected: string, actual: string): boolean {
  if (!HEX64_PATTERN.test(expected) || !HEX64_PATTERN.test(actual)) return false;
  const left = Buffer.from(expected, "hex");
  const right = Buffer.from(actual, "hex");
  return left.length === right.length && timingSafeEqual(left, right);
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
  let seq: number | undefined;
  let mac: string | undefined;
  if (raw.seq !== undefined || raw.mac !== undefined) {
    if (
      !Number.isSafeInteger(raw.seq) ||
      (raw.seq as number) < 1 ||
      typeof raw.mac !== "string" ||
      !HEX64_PATTERN.test(raw.mac)
    ) {
      return null;
    }
    seq = raw.seq as number;
    mac = raw.mac.toLowerCase();
  }
  return {
    at: raw.at,
    type: raw.type,
    orderId: raw.orderId as string | null,
    ...(raw.details === undefined ? {} : { details: raw.details as Record<string, unknown> }),
    ...(seq === undefined ? {} : { seq, ...(mac === undefined ? {} : { mac }) }),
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

/**
 * Verify the keyed audit chain from start to end. Old unhashed lines are
 * accepted only before the first keyed event. A wrong MAC, wrong sequence,
 * missing MAC after the chain starts or malformed line fails closed.
 */
export function verifyAuditLog(
  path: string,
  options: AuditVerifyOptions,
): AuditVerifyResult {
  const secret = requireSecret(options?.secret, "audit secret");
  const previous = (options.previousSecrets ?? []).map((value) =>
    requireSecret(value, "previous audit secret"),
  );
  const keys = [secret, ...previous].map((value) => auditKey(value));
  const empty: AuditVerifyResult = {
    ok: true,
    events: [],
    hashedEvents: 0,
    head: { seq: 0, mac: ZERO_MAC },
  };
  if (!existsSync(path)) return empty;

  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return { ...empty, ok: false, error: "audit log cannot be read" };
  }

  const events: BtcDeskEvent[] = [];
  let hashedEvents = 0;
  let chainStarted = false;
  let lastSeq = 0;
  let lastMac = ZERO_MAC;
  let lineNumber = 0;

  const fail = (error: string): AuditVerifyResult => ({
    ok: false,
    events,
    hashedEvents,
    head: { seq: lastSeq, mac: lastMac },
    error,
  });

  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === "") continue;
    lineNumber += 1;
    const event = parseEventLine(line);
    if (event === null) return fail(`audit log line ${lineNumber} is malformed`);
    if (event.seq === undefined || event.mac === undefined) {
      if (chainStarted) {
        return fail(`audit event after the keyed chain has no sequence or MAC`);
      }
      events.push(event);
      continue;
    }
    const expectedSeq = chainStarted ? lastSeq + 1 : 1;
    if (event.seq !== expectedSeq) {
      return fail(`audit sequence expected ${expectedSeq}, found ${event.seq}`);
    }
    const canonical = auditCanonical(
      lastMac,
      event.seq,
      event.at,
      event.type,
      event.orderId,
      event.details,
    );
    const valid = keys.some((key) => safeHexEqual(auditMac(key, canonical), event.mac!));
    if (!valid) return fail(`audit event ${event.seq} has a bad MAC`);
    chainStarted = true;
    lastSeq = event.seq;
    lastMac = event.mac;
    events.push(event);
    hashedEvents += 1;
  }

  return {
    ok: true,
    events,
    hashedEvents,
    head: { seq: lastSeq, mac: lastMac },
  };
}

export class BtcDeskAuditLog {
  private readonly path: string | null;
  private readonly onEvent: ((event: BtcDeskEvent) => void | Promise<void>) | null;
  private readonly clock: () => number;
  private readonly secret: string;
  private readonly previousSecrets: string[];
  private lastSeq = 0;
  private lastMac = ZERO_MAC;

  constructor(options: BtcDeskAuditLogOptions) {
    this.path = options.path?.trim() ? options.path.trim() : null;
    this.onEvent = options.onEvent ?? null;
    this.clock = options.now ?? (() => Date.now());
    this.secret = requireSecret(options.secret, "audit secret");
    this.previousSecrets = (options.previousSecrets ?? []).map((value) =>
      requireSecret(value, "previous audit secret"),
    );
    if (this.path !== null && existsSync(this.path)) {
      for (const event of readAuditEvents(this.path)) {
        if (event.seq !== undefined && event.mac !== undefined) {
          this.lastSeq = event.seq;
          this.lastMac = event.mac;
        }
      }
    }
  }

  record(type: string, orderId: string | null, details?: Record<string, unknown>): BtcDeskEvent {
    const seq = this.lastSeq + 1;
    const at = this.clock();
    const canonical = auditCanonical(this.lastMac, seq, at, type, orderId, details);
    const mac = auditMac(auditKey(this.secret), canonical);
    const event: BtcDeskEvent = {
      at,
      type,
      orderId,
      ...(details === undefined ? {} : { details }),
      seq,
      mac,
    };
    if (this.path !== null) {
      mkdirSync(dirname(this.path), { recursive: true });
      appendFileSync(this.path, `${JSON.stringify(event)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
    }
    this.lastSeq = seq;
    this.lastMac = mac;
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

  verify(): AuditVerifyResult {
    if (this.path === null) {
      return {
        ok: true,
        events: [],
        hashedEvents: 0,
        head: { seq: this.lastSeq, mac: this.lastMac },
      };
    }
    return verifyAuditLog(this.path, {
      secret: this.secret,
      previousSecrets: this.previousSecrets,
    });
  }

  head(): AuditHead & { ok: boolean } {
    const result = this.verify();
    return { seq: result.head.seq, mac: result.head.mac, ok: result.ok };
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
  paidAt?: number | null;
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

export interface ReconciliationExportChecks {
  ok: boolean;
  mismatches: string[];
}

export interface ReconciliationExport {
  report: ReconciliationReport;
  csv: string;
  checks: ReconciliationExportChecks;
}

const CSV_COLUMNS = [
  "orderId",
  "status",
  "createdAt",
  "paidAt",
  "btcTxid",
  "sats",
  "nightowlUnits",
  "payoutTxid",
  "refundTxid",
  "reorgHold",
] as const;

function csvValue(value: string | number | boolean | null | undefined): string {
  if (value === null || value === undefined) return "";
  const text = String(value);
  if (/[",\r\n]/.test(text)) return `"${text.replaceAll("\"", "\"\"")}"`;
  return text;
}

/**
 * Build a CSV export and check its row totals against the reconciliation
 * report. A mismatch returns ok false with named mismatches.
 */
export function buildReconciliationExport(
  orders: ReconciliationInputOrder[],
  events: BtcDeskEvent[] = [],
  options: ReconciliationOptions = {},
): ReconciliationExport {
  const report = buildReconciliationReport(orders, events, options);
  const selectedOrders = orders.filter((order) =>
    inRange(order.createdAt, report.from, report.to, true),
  );
  const lines: string[] = [CSV_COLUMNS.join(",")];
  let rowSatsPaidOut = 0;
  let rowUnitsPaidOut = 0n;
  let rowPayouts = 0;
  let rowRefunds = 0;
  for (const order of selectedOrders) {
    lines.push(
      [
        order.orderId,
        order.status,
        order.createdAt ?? "",
        order.paidAt ?? "",
        order.btcTxid ?? "",
        order.sats,
        order.nightowlUnits,
        order.payoutTxid ?? "",
        order.refundTxid ?? "",
        order.reorgHold === true ? "true" : "false",
      ]
        .map(csvValue)
        .join(","),
    );
    if (order.status === "paid_out") {
      rowSatsPaidOut += order.sats;
      rowUnitsPaidOut += BigInt(order.nightowlUnits);
      if (order.payoutTxid !== null && order.payoutTxid.trim() !== "") rowPayouts += 1;
    }
    if (order.refundTxid !== undefined && order.refundTxid !== null && order.refundTxid.trim() !== "") {
      rowRefunds += 1;
    }
  }

  const mismatches: string[] = [];
  if (rowSatsPaidOut !== report.satsPaidOut) {
    mismatches.push(`satsPaidOut report ${report.satsPaidOut} rows ${rowSatsPaidOut}`);
  }
  if (rowUnitsPaidOut.toString() !== report.nightowlUnitsPaidOut) {
    mismatches.push(
      `nightowlUnitsPaidOut report ${report.nightowlUnitsPaidOut} rows ${rowUnitsPaidOut.toString()}`,
    );
  }
  if (rowPayouts !== report.payouts) {
    mismatches.push(`payouts report ${report.payouts} rows ${rowPayouts}`);
  }
  if (rowRefunds !== report.refunds) {
    mismatches.push(`refunds report ${report.refunds} rows ${rowRefunds}`);
  }

  return {
    report,
    csv: `${lines.join("\n")}\n`,
    checks: { ok: mismatches.length === 0, mismatches },
  };
}
