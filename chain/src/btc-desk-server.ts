/**
 * Small loopback HTTP server for the NIGHTOWL BTC desk prototype.
 *
 * Routes:
 *   GET  /health
 *   POST /quote                    { nightowlAddress, nightowlUnits, buyerBtcRefundAddress? }
 *   GET  /orders/:orderId          order status, refreshing the read-only BTC watcher
 *   POST /orders/:orderId/payout   requires x-operator-signature HMAC
 *   GET  /audit/verify             operator-only audit chain head and verification
 *   GET  /holds                    operator-only review and reorg holds
 *   GET  /reconciliation/export    operator-only CSV reconciliation export
 *
 * The operator secret is read from NIGHTOWL_BTC_DESK_OPERATOR_SECRET at start.
 * There is no built-in secret and no key file. The payout function and BTC
 * watcher are injected, so this server never sends real BTC or NIGHTOWL.
 */

import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { BtcDesk, readOperatorSecret } from "./btc-desk.ts";
import type { BtcAddressProvider, BtcWatcher, PayoutNightowl } from "./btc-desk.ts";
import type { PayoutBroadcastLookup } from "./btc-desk-broadcast.ts";
import type {
  PayoutTransactionLookup,
  RefundTransactionLookup,
} from "./btc-desk-tx-verify.ts";
import { BtcDeskAuditLog, createWebhookNotifier } from "./btc-desk-audit.ts";
import type { BtcDeskEvent } from "./btc-desk-audit.ts";
import { RateLimiter } from "./btc-desk-auth.ts";
import {
  DEFAULT_PENDING_PAYOUT_ALERT_MS,
  startBtcDeskMonitor,
} from "./btc-desk-monitor.ts";
import type { BtcDeskMonitor, MonitorEvent } from "./btc-desk-monitor.ts";
import {
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  startBtcDeskHeartbeat,
  validateHeartbeatUrl,
} from "./btc-desk-heartbeat.ts";
import type { BtcDeskHeartbeat } from "./btc-desk-heartbeat.ts";
import {
  createWatchOnlyAddressProvider,
  WATCH_ONLY_XPUB_ENV,
} from "./bitcoin-watch-only.ts";
import {
  checkWatchOnlyAddress,
  createWatchOnlySmokeClient,
} from "./bitcoin-watch-only-smoke.ts";
import type { WatchOnlySmokeClient } from "./bitcoin-watch-only-smoke.ts";
import { ChainError, errorCode, errorMessage } from "./errors.ts";

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 8610;
const MAX_BODY_BYTES = 16_384;

export interface BtcDeskServerOptions {
  host?: string;
  port?: number;
  env?: NodeJS.ProcessEnv;
  priceSatsPerNightowl: bigint;
  maxSatsPerOrder: number;
  watcher: BtcWatcher;
  payout: PayoutNightowl;
  /** True when `payout` can send real NIGHTOWL. Requires fresh auth and a treasury balance check. */
  realPayout?: boolean;
  minConfirmations?: number;
  quoteTtlMs?: number;
  now?: () => number;
  newOrderId?: () => string;
  /** Custom address provider; receives every address already in saved orders. */
  newBtcAddress?: BtcAddressProvider;
  /** Watch-only native SegWit account xpub or zpub for fresh per-order addresses. */
  watchOnlyXpub?: string;
  /** Run the read-only xpub smoke check before creating the listener. */
  smokeCheck?: boolean;
  /** Injectable smoke-check client for tests; defaults to the env Electrum client. */
  smokeClient?: WatchOnlySmokeClient;
  statePath?: string;
  /** Persist the watch-only address index outside the order file. */
  addressIndexPath?: string;
  previousOperatorSecrets?: string[];
  /** Test-only opt-out: allow legacy static payout signatures without timestamp and nonce. */
  allowLegacyAuthForTests?: boolean;
  /** Optional JSON file that keeps fresh-auth nonces across restarts. */
  nonceStatePath?: string;
  /** Proof-checking lookup for a pending payout broadcast before retry/startup. */
  payoutBroadcastLookup?: PayoutBroadcastLookup;
  /** Read-only lookup for a NIGHTOWL payout transaction on manual confirm. */
  payoutTransactionLookup?: PayoutTransactionLookup;
  /** Read-only lookup for a Bitcoin refund transaction on manual refund. */
  refundTransactionLookup?: RefundTransactionLookup;
  /** Optional NIGHTOWL destination allowlist. */
  allowedNightowlAddresses?: string[];
  /** Optional NIGHTOWL unit cap per rolling window. */
  maxPayoutUnitsPerWindow?: bigint;
  /** Rolling window for the payout cap. */
  payoutWindowMs?: number;
  auditPath?: string;
  auditLog?: BtcDeskAuditLog;
  onAuditEvent?: (event: BtcDeskEvent) => void | Promise<void>;
  webhookUrl?: string;
  webhookFetch?: typeof fetch;
  monitorIntervalMs?: number;
  monitorConcurrency?: number;
  pendingPayoutAlertMs?: number;
  onMonitorEvent?: (event: MonitorEvent) => void | Promise<void>;
  /** Optional dead-man heartbeat URL; sends counts and the audit head only. */
  heartbeatUrl?: string;
  heartbeatIntervalMs?: number;
  heartbeatFetch?: typeof fetch;
  payoutDelayMs?: number;
  pauseOnReorg?: boolean;
  treasuryBalance?: () => Promise<bigint>;
  latePaymentReview?: boolean;
  latePaymentGraceMs?: number;
  priceUpdatedAt?: number;
  priceMaxAgeMs?: number | null;
  maxOpenOrders?: number | null;
  maxOpenOrderSats?: number | null;
  maxOpenOrdersPerClient?: number | null;
  archivePath?: string;
  readOnlySecret?: string;
  payoutSecret?: string;
  approverSecret?: string;
  dualApprovalNightowlUnits?: bigint | null;
  dualApprovalRefundSats?: number | null;
  requireBuyerBtcRefundAddress?: boolean;
  maxRefundFeeSats?: number;
  rateLimit?: { limit: number; windowMs: number } | false;
}

export interface RunningBtcDeskServer {
  port: number;
  desk: BtcDesk;
  stop(): Promise<void>;
}

function json(
  response: ServerResponse,
  status: number,
  payload: unknown,
  headers: Record<string, string> = {},
): void {
  const body = Buffer.from(`${JSON.stringify(payload)}\n`, "utf8");
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(body.length),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...headers,
  });
  response.end(body);
}

function statusFor(error: unknown): number {
  switch (errorCode(error)) {
    case "bad_request":
    case "bad_address":
    case "address_not_allowed":
    case "bad_amount":
    case "below_dust":
    case "over_limit":
    case "duplicate_order":
    case "duplicate_btc_address":
    case "refund_address_required":
      return 400;
    case "invalid_operator_authorization":
      return 401;
    case "second_approval_required":
    case "invalid_second_approval":
      return 403;
    case "order_not_found":
      return 404;
    case "order_not_paid":
    case "payout_paused":
    case "payout_delay_active":
    case "treasury_balance_low":
    case "review_not_allowed":
    case "payout_broadcast_found":
    case "payout_limit_exceeded":
    case "payout_address_not_allowed":
    case "transaction_verification_failed":
    case "reconciliation_mismatch":
    case "order_limit_exceeded":
    case "idempotency_conflict":
    case "price_stale":
      return 409;
    case "rate_limited":
      return 429;
    case "payout_failed":
    case "bad_payout_receipt":
      return 502;
    case "watcher_unavailable":
    case "watcher_timeout":
    case "treasury_balance_failed":
    case "state_locked":
    case "payout_lookup_uncovered":
    case "payout_lookup_failed":
    case "transaction_lookup_failed":
    case "audit_failed":
      return 503;
    default:
      return 500;
  }
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buffer.length;
    if (total > MAX_BODY_BYTES) {
      throw new ChainError(`request body exceeds ${MAX_BODY_BYTES} bytes`, "bad_request");
    }
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (text === "") {
    throw new ChainError("request body must be JSON", "bad_request");
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ChainError("request body is not valid JSON", "bad_request");
  }
}

function headerValue(request: IncomingMessage, name: string): string {
  const value = request.headers[name];
  if (Array.isArray(value)) return value.join(",");
  return value ?? "";
}

function operatorMeta(request: IncomingMessage): {
  timestamp?: string;
  nonce?: string;
  approvalSignature?: string;
  approvalTimestamp?: string;
  approvalNonce?: string;
} {
  const timestamp = headerValue(request, "x-operator-timestamp").trim();
  const nonce = headerValue(request, "x-operator-nonce").trim();
  const approvalSignature = headerValue(request, "x-operator-approval-signature").trim();
  const approvalTimestamp = headerValue(request, "x-operator-approval-timestamp").trim();
  const approvalNonce = headerValue(request, "x-operator-approval-nonce").trim();
  return {
    ...(timestamp === "" ? {} : { timestamp }),
    ...(nonce === "" ? {} : { nonce }),
    ...(approvalSignature === "" ? {} : { approvalSignature }),
    ...(approvalTimestamp === "" ? {} : { approvalTimestamp }),
    ...(approvalNonce === "" ? {} : { approvalNonce }),
  };
}

function envOptionalWholeNumber(
  env: NodeJS.ProcessEnv,
  name: string,
  options: { positive?: boolean } = {},
): number | undefined {
  const raw = env[name]?.trim();
  if (!raw) return undefined;
  if (!/^\d+$/.test(raw)) {
    throw new ChainError(`${name} must be a whole number`, "bad_config");
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new ChainError(`${name} is too large`, "bad_config");
  }
  if (options.positive === true && value <= 0) {
    throw new ChainError(`${name} must be a positive whole number`, "bad_config");
  }
  return value;
}

function envWholeNumber(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw)) {
    throw new ChainError(`${name} must be a whole number`, "bad_config");
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new ChainError(`${name} is too large`, "bad_config");
  }
  return value;
}

function envList(env: NodeJS.ProcessEnv, name: string): string[] {
  const raw = env[name]?.trim();
  if (!raw) return [];
  return raw.split(",").map((item) => item.trim()).filter((item) => item !== "");
}

function envPositiveBigInt(env: NodeJS.ProcessEnv, name: string): bigint | undefined {
  const raw = env[name]?.trim();
  if (!raw) return undefined;
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new ChainError(`${name} must be a positive whole number`, "bad_config");
  }
  return BigInt(raw);
}

function parseTimeParam(url: URL, name: string): number | undefined {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === "") return undefined;
  if (!/^\d+$/.test(raw)) {
    throw new ChainError(`${name} must be a whole millisecond timestamp`, "bad_request");
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new ChainError(`${name} is too large`, "bad_request");
  }
  return value;
}

function decodeOrderId(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new ChainError("malformed order ID", "bad_request");
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function startBtcDeskServer(
  options: BtcDeskServerOptions,
): Promise<RunningBtcDeskServer> {
  const host = options.host ?? DEFAULT_HOST;
  const port = options.port ?? DEFAULT_PORT;
  const env = options.env ?? process.env;
  const operatorSecret = readOperatorSecret(env);
  const realPayout = options.realPayout === true;
  const allowLegacyAuthForTests = options.allowLegacyAuthForTests === true;
  if (realPayout && allowLegacyAuthForTests) {
    throw new ChainError(
      "real NIGHTOWL payouts require fresh operator auth; allowLegacyAuthForTests is not allowed",
      "bad_config",
    );
  }
  if (realPayout && options.treasuryBalance === undefined) {
    throw new ChainError(
      "real NIGHTOWL payouts require a treasury balance check",
      "bad_config",
    );
  }
  if (realPayout && options.payoutBroadcastLookup === undefined) {
    throw new ChainError(
      "real NIGHTOWL payouts require a payout broadcast lookup",
      "bad_config",
    );
  }
  if (realPayout && options.payoutTransactionLookup === undefined) {
    throw new ChainError(
      "real NIGHTOWL payouts require a payout transaction lookup",
      "bad_config",
    );
  }
  if (realPayout && options.refundTransactionLookup === undefined) {
    throw new ChainError(
      "real NIGHTOWL payouts require a refund transaction lookup",
      "bad_config",
    );
  }
  const watchOnlyXpub = (options.watchOnlyXpub ?? env[WATCH_ONLY_XPUB_ENV] ?? "").trim();
  if (options.newBtcAddress !== undefined && watchOnlyXpub !== "") {
    throw new ChainError(
      "provide either newBtcAddress or watchOnlyXpub, not both",
      "bad_config",
    );
  }
  if (options.smokeCheck === true) {
    if (watchOnlyXpub === "") {
      throw new ChainError(
        "smokeCheck requires watchOnlyXpub or NIGHTOWL_BTC_DESK_BTC_XPUB",
        "bad_config",
      );
    }
    await checkWatchOnlyAddress({
      xpub: watchOnlyXpub,
      index: 0,
      client: options.smokeClient ?? createWatchOnlySmokeClient(env),
    });
  }
  const addressIndexPath =
    options.addressIndexPath ?? (env.NIGHTOWL_BTC_DESK_BTC_ADDRESS_INDEX?.trim() || undefined);
  const newBtcAddress =
    options.newBtcAddress ??
    (watchOnlyXpub !== ""
      ? createWatchOnlyAddressProvider(
          watchOnlyXpub,
          addressIndexPath === undefined ? {} : { indexStatePath: addressIndexPath },
        )
      : undefined);

  const auditPath = options.auditPath ?? (env.NIGHTOWL_BTC_DESK_AUDIT_PATH?.trim() || undefined);
  const webhookUrl =
    options.webhookUrl ?? (env.NIGHTOWL_BTC_DESK_ALERT_WEBHOOK?.trim() || undefined);
  let onAuditEvent = options.onAuditEvent;
  if (onAuditEvent === undefined && webhookUrl !== undefined && webhookUrl !== "") {
    const notifier = createWebhookNotifier({ url: webhookUrl, fetchImpl: options.webhookFetch });
    onAuditEvent = (event) => notifier(event);
  }
  const previousOperatorSecrets =
    options.previousOperatorSecrets ?? envList(env, "NIGHTOWL_BTC_DESK_OPERATOR_SECRET_PREVIOUS");
  const auditLog =
    options.auditLog ??
    new BtcDeskAuditLog({
      path: auditPath,
      onEvent: onAuditEvent,
      now: options.now,
      secret: operatorSecret,
      previousSecrets: previousOperatorSecrets,
    });

  const payoutDelayMs = options.payoutDelayMs ?? envWholeNumber(env, "NIGHTOWL_BTC_DESK_PAYOUT_DELAY_MS", 0);
  const nonceStatePath =
    options.nonceStatePath ??
    (env.NIGHTOWL_BTC_DESK_NONCE_STATE_PATH?.trim() || undefined) ??
    (options.statePath === undefined ? undefined : `${options.statePath}.nonces.json`);
  const monitorIntervalMs =
    options.monitorIntervalMs ?? envWholeNumber(env, "NIGHTOWL_BTC_DESK_MONITOR_INTERVAL_MS", 0);
  const pendingPayoutAlertMs =
    options.pendingPayoutAlertMs ??
    envWholeNumber(
      env,
      "NIGHTOWL_BTC_DESK_PENDING_PAYOUT_ALERT_MS",
      DEFAULT_PENDING_PAYOUT_ALERT_MS,
    );
  const rawHeartbeatUrl =
    options.heartbeatUrl ?? (env.NIGHTOWL_BTC_DESK_HEARTBEAT_URL?.trim() || undefined);
  const heartbeatUrl =
    rawHeartbeatUrl === undefined || rawHeartbeatUrl.trim() === ""
      ? undefined
      : validateHeartbeatUrl(rawHeartbeatUrl);
  const heartbeatIntervalMs =
    options.heartbeatIntervalMs ??
    envWholeNumber(env, "NIGHTOWL_BTC_DESK_HEARTBEAT_INTERVAL_MS", DEFAULT_HEARTBEAT_INTERVAL_MS);
  if (
    heartbeatUrl !== undefined &&
    (!Number.isSafeInteger(heartbeatIntervalMs) || heartbeatIntervalMs <= 0)
  ) {
    throw new ChainError(
      "heartbeatIntervalMs must be a positive whole number",
      "bad_config",
    );
  }
  const rateLimitConfig =
    options.rateLimit === false
      ? null
      : (options.rateLimit ?? {
          limit: envWholeNumber(env, "NIGHTOWL_BTC_DESK_RATE_LIMIT", 240),
          windowMs: envWholeNumber(env, "NIGHTOWL_BTC_DESK_RATE_WINDOW_MS", 60_000),
        });
  const rateLimiter = rateLimitConfig === null ? null : new RateLimiter(rateLimitConfig);
  const allowedEnv = envList(env, "NIGHTOWL_BTC_DESK_ALLOWED_NIGHTOWL_ADDRESSES");
  const allowedNightowlAddresses =
    options.allowedNightowlAddresses ?? (allowedEnv.length > 0 ? allowedEnv : undefined);
  const maxPayoutUnitsPerWindow =
    options.maxPayoutUnitsPerWindow ??
    envPositiveBigInt(env, "NIGHTOWL_BTC_DESK_MAX_PAYOUT_UNITS");
  const payoutWindowMs =
    options.payoutWindowMs ??
    (env.NIGHTOWL_BTC_DESK_PAYOUT_WINDOW_MS?.trim()
      ? envWholeNumber(env, "NIGHTOWL_BTC_DESK_PAYOUT_WINDOW_MS", 1)
      : undefined);
  const priceMaxAgeMs =
    options.priceMaxAgeMs ??
    envOptionalWholeNumber(env, "NIGHTOWL_BTC_DESK_PRICE_MAX_AGE_MS", { positive: true }) ??
    (realPayout ? 5 * 60 * 1000 : undefined);
  const maxOpenOrders =
    options.maxOpenOrders ??
    envOptionalWholeNumber(env, "NIGHTOWL_BTC_DESK_MAX_OPEN_ORDERS", { positive: true }) ??
    null;
  const maxOpenOrderSats =
    options.maxOpenOrderSats ??
    envOptionalWholeNumber(env, "NIGHTOWL_BTC_DESK_MAX_OPEN_ORDER_SATS", { positive: true }) ??
    null;
  const maxOpenOrdersPerClient =
    options.maxOpenOrdersPerClient ??
    envOptionalWholeNumber(env, "NIGHTOWL_BTC_DESK_MAX_OPEN_ORDERS_PER_CLIENT", {
      positive: true,
    }) ??
    null;
  const archivePath =
    options.archivePath ?? (env.NIGHTOWL_BTC_DESK_ARCHIVE_PATH?.trim() || undefined);
  const readOnlySecret =
    options.readOnlySecret ?? (env.NIGHTOWL_BTC_DESK_READONLY_SECRET?.trim() || undefined);
  const payoutSecret =
    options.payoutSecret ?? (env.NIGHTOWL_BTC_DESK_PAYOUT_SECRET?.trim() || undefined);
  const approverSecret =
    options.approverSecret ?? (env.NIGHTOWL_BTC_DESK_APPROVER_SECRET?.trim() || undefined);
  const dualApprovalNightowlUnits =
    options.dualApprovalNightowlUnits ??
    envPositiveBigInt(env, "NIGHTOWL_BTC_DESK_DUAL_APPROVAL_UNITS") ??
    null;
  const dualApprovalRefundSats =
    options.dualApprovalRefundSats ??
    envOptionalWholeNumber(env, "NIGHTOWL_BTC_DESK_DUAL_APPROVAL_REFUND_SATS", {
      positive: true,
    }) ??
    null;
  const requireBuyerBtcRefundAddress =
    options.requireBuyerBtcRefundAddress ??
    (realPayout
      ? env.NIGHTOWL_BTC_DESK_REQUIRE_REFUND_ADDRESS !== "0"
      : env.NIGHTOWL_BTC_DESK_REQUIRE_REFUND_ADDRESS === "1");
  const maxRefundFeeSats =
    options.maxRefundFeeSats ??
    envOptionalWholeNumber(env, "NIGHTOWL_BTC_DESK_MAX_REFUND_FEE_SATS", { positive: true });
  const latePaymentGraceMs =
    options.latePaymentGraceMs ??
    envOptionalWholeNumber(env, "NIGHTOWL_BTC_DESK_LATE_PAYMENT_GRACE_MS");
  const openOrdersByClient = new Map<string, Set<string>>();
  const desk = new BtcDesk({
    operatorSecret,
    priceSatsPerNightowl: options.priceSatsPerNightowl,
    maxSatsPerOrder: options.maxSatsPerOrder,
    watcher: options.watcher,
    payout: options.payout,
    minConfirmations: options.minConfirmations,
    quoteTtlMs: options.quoteTtlMs,
    now: options.now,
    newOrderId: options.newOrderId,
    newBtcAddress,
    statePath: options.statePath,
    previousOperatorSecrets,
    allowLegacyAuthForTests,
    nonceStatePath,
    payoutBroadcastLookup: options.payoutBroadcastLookup,
    payoutTransactionLookup: options.payoutTransactionLookup,
    refundTransactionLookup: options.refundTransactionLookup,
    allowedNightowlAddresses,
    maxPayoutUnitsPerWindow,
    payoutWindowMs,
    auditLog,
    payoutDelayMs,
    pauseOnReorg:
      options.pauseOnReorg ?? env.NIGHTOWL_BTC_DESK_PAUSE_ON_REORG === "1",
    treasuryBalance: options.treasuryBalance,
    latePaymentReview:
      options.latePaymentReview ?? env.NIGHTOWL_BTC_DESK_LATE_PAYMENT_REVIEW === "1",
    latePaymentGraceMs,
    priceUpdatedAt: options.priceUpdatedAt,
    priceMaxAgeMs,
    maxOpenOrders,
    maxOpenOrderSats,
    archivePath,
    readOnlySecret,
    payoutSecret,
    approverSecret,
    dualApprovalNightowlUnits,
    dualApprovalRefundSats,
    requireBuyerBtcRefundAddress,
    maxRefundFeeSats,
  });
  try {
    await desk.reconcileStartup();
  } catch (error) {
    desk.close();
    throw error;
  }
  const monitorEvent = async (event: MonitorEvent): Promise<void> => {
    const auditType =
      event.type === "status_changed"
        ? "monitor_status_changed"
        : event.type === "check_failed"
          ? "monitor_check_failed"
          : event.type === "reconciliation_failed"
            ? "monitor_reconciliation_failed"
            : "monitor_payout_pending_too_long";
    auditLog.record(auditType, event.orderId, {
      from: event.from,
      ...(event.to === undefined ? {} : { to: event.to }),
      ...(event.error === undefined ? {} : { error: event.error }),
      ...(event.attemptId === undefined ? {} : { attemptId: event.attemptId }),
      ...(event.startedAt === undefined ? {} : { startedAt: event.startedAt }),
      ...(event.ageMs === undefined ? {} : { ageMs: event.ageMs }),
      ...(event.thresholdMs === undefined ? {} : { thresholdMs: event.thresholdMs }),
    });
    if (options.onMonitorEvent) await options.onMonitorEvent(event);
  };

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    try {
      const url = new URL(request.url ?? "/", "http://btc-desk.local");
      const path = url.pathname.replace(/\/+$/, "") || "/";
      const method = request.method ?? "GET";

      if (rateLimiter !== null && path !== "/health") {
        const group = path.startsWith("/orders")
          ? "orders"
          : path.startsWith("/payouts")
            ? "payouts"
            : path === "/quote"
              ? "quote"
              : path;
        const ip = request.socket.remoteAddress ?? "unknown";
        const limit = rateLimiter.check(`${method}:${group}:${ip}`);
        if (!limit.allowed) {
          json(
            response,
            429,
            { error: "rate limit exceeded", code: "rate_limited" },
            { "retry-after": String(Math.max(1, Math.ceil(limit.retryAfterMs / 1000))) },
          );
          return;
        }
      }

      if (path === "/health") {
        if (method !== "GET") {
          json(response, 405, { error: "method not allowed", code: "bad_request" });
          return;
        }
        json(response, 200, { status: "ok" });
        return;
      }

      if (path === "/status") {
        if (method !== "GET") {
          json(response, 405, { error: "method not allowed", code: "bad_request" });
          return;
        }
        json(response, 200, desk.getHealth());
        return;
      }

      if (path === "/price") {
        if (method === "GET") {
          json(response, 200, desk.getPrice());
          return;
        }
        if (method !== "POST") {
          json(response, 405, { error: "method not allowed", code: "bad_request" });
          return;
        }
        const body = await readJsonBody(request);
        if (!isRecord(body)) {
          throw new ChainError("price body must be JSON { satsPerNightowl }", "bad_request");
        }
        const result = desk.updatePrice(
          body.satsPerNightowl as bigint | string | number,
          headerValue(request, "x-operator-signature"),
          operatorMeta(request),
        );
        json(response, 200, result);
        return;
      }

      if (path === "/") {
        if (method !== "GET") {
          json(response, 405, { error: "method not allowed", code: "bad_request" });
          return;
        }
        json(response, 200, {
          service: "nightowl-btc-desk",
          endpoints: {
            "GET /health": "Liveness.",
            "GET /status": "Safe health summary: audit health, reconciliation hold and price freshness.",
            "GET /price": "Current NIGHTOWL price in sats and freshness.",
            "POST /price": "Operator-only signed price update; JSON { satsPerNightowl }.",
            "POST /quote":
              "Create a NIGHTOWL quote and BTC order from JSON { nightowlAddress, nightowlUnits, buyerBtcRefundAddress?, idempotencyKey? }.",
            "GET /orders/:orderId": "Read order status and refresh the read-only BTC payment check.",
            "POST /orders/:orderId/payout":
              "Operator-only payout. Send x-operator-signature: HMAC-SHA256 hex of nightowl-btc-desk/payout:<orderId>.",
            "POST /orders/:orderId/review":
              "Operator-only manual review action: approve_payment, reject, refund, confirm_payout or retry_payout.",
            "POST /orders/archive": "Operator-only archive of closed orders; JSON { before? }.",
            "POST /payouts/pause": "Operator-only pause for all payouts; JSON { reason }.",
            "POST /payouts/resume": "Operator-only resume for payouts.",
            "GET /payouts/status": "Read whether payouts are paused.",
            "POST /reconciliation/run": "Operator-only chain, treasury and payout reconciliation with automatic halt on mismatch.",
            "GET /reconciliation": "Operator-only reconciliation totals; supports from and to query times.",
            "GET /reconciliation/export":
              "Operator-only CSV reconciliation export; requires format=csv and supports from and to query times.",
            "GET /audit/verify": "Operator-only audit chain verification and current head.",
            "GET /holds": "Operator-only view of review and reorg holds with suggested recovery actions.",
          },
        });
        return;
      }

      if (path === "/quote") {
        if (method !== "POST") {
          json(response, 405, { error: "method not allowed", code: "bad_request" });
          return;
        }
        const body = await readJsonBody(request);
        if (!isRecord(body)) {
          throw new ChainError("request body must be a JSON object", "bad_request");
        }
        const idempotencyKeyHeader = headerValue(request, "idempotency-key").trim();
        const idempotencyKeyRaw =
          idempotencyKeyHeader !== ""
            ? idempotencyKeyHeader
            : typeof body.idempotencyKey === "string"
              ? body.idempotencyKey
              : undefined;
        const clientKey = request.socket.remoteAddress ?? "unknown";
        const existingIdempotent =
          idempotencyKeyRaw === undefined
            ? null
            : desk.findOrderIdByIdempotencyKey(idempotencyKeyRaw);
        if (maxOpenOrdersPerClient !== null && existingIdempotent === null) {
          const statuses = new Map(
            desk.listOrders().map((existing) => [existing.orderId, existing.status]),
          );
          const ids = openOrdersByClient.get(clientKey) ?? new Set<string>();
          for (const id of [...ids]) {
            const status = statuses.get(id);
            if (status === undefined || status === "expired" || status === "paid_out") {
              ids.delete(id);
            }
          }
          if (ids.size >= maxOpenOrdersPerClient) {
            throw new ChainError(
              `client already has ${ids.size} open orders (limit ${maxOpenOrdersPerClient})`,
              "order_limit_exceeded",
            );
          }
          openOrdersByClient.set(clientKey, ids);
        }
        const order = desk.createOrder({
          nightowlAddress: body.nightowlAddress as string,
          nightowlUnits: body.nightowlUnits as string | bigint,
          ...(body.buyerBtcRefundAddress === undefined
            ? {}
            : { buyerBtcRefundAddress: body.buyerBtcRefundAddress as string | null }),
          ...(idempotencyKeyRaw === undefined ? {} : { idempotencyKey: idempotencyKeyRaw }),
        });
        if (
          maxOpenOrdersPerClient !== null &&
          existingIdempotent === null &&
          order.status !== "expired" &&
          order.status !== "paid_out"
        ) {
          const ids = openOrdersByClient.get(clientKey) ?? new Set<string>();
          ids.add(order.orderId);
          openOrdersByClient.set(clientKey, ids);
        }
        json(response, 200, order);
        return;
      }

      if (path === "/payouts/status") {
        if (method !== "GET") {
          json(response, 405, { error: "method not allowed", code: "bad_request" });
          return;
        }
        json(response, 200, desk.getPayoutControl());
        return;
      }

      if (path === "/payouts/pause") {
        if (method !== "POST") {
          json(response, 405, { error: "method not allowed", code: "bad_request" });
          return;
        }
        const body = await readJsonBody(request);
        if (!isRecord(body) || typeof body.reason !== "string") {
          throw new ChainError("pause body must be JSON { reason }", "bad_request");
        }
        const result = desk.pausePayouts(
          body.reason,
          headerValue(request, "x-operator-signature"),
          operatorMeta(request),
        );
        json(response, 200, result);
        return;
      }

      if (path === "/payouts/resume") {
        if (method !== "POST") {
          json(response, 405, { error: "method not allowed", code: "bad_request" });
          return;
        }
        const result = desk.resumePayouts(
          headerValue(request, "x-operator-signature"),
          operatorMeta(request),
        );
        json(response, 200, result);
        return;
      }

      if (path === "/audit/verify") {
        if (method !== "GET") {
          json(response, 405, { error: "method not allowed", code: "bad_request" });
          return;
        }
        desk.authorizeOperator(
          "report",
          "audit-log",
          headerValue(request, "x-operator-signature"),
          operatorMeta(request),
        );
        json(response, 200, desk.verifyAudit());
        return;
      }

      if (path === "/holds") {
        if (method !== "GET") {
          json(response, 405, { error: "method not allowed", code: "bad_request" });
          return;
        }
        desk.authorizeOperator(
          "report",
          "holds",
          headerValue(request, "x-operator-signature"),
          operatorMeta(request),
        );
        json(response, 200, { holds: desk.listHolds() });
        return;
      }

      if (path === "/reconciliation/export") {
        if (method !== "GET") {
          json(response, 405, { error: "method not allowed", code: "bad_request" });
          return;
        }
        if (url.searchParams.get("format") !== "csv") {
          throw new ChainError("format=csv is required", "bad_request");
        }
        desk.authorizeOperator(
          "report",
          "reconciliation",
          headerValue(request, "x-operator-signature"),
          operatorMeta(request),
        );
        const from = parseTimeParam(url, "from");
        const to = parseTimeParam(url, "to");
        const exported = desk.reconciliationExport({
          ...(from === undefined ? {} : { from }),
          ...(to === undefined ? {} : { to }),
        });
        if (!exported.checks.ok) {
          throw new ChainError(
            `reconciliation totals do not match: ${exported.checks.mismatches.join("; ")}`,
            "reconciliation_mismatch",
          );
        }
        const filename = `btc-desk-reconciliation-${from ?? "start"}-${to ?? "latest"}.csv`;
        const body = Buffer.from(exported.csv, "utf8");
        response.writeHead(200, {
          "content-type": "text/csv; charset=utf-8",
          "content-length": String(body.length),
          "content-disposition": `attachment; filename="${filename}"`,
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        });
        response.end(body);
        return;
      }

      if (path === "/reconciliation") {
        if (method !== "GET") {
          json(response, 405, { error: "method not allowed", code: "bad_request" });
          return;
        }
        desk.authorizeOperator(
          "report",
          "reconciliation",
          headerValue(request, "x-operator-signature"),
          operatorMeta(request),
        );
        const from = parseTimeParam(url, "from");
        const to = parseTimeParam(url, "to");
        json(
          response,
          200,
          desk.reconciliationReport({
            ...(from === undefined ? {} : { from }),
            ...(to === undefined ? {} : { to }),
          }),
        );
        return;
      }

      if (path === "/reconciliation/run") {
        if (method !== "POST") {
          json(response, 405, { error: "method not allowed", code: "bad_request" });
          return;
        }
        desk.authorizeOperator(
          "report",
          "reconciliation",
          headerValue(request, "x-operator-signature"),
          operatorMeta(request),
        );
        const result = await desk.runReconciliation();
        json(response, 200, result);
        return;
      }

      if (path === "/orders/archive") {
        if (method !== "POST") {
          json(response, 405, { error: "method not allowed", code: "bad_request" });
          return;
        }
        const body = await readJsonBody(request);
        if (!isRecord(body)) {
          throw new ChainError("archive body must be a JSON object", "bad_request");
        }
        if (
          body.before !== undefined &&
          (!Number.isSafeInteger(body.before) || (body.before as number) < 0)
        ) {
          throw new ChainError("archive before must be a non-negative whole number", "bad_request");
        }
        const result = desk.archiveClosedOrders(
          headerValue(request, "x-operator-signature"),
          body.before === undefined ? {} : { before: body.before as number },
          operatorMeta(request),
        );
        json(response, 200, result);
        return;
      }

      const payoutMatch = /^\/orders\/([^/]+)\/payout$/.exec(path);
      if (payoutMatch) {
        if (method !== "POST") {
          json(response, 405, { error: "method not allowed", code: "bad_request" });
          return;
        }
        const orderId = decodeOrderId(payoutMatch[1]!);
        const result = await desk.payout(
          orderId,
          headerValue(request, "x-operator-signature"),
          operatorMeta(request),
        );
        json(response, 200, result);
        return;
      }

      const reviewMatch = /^\/orders\/([^/]+)\/review$/.exec(path);
      if (reviewMatch) {
        if (method !== "POST") {
          json(response, 405, { error: "method not allowed", code: "bad_request" });
          return;
        }
        const orderId = decodeOrderId(reviewMatch[1]!);
        const body = await readJsonBody(request);
        if (!isRecord(body)) {
          throw new ChainError("review body must be a JSON object", "bad_request");
        }
        const reviewInput: Parameters<BtcDesk["resolveReview"]>[2] = {
          action: body.action as Parameters<BtcDesk["resolveReview"]>[2]["action"],
          reason: body.reason as string,
          ...(typeof body.txid === "string" ? { txid: body.txid } : {}),
        };
        const result = await desk.resolveReview(
          orderId,
          headerValue(request, "x-operator-signature"),
          reviewInput,
          operatorMeta(request),
        );
        json(response, 200, result);
        return;
      }

      const orderMatch = /^\/orders\/([^/]+)$/.exec(path);
      if (orderMatch) {
        if (method !== "GET") {
          json(response, 405, { error: "method not allowed", code: "bad_request" });
          return;
        }
        const orderId = decodeOrderId(orderMatch[1]!);
        const order = await desk.checkPayment(orderId);
        json(response, 200, order);
        return;
      }

      json(response, 404, { error: "not found", code: "not_found", path });
    } catch (error) {
      if (response.writableEnded || response.destroyed) return;
      if (error instanceof ChainError) {
        json(response, statusFor(error), {
          error: errorMessage(error),
          code: errorCode(error),
        });
        return;
      }
      json(response, 500, { error: "internal error", code: "internal_error" });
    }
  };

  const server: Server = createServer((request, response) => {
    void handle(request, response).catch(() => {
      if (!response.headersSent) {
        json(response, 500, { error: "internal error", code: "internal_error" });
      } else {
        response.destroy();
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });

  const address = server.address();
  const actualPort = typeof address === "object" && address ? address.port : port;
  let monitor: BtcDeskMonitor | null = null;
  if (monitorIntervalMs > 0) {
    monitor = startBtcDeskMonitor({
      desk,
      intervalMs: monitorIntervalMs,
      concurrency: options.monitorConcurrency,
      pendingPayoutAlertMs,
      onEvent: monitorEvent,
    });
  }
  let heartbeat: BtcDeskHeartbeat | null = null;
  if (heartbeatUrl !== undefined) {
    heartbeat = startBtcDeskHeartbeat({
      url: heartbeatUrl,
      intervalMs: heartbeatIntervalMs,
      fetchImpl: options.heartbeatFetch,
      now: options.now,
      desk,
      auditLog,
    });
  }

  return {
    port: actualPort,
    desk,
    async stop(): Promise<void> {
      heartbeat?.stop();
      heartbeat = null;
      monitor?.stop();
      monitor = null;
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      desk.close();
    },
  };
}
