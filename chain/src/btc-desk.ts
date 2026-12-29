/**
 * Small prototype of the NIGHTOWL BTC buy desk.
 *
 * This module is deliberately not a live bridge. A buyer gets a quote for
 * native NIGHTOWL, pays BTC to the operator's address, and an operator signs
 * the payout after the mock watcher sees the exact payment and enough
 * confirmations. There is no real Bitcoin watcher, no chain broadcast and no
 * key file here. The operator secret comes from the environment or the caller,
 * and the payout and watcher are injected.
 */

import { createHmac, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { isValidAddress } from "./crypto.ts";
import { BtcDeskAuditLog, buildReconciliationExport, buildReconciliationReport } from "./btc-desk-audit.ts";
import type {
  AuditVerifyResult,
  BtcDeskEvent,
  ReconciliationExport,
  ReconciliationInputOrder,
  ReconciliationOptions,
  ReconciliationReport,
} from "./btc-desk-audit.ts";
import { OperatorAuth } from "./btc-desk-auth.ts";
import type { OperatorAction, OperatorAuthInput } from "./btc-desk-auth.ts";
import { acquireStateLock, writeJsonStateFile } from "./btc-desk-state.ts";
import type { StateLockHandle } from "./btc-desk-state.ts";
import { ChainError } from "./errors.ts";
import { UNIT } from "./units.ts";

export const DUST_FLOOR_SAT = 546;
export const OPERATOR_SECRET_ENV = "NIGHTOWL_BTC_DESK_OPERATOR_SECRET";

const MIN_OPERATOR_SECRET_LENGTH = 32;
const DEFAULT_CONFIRMATIONS = 3;
const DEFAULT_QUOTE_TTL_MS = 10 * 60 * 1000;
const SAT_PER_BTC = 100_000_000;
const PAYOUT_DOMAIN = "nightowl-btc-desk/payout";
const WHOLE_UNITS_PATTERN = /^(0|[1-9]\d*)$/;
const STATE_VERSION = 1;

export type DeskOrderStatus =
  | "awaiting_payment"
  | "confirming"
  | "paid"
  | "review_required"
  | "expired"
  | "paid_out";

export interface BtcPaymentObservation {
  txid: string;
  address: string;
  sats: number;
  confirmations: number;
}

/** Read-only payment view. expectedSats lets a watcher prefer the exact output. */
export interface BtcWatcher {
  observe(address: string, expectedSats?: number): Promise<BtcPaymentObservation | null>;
  /** Optional full UTXO list, used to detect split, partial and extra payments. */
  observeAll?(address: string): Promise<BtcPaymentObservation[]>;
}

export interface PayoutInstruction {
  orderId: string;
  to: string;
  units: bigint;
}

export interface PayoutReceipt {
  txid: string;
}

export interface PayoutContext {
  attemptId: string;
}

export type PayoutNightowl = (
  instruction: PayoutInstruction,
  context?: PayoutContext,
) => Promise<PayoutReceipt>;

export type ReviewAction =
  | "approve_payment"
  | "reject"
  | "refund"
  | "confirm_payout"
  | "retry_payout";

export interface ReviewInput {
  action: ReviewAction;
  reason: string;
  txid?: string;
}

export interface OperatorAuthMeta {
  timestamp?: string;
  nonce?: string;
}

export type BtcAddressProvider = (usedAddresses: ReadonlySet<string>) => string;

export interface BtcDeskOptions {
  operatorSecret: string;
  /** Sats for one whole NIGHTOWL (1e8 base units). */
  priceSatsPerNightowl: bigint;
  maxSatsPerOrder: number;
  watcher: BtcWatcher;
  payout: PayoutNightowl;
  minConfirmations?: number;
  quoteTtlMs?: number;
  now?: () => number;
  newOrderId?: () => string;
  newBtcAddress?: BtcAddressProvider;
  /** Optional JSON file for orders. No secrets or signatures are written. */
  statePath?: string;
  /** Hold the state file lock. Defaults to true when statePath is set. */
  stateLock?: boolean;
  /** Keep a `.bak` copy of the previous state file. Defaults to true. */
  stateBackup?: boolean;
  /** Additional operator secrets accepted during key rotation. */
  previousOperatorSecrets?: string[];
  /** Test-only opt-out: allow legacy static payout signatures without timestamp and nonce. */
  allowLegacyAuthForTests?: boolean;
  /** Optional JSON file that keeps fresh-auth nonces across restarts. */
  nonceStatePath?: string;
  /** Append-only audit log file. No secrets or signatures are written. */
  auditPath?: string;
  /** Optional injected audit log; takes priority over auditPath. */
  auditLog?: BtcDeskAuditLog;
  onAuditEvent?: (event: BtcDeskEvent) => void | Promise<void>;
  /** Minimum wait after payment confirmation before payout is allowed. */
  payoutDelayMs?: number;
  /** Automatically pause all payouts when a reorg hold is detected. */
  pauseOnReorg?: boolean;
  /** Optional treasury balance reader, in NIGHTOWL base units. */
  treasuryBalance?: () => Promise<bigint>;
  /** Put a late payment after expiry into manual review instead of ignoring it. */
  latePaymentReview?: boolean;
}

export interface DeskOrderView {
  orderId: string;
  status: DeskOrderStatus;
  nightowlAddress: string;
  nightowlUnits: string;
  sats: number;
  amountBtc: string;
  btcAddress: string;
  bip21: string;
  requiredConfirmations: number;
  createdAt: number;
  expiresAt: number;
  btcTxid: string | null;
  confirmations: number;
  payoutTxid: string | null;
  reorgHold: boolean;
  paidAt: number | null;
  payoutAttemptId: string | null;
  payoutAttemptStatus: "pending" | "failed" | "confirmed" | null;
  payoutAttemptStartedAt: number | null;
  refundTxid: string | null;
  reviewResolution: string | null;
}

export interface PayoutControlView {
  paused: boolean;
  reason: string | null;
  pausedAt: number | null;
}

export interface PayoutResult {
  orderId: string;
  status: "paid_out";
  txid: string;
  alreadyPaid: boolean;
}

export interface DeskHoldView {
  orderId: string;
  status: DeskOrderStatus;
  reorgHold: boolean;
  btcTxid: string | null;
  payoutTxid: string | null;
  payoutAttemptId: string | null;
  payoutAttemptStatus: "pending" | "failed" | "confirmed" | null;
  payoutAttemptStartedAt: number | null;
  payoutAttemptTxid: string | null;
  expectedPayoutMemo: string | null;
  reviewResolution: string | null;
  reviewReason: string | null;
  suggestedActions: ReviewAction[];
}

interface PayoutAttempt {
  id: string;
  startedAt: number;
  status: "pending" | "failed" | "confirmed";
  txid: string | null;
}

interface PayoutPause {
  reason: string;
  at: number;
}

interface InternalOrder {
  orderId: string;
  status: DeskOrderStatus;
  nightowlAddress: string;
  nightowlUnits: bigint;
  sats: number;
  amountBtc: string;
  btcAddress: string;
  bip21: string;
  requiredConfirmations: number;
  createdAt: number;
  expiresAt: number;
  btcTxid: string | null;
  confirmations: number;
  payoutTxid: string | null;
  /** True when a reorg dropped a paid order below its confirmations. */
  reorgHold: boolean;
  paidAt: number | null;
  payoutAttempt: PayoutAttempt | null;
  refundTxid: string | null;
  reviewResolution: string | null;
  reviewReason: string | null;
  reviewResolvedAt: number | null;
}

export const REVIEW_ACTIONS = new Set<ReviewAction>([
  "approve_payment",
  "reject",
  "refund",
  "confirm_payout",
  "retry_payout",
]);
const REVIEW_RESOLUTIONS = new Set([
  "approved",
  "rejected",
  "refunded",
  "payout_confirmed",
  "payout_retried",
]);

const ORDER_STATUSES = new Set<DeskOrderStatus>([
  "awaiting_payment",
  "confirming",
  "paid",
  "review_required",
  "expired",
  "paid_out",
]);

function corruptState(statePath: string): ChainError {
  return new ChainError(
    `BTC desk state ${JSON.stringify(statePath)} is corrupt`,
    "state_corrupt",
  );
}

function parseStoredOrder(value: unknown, statePath: string): InternalOrder {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw corruptState(statePath);
  }
  const raw = value as Record<string, unknown>;
  const orderId = raw.orderId;
  const statusRaw = raw.status;
  const nightowlAddress = raw.nightowlAddress;
  const unitsRaw = raw.nightowlUnits;
  const sats = raw.sats;
  const amountBtc = raw.amountBtc;
  const btcAddress = raw.btcAddress;
  const bip21 = raw.bip21;
  const requiredConfirmations = raw.requiredConfirmations;
  const createdAt = raw.createdAt;
  const expiresAt = raw.expiresAt;
  const btcTxid = raw.btcTxid;
  const confirmations = raw.confirmations;
  const payoutTxid = raw.payoutTxid;
  const reorgHoldRaw = raw.reorgHold;
  const paidAtRaw = raw.paidAt;
  const payoutAttemptRaw = raw.payoutAttempt;
  const refundTxidRaw = raw.refundTxid;
  const reviewResolutionRaw = raw.reviewResolution;
  const reviewReasonRaw = raw.reviewReason;
  const reviewResolvedAtRaw = raw.reviewResolvedAt;

  if (typeof orderId !== "string" || orderId.trim() === "") throw corruptState(statePath);
  if (typeof statusRaw !== "string" || !ORDER_STATUSES.has(statusRaw as DeskOrderStatus)) {
    throw corruptState(statePath);
  }
  const status = statusRaw as DeskOrderStatus;
  if (typeof nightowlAddress !== "string" || !isValidAddress(nightowlAddress)) {
    throw corruptState(statePath);
  }
  if (typeof unitsRaw !== "string" || !WHOLE_UNITS_PATTERN.test(unitsRaw)) {
    throw corruptState(statePath);
  }
  const nightowlUnits = BigInt(unitsRaw);
  if (nightowlUnits <= 0n) throw corruptState(statePath);
  if (!Number.isSafeInteger(sats) || (sats as number) <= 0) throw corruptState(statePath);
  if (typeof amountBtc !== "string" || amountBtc === "") throw corruptState(statePath);
  if (typeof btcAddress !== "string" || btcAddress === "") throw corruptState(statePath);
  if (typeof bip21 !== "string" || bip21 === "") throw corruptState(statePath);
  if (!Number.isInteger(requiredConfirmations) || (requiredConfirmations as number) < 1) {
    throw corruptState(statePath);
  }
  if (!Number.isSafeInteger(createdAt) || !Number.isSafeInteger(expiresAt)) {
    throw corruptState(statePath);
  }
  if (btcTxid !== null && (typeof btcTxid !== "string" || btcTxid.trim() === "")) {
    throw corruptState(statePath);
  }
  if (!Number.isInteger(confirmations) || (confirmations as number) < 0) {
    throw corruptState(statePath);
  }
  if (payoutTxid !== null && (typeof payoutTxid !== "string" || payoutTxid.trim() === "")) {
    throw corruptState(statePath);
  }
  if (status === "paid_out" && typeof payoutTxid !== "string") {
    throw corruptState(statePath);
  }
  if (status !== "paid_out" && payoutTxid !== null) {
    throw corruptState(statePath);
  }
  let reorgHold = false;
  if (reorgHoldRaw !== undefined) {
    if (typeof reorgHoldRaw !== "boolean") throw corruptState(statePath);
    reorgHold = reorgHoldRaw;
  }
  if (reorgHold && status !== "review_required") throw corruptState(statePath);

  let paidAt: number | null = null;
  if (paidAtRaw !== undefined && paidAtRaw !== null) {
    if (!Number.isSafeInteger(paidAtRaw) || (paidAtRaw as number) < 0) throw corruptState(statePath);
    paidAt = paidAtRaw as number;
  }

  let payoutAttempt: PayoutAttempt | null = null;
  if (payoutAttemptRaw !== undefined && payoutAttemptRaw !== null) {
    if (typeof payoutAttemptRaw !== "object" || Array.isArray(payoutAttemptRaw)) {
      throw corruptState(statePath);
    }
    const attempt = payoutAttemptRaw as Record<string, unknown>;
    const attemptTxid = attempt.txid;
    if (
      typeof attempt.id !== "string" ||
      attempt.id.trim() === "" ||
      !Number.isSafeInteger(attempt.startedAt) ||
      (attempt.startedAt as number) < 0 ||
      (attempt.status !== "pending" &&
        attempt.status !== "failed" &&
        attempt.status !== "confirmed") ||
      (attemptTxid !== null && (typeof attemptTxid !== "string" || attemptTxid.trim() === ""))
    ) {
      throw corruptState(statePath);
    }
    if (attempt.status === "confirmed" && typeof attemptTxid !== "string") {
      throw corruptState(statePath);
    }
    payoutAttempt = {
      id: attempt.id,
      startedAt: attempt.startedAt as number,
      status: attempt.status,
      txid: attemptTxid as string | null,
    };
  }

  let refundTxid: string | null = null;
  if (refundTxidRaw !== undefined && refundTxidRaw !== null) {
    if (typeof refundTxidRaw !== "string" || refundTxidRaw.trim() === "") {
      throw corruptState(statePath);
    }
    refundTxid = refundTxidRaw;
  }

  let reviewResolution: string | null = null;
  if (reviewResolutionRaw !== undefined && reviewResolutionRaw !== null) {
    if (typeof reviewResolutionRaw !== "string" || !REVIEW_RESOLUTIONS.has(reviewResolutionRaw)) {
      throw corruptState(statePath);
    }
    reviewResolution = reviewResolutionRaw;
  }
  let reviewReason: string | null = null;
  if (reviewReasonRaw !== undefined && reviewReasonRaw !== null) {
    if (typeof reviewReasonRaw !== "string" || reviewReasonRaw.trim() === "") {
      throw corruptState(statePath);
    }
    reviewReason = reviewReasonRaw;
  }
  let reviewResolvedAt: number | null = null;
  if (reviewResolvedAtRaw !== undefined && reviewResolvedAtRaw !== null) {
    if (!Number.isSafeInteger(reviewResolvedAtRaw) || (reviewResolvedAtRaw as number) < 0) {
      throw corruptState(statePath);
    }
    reviewResolvedAt = reviewResolvedAtRaw as number;
  }

  return {
    orderId,
    status,
    nightowlAddress,
    nightowlUnits,
    sats: sats as number,
    amountBtc,
    btcAddress,
    bip21,
    requiredConfirmations: requiredConfirmations as number,
    createdAt: createdAt as number,
    expiresAt: expiresAt as number,
    btcTxid: btcTxid as string | null,
    confirmations: confirmations as number,
    payoutTxid: payoutTxid as string | null,
    reorgHold,
    paidAt,
    payoutAttempt,
    refundTxid,
    reviewResolution,
    reviewReason,
    reviewResolvedAt,
  };
}

export class MockBtcWatcher implements BtcWatcher {
  private readonly payments = new Map<string, BtcPaymentObservation>();

  record(payment: BtcPaymentObservation): void {
    this.payments.set(payment.address, { ...payment });
  }

  setConfirmations(txid: string, confirmations: number): void {
    for (const [address, payment] of this.payments) {
      if (payment.txid === txid) {
        this.payments.set(address, { ...payment, confirmations });
        return;
      }
    }
    throw new ChainError(`mock BTC payment ${JSON.stringify(txid)} not found`, "mock_payment_not_found");
  }

  async observe(address: string, _expectedSats?: number): Promise<BtcPaymentObservation | null> {
    const payment = this.payments.get(address);
    return payment ? { ...payment } : null;
  }
}

export function readOperatorSecret(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env[OPERATOR_SECRET_ENV];
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new ChainError(
      `${OPERATOR_SECRET_ENV} is required; the desk has no built-in secret`,
      "missing_operator_secret",
    );
  }
  return validateOperatorSecret(raw);
}

export function payoutLine(orderId: string): string {
  return `${PAYOUT_DOMAIN}:${orderId}`;
}

export function signPayoutAuthorization(secret: string, orderId: string): string {
  return createHmac("sha256", secret).update(payoutLine(orderId)).digest("hex");
}

function validateOperatorSecret(secret: string): string {
  const value = secret.trim();
  if (value.length < MIN_OPERATOR_SECRET_LENGTH) {
    throw new ChainError(
      `operator secret must be at least ${MIN_OPERATOR_SECRET_LENGTH} characters`,
      "weak_operator_secret",
    );
  }
  return value;
}

function formatBtc(sats: number): string {
  const whole = Math.floor(sats / SAT_PER_BTC);
  const fraction = sats % SAT_PER_BTC;
  return `${whole}.${fraction.toString().padStart(8, "0")}`;
}

function parseNightowlUnits(value: bigint | string): bigint {
  if (typeof value === "bigint") {
    if (value <= 0n) {
      throw new ChainError("nightowlUnits must be greater than zero", "bad_amount");
    }
    return value;
  }
  if (typeof value !== "string" || !WHOLE_UNITS_PATTERN.test(value)) {
    throw new ChainError("nightowlUnits must use whole base units", "bad_amount");
  }
  const units = BigInt(value);
  if (units <= 0n) {
    throw new ChainError("nightowlUnits must be greater than zero", "bad_amount");
  }
  return units;
}

export class BtcDesk {
  private readonly operatorSecret: string;
  private readonly priceSatsPerNightowl: bigint;
  private readonly maxSatsPerOrder: number;
  private readonly minConfirmations: number;
  private readonly quoteTtlMs: number;
  private readonly watcher: BtcWatcher;
  private readonly payoutNightowl: PayoutNightowl;
  private readonly clock: () => number;
  private readonly nextOrderId: () => string;
  private readonly nextBtcAddress: BtcAddressProvider;
  private readonly statePath: string | null;
  private readonly stateBackup: boolean;
  private stateLockHandle: StateLockHandle | null;
  private readonly operatorAuth: OperatorAuth;
  private readonly audit: BtcDeskAuditLog;
  private readonly payoutDelayMs: number;
  private readonly pauseOnReorg: boolean;
  private readonly treasuryBalance: (() => Promise<bigint>) | null;
  private readonly latePaymentReview: boolean;
  private readonly orders = new Map<string, InternalOrder>();
  private readonly inFlightPayouts = new Map<string, Promise<PayoutResult>>();
  private readonly reservedUnits = new Map<string, bigint>();
  private payoutPaused: PayoutPause | null = null;

  constructor(options: BtcDeskOptions) {
    if (typeof options.operatorSecret !== "string" || options.operatorSecret.trim() === "") {
      throw new ChainError(
        `${OPERATOR_SECRET_ENV} is required; the desk has no built-in secret`,
        "missing_operator_secret",
      );
    }
    this.operatorSecret = validateOperatorSecret(options.operatorSecret);
    this.clock = options.now ?? (() => Date.now());
    if (typeof this.clock !== "function") {
      throw new ChainError("the desk clock must be a function", "bad_config");
    }
    const previousOperatorSecrets = options.previousOperatorSecrets ?? [];
    if (
      !Array.isArray(previousOperatorSecrets) ||
      previousOperatorSecrets.some((secret) => typeof secret !== "string")
    ) {
      throw new ChainError("previousOperatorSecrets must be an array of strings", "bad_config");
    }
    this.audit =
      options.auditLog ??
      new BtcDeskAuditLog({
        path: options.auditPath,
        onEvent: options.onAuditEvent,
        now: this.clock,
        secret: this.operatorSecret,
        previousSecrets: previousOperatorSecrets,
      });
    this.operatorAuth = new OperatorAuth({
      secret: this.operatorSecret,
      previousSecrets: previousOperatorSecrets,
      now: this.clock,
      allowLegacyAuthForTests: options.allowLegacyAuthForTests === true,
      nonceStatePath: options.nonceStatePath,
    });

    if (typeof options.priceSatsPerNightowl !== "bigint" || options.priceSatsPerNightowl <= 0n) {
      throw new ChainError("priceSatsPerNightowl must be a positive whole number of sats", "bad_config");
    }
    this.priceSatsPerNightowl = options.priceSatsPerNightowl;

    if (!Number.isSafeInteger(options.maxSatsPerOrder) || options.maxSatsPerOrder < DUST_FLOOR_SAT) {
      throw new ChainError(
        `maxSatsPerOrder must be a whole number of at least ${DUST_FLOOR_SAT} sats`,
        "bad_config",
      );
    }
    this.maxSatsPerOrder = options.maxSatsPerOrder;

    const minConfirmations = options.minConfirmations ?? DEFAULT_CONFIRMATIONS;
    if (!Number.isInteger(minConfirmations) || minConfirmations < 1) {
      throw new ChainError("minConfirmations must be a whole number of at least 1", "bad_config");
    }
    this.minConfirmations = minConfirmations;

    const quoteTtlMs = options.quoteTtlMs ?? DEFAULT_QUOTE_TTL_MS;
    if (!Number.isSafeInteger(quoteTtlMs) || quoteTtlMs <= 0) {
      throw new ChainError("quoteTtlMs must be a positive whole number", "bad_config");
    }
    this.quoteTtlMs = quoteTtlMs;

    if (typeof options.watcher?.observe !== "function") {
      throw new ChainError("a BTC watcher is required", "bad_config");
    }
    this.watcher = options.watcher;

    if (typeof options.payout !== "function") {
      throw new ChainError("a NIGHTOWL payout function is required", "bad_config");
    }
    this.payoutNightowl = options.payout;

    this.nextOrderId = options.newOrderId ?? (() => randomBytes(12).toString("hex"));
    this.nextBtcAddress = options.newBtcAddress ?? (() => `mockbtc1q${randomBytes(20).toString("hex")}`);

    const payoutDelayMs = options.payoutDelayMs ?? 0;
    if (!Number.isSafeInteger(payoutDelayMs) || payoutDelayMs < 0) {
      throw new ChainError("payoutDelayMs must be a non-negative whole number", "bad_config");
    }
    this.payoutDelayMs = payoutDelayMs;
    this.pauseOnReorg = options.pauseOnReorg === true;
    if (options.treasuryBalance !== undefined && typeof options.treasuryBalance !== "function") {
      throw new ChainError("treasuryBalance must be a function", "bad_config");
    }
    this.treasuryBalance = options.treasuryBalance ?? null;
    this.latePaymentReview = options.latePaymentReview === true;
    this.stateBackup = options.stateBackup !== false;

    if (options.statePath !== undefined && options.statePath.trim() === "") {
      throw new ChainError("statePath must not be empty", "bad_config");
    }
    this.statePath = options.statePath?.trim() ?? null;
    const useLock = options.stateLock ?? true;
    this.stateLockHandle =
      useLock && this.statePath !== null ? acquireStateLock(this.statePath) : null;
    try {
      this.loadState();
    } catch (error) {
      this.stateLockHandle?.release();
      this.stateLockHandle = null;
      throw error;
    }
  }

  /** Release the state lock and stop any resources owned by this desk. */
  close(): void {
    this.stateLockHandle?.release();
    this.stateLockHandle = null;
  }

  createOrder(input: { nightowlAddress: string; nightowlUnits: bigint | string }): DeskOrderView {
    if (!isValidAddress(input.nightowlAddress)) {
      throw new ChainError("invalid NIGHTOWL address", "bad_address");
    }
    const nightowlUnits = parseNightowlUnits(input.nightowlUnits);
    const satsBig =
      (nightowlUnits * this.priceSatsPerNightowl + UNIT - 1n) / UNIT;
    if (satsBig > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new ChainError("order exceeds the desk BTC limit", "over_limit");
    }
    const sats = Number(satsBig);
    if (sats < DUST_FLOOR_SAT) {
      throw new ChainError(
        `order is below the ${DUST_FLOOR_SAT} sat dust floor`,
        "below_dust",
      );
    }
    if (sats > this.maxSatsPerOrder) {
      throw new ChainError(
        `order of ${sats} sat exceeds the desk BTC limit of ${this.maxSatsPerOrder} sat`,
        "over_limit",
      );
    }

    const orderId = this.nextOrderId();
    if (this.orders.has(orderId)) {
      throw new ChainError(`order ID ${JSON.stringify(orderId)} already exists`, "duplicate_order");
    }
    const usedAddresses = new Set([...this.orders.values()].map((order) => order.btcAddress));
    const btcAddress = this.nextBtcAddress(usedAddresses).trim();
    if (btcAddress === "") {
      throw new ChainError("the BTC address provider returned an empty address", "bad_config");
    }
    if (usedAddresses.has(btcAddress)) {
      throw new ChainError(
        `BTC address ${JSON.stringify(btcAddress)} is already used by another order`,
        "duplicate_btc_address",
      );
    }

    const createdAt = this.clock();
    const amountBtc = formatBtc(sats);
    const order: InternalOrder = {
      orderId,
      status: "awaiting_payment",
      nightowlAddress: input.nightowlAddress,
      nightowlUnits,
      sats,
      amountBtc,
      btcAddress,
      bip21: `bitcoin:${btcAddress}?amount=${amountBtc}`,
      requiredConfirmations: this.minConfirmations,
      createdAt,
      expiresAt: createdAt + this.quoteTtlMs,
      btcTxid: null,
      confirmations: 0,
      payoutTxid: null,
      reorgHold: false,
      paidAt: null,
      payoutAttempt: null,
      refundTxid: null,
      reviewResolution: null,
      reviewReason: null,
      reviewResolvedAt: null,
    };
    this.orders.set(orderId, order);
    this.saveState();
    this.auditRecord("order_created", orderId, { sats, btcAddress });
    return this.view(order);
  }

  getOrder(orderId: string): DeskOrderView {
    return this.view(this.requireOrder(orderId));
  }

  listOrders(): DeskOrderView[] {
    return [...this.orders.values()].map((order) => this.view(order));
  }

  listHolds(): DeskHoldView[] {
    return [...this.orders.values()]
      .filter((order) => order.status === "review_required" || order.reorgHold)
      .map((order) => {
        const attempt = order.payoutAttempt;
        const suggestedActions: ReviewAction[] = [];
        if (order.status === "review_required") {
          if (attempt !== null) {
            suggestedActions.push("confirm_payout", "retry_payout");
          }
          if (attempt?.status !== "pending") {
            suggestedActions.push("approve_payment");
          }
          suggestedActions.push("reject", "refund");
        }
        return {
          orderId: order.orderId,
          status: order.status,
          reorgHold: order.reorgHold,
          btcTxid: order.btcTxid,
          payoutTxid: order.payoutTxid,
          payoutAttemptId: attempt?.id ?? null,
          payoutAttemptStatus: attempt?.status ?? null,
          payoutAttemptStartedAt: attempt?.startedAt ?? null,
          payoutAttemptTxid: attempt?.txid ?? null,
          expectedPayoutMemo:
            attempt === null ? null : `nightowl-btc-desk-payout:${attempt.id}`,
          reviewResolution: order.reviewResolution,
          reviewReason: order.reviewReason,
          suggestedActions,
        };
      });
  }

  getPayoutControl(): PayoutControlView {
    return {
      paused: this.payoutPaused !== null,
      reason: this.payoutPaused?.reason ?? null,
      pausedAt: this.payoutPaused?.at ?? null,
    };
  }

  readAuditEvents(): BtcDeskEvent[] {
    return this.audit.readEvents();
  }

  verifyAudit(): AuditVerifyResult {
    return this.audit.verify();
  }

  reconciliationReport(options: ReconciliationOptions = {}): ReconciliationReport {
    return buildReconciliationReport(this.reconciliationOrders(), this.audit.readEvents(), options);
  }

  reconciliationExport(options: ReconciliationOptions = {}): ReconciliationExport {
    return buildReconciliationExport(this.reconciliationOrders(), this.audit.readEvents(), options);
  }

  private reconciliationOrders(): ReconciliationInputOrder[] {
    return [...this.orders.values()].map((order) => ({
      orderId: order.orderId,
      status: order.status,
      sats: order.sats,
      nightowlUnits: order.nightowlUnits.toString(),
      btcTxid: order.btcTxid,
      payoutTxid: order.payoutTxid,
      refundTxid: order.refundTxid,
      reorgHold: order.reorgHold,
      createdAt: order.createdAt,
      paidAt: order.paidAt,
    }));
  }

  authorizeOperator(
    action: OperatorAction,
    orderId: string,
    authorization: string,
    meta: OperatorAuthMeta = {},
  ): void {
    if (!this.verifyOperatorAuthorization(action, orderId, authorization, meta)) {
      throw new ChainError(
        "only the operator can authorize a NIGHTOWL payout",
        "invalid_operator_authorization",
      );
    }
  }

  pausePayouts(
    reason: string,
    authorization: string,
    meta: OperatorAuthMeta = {},
  ): PayoutControlView {
    this.authorizeOperator("pause", "payout-control", authorization, meta);
    if (typeof reason !== "string" || reason.trim() === "" || reason.trim().length > 500) {
      throw new ChainError("a pause reason of 1-500 characters is required", "bad_request");
    }
    this.payoutPaused = { reason: reason.trim(), at: this.clock() };
    this.saveState();
    this.auditRecord("payouts_paused", null, { reason: this.payoutPaused.reason });
    return this.getPayoutControl();
  }

  resumePayouts(authorization: string, meta: OperatorAuthMeta = {}): PayoutControlView {
    this.authorizeOperator("resume", "payout-control", authorization, meta);
    this.payoutPaused = null;
    this.saveState();
    this.auditRecord("payouts_resumed", null);
    return this.getPayoutControl();
  }

  resolveReview(
    orderId: string,
    authorization: string,
    input: ReviewInput,
    meta: OperatorAuthMeta = {},
  ): DeskOrderView {
    this.authorizeOperator("review", orderId, authorization, meta);
    const order = this.requireOrder(orderId);
    if (typeof input !== "object" || input === null) {
      throw new ChainError("review input must be an object", "bad_request");
    }
    if (!REVIEW_ACTIONS.has(input.action)) {
      throw new ChainError("unknown review action", "bad_request");
    }
    if (typeof input.reason !== "string" || input.reason.trim() === "" || input.reason.trim().length > 500) {
      throw new ChainError("a review reason of 1-500 characters is required", "bad_request");
    }
    const reason = input.reason.trim();
    const txidRaw = typeof input.txid === "string" ? input.txid.trim() : "";
    const now = this.clock();
    const finish = (resolution: string): DeskOrderView => {
      order.reviewResolution = resolution;
      order.reviewReason = reason;
      order.reviewResolvedAt = now;
      this.saveState();
      this.auditRecord("review_resolved", orderId, {
        action: input.action,
        resolution,
        reason,
        ...(txidRaw === "" ? {} : { txid: txidRaw }),
      });
      return this.view(order);
    };
    const cancelPendingPayout = (): void => {
      if (order.payoutAttempt?.status === "pending") {
        order.payoutAttempt = { ...order.payoutAttempt, status: "failed", txid: null };
      }
    };

    switch (input.action) {
      case "approve_payment": {
        if (order.status !== "review_required") {
          throw new ChainError(`order ${orderId} is not in review`, "review_not_allowed");
        }
        if (order.payoutAttempt?.status === "pending") {
          throw new ChainError(
            `order ${orderId} has a pending payout; use confirm_payout or retry_payout first`,
            "review_not_allowed",
          );
        }
        const txid = txidRaw === "" ? order.btcTxid : txidRaw;
        if (txid === null || txid.trim() === "") {
          throw new ChainError("approving a payment needs a BTC transaction id", "bad_request");
        }
        order.btcTxid = txid;
        order.reorgHold = false;
        order.paidAt = now;
        order.status = "paid";
        this.auditRecord("order_status_changed", orderId, {
          from: "review_required",
          to: "paid",
          resolution: "approved",
        });
        return finish("approved");
      }
      case "reject": {
        if (order.status !== "review_required" && order.status !== "expired") {
          throw new ChainError(`order ${orderId} is not in review`, "review_not_allowed");
        }
        const from = order.status;
        cancelPendingPayout();
        order.reorgHold = false;
        order.status = "expired";
        order.paidAt = null;
        this.auditRecord("order_status_changed", orderId, {
          from,
          to: "expired",
          resolution: "rejected",
        });
        return finish("rejected");
      }
      case "refund": {
        if (order.status !== "review_required" && order.status !== "expired" && order.status !== "paid") {
          throw new ChainError(`order ${orderId} cannot be refunded in status ${order.status}`, "review_not_allowed");
        }
        if (txidRaw === "") {
          throw new ChainError("a refund needs a BTC refund transaction id", "bad_request");
        }
        const from = order.status;
        cancelPendingPayout();
        order.refundTxid = txidRaw;
        order.reorgHold = false;
        order.status = "expired";
        order.paidAt = null;
        this.auditRecord("order_status_changed", orderId, {
          from,
          to: "expired",
          resolution: "refunded",
        });
        return finish("refunded");
      }
      case "confirm_payout": {
        if (order.status !== "review_required" || order.payoutAttempt === null) {
          throw new ChainError(`order ${orderId} has no pending payout to confirm`, "review_not_allowed");
        }
        if (txidRaw === "") {
          throw new ChainError("confirming a payout needs a NIGHTOWL transaction id", "bad_request");
        }
        order.payoutTxid = txidRaw;
        order.payoutAttempt = {
          ...order.payoutAttempt,
          status: "confirmed",
          txid: txidRaw,
        };
        order.status = "paid_out";
        order.reorgHold = false;
        this.auditRecord("order_status_changed", orderId, {
          from: "review_required",
          to: "paid_out",
          resolution: "payout_confirmed",
        });
        return finish("payout_confirmed");
      }
      case "retry_payout": {
        if (order.status !== "review_required" || order.payoutAttempt === null) {
          throw new ChainError(`order ${orderId} has no pending payout to retry`, "review_not_allowed");
        }
        order.payoutAttempt = {
          ...order.payoutAttempt,
          status: "failed",
          txid: null,
        };
        order.reorgHold = false;
        order.paidAt = now;
        order.status = "paid";
        this.auditRecord("order_status_changed", orderId, {
          from: "review_required",
          to: "paid",
          resolution: "payout_retried",
        });
        return finish("payout_retried");
      }
    }
  }

  async checkPayment(orderId: string): Promise<DeskOrderView> {
    const order = this.requireOrder(orderId);
    const wasExpired = order.status === "expired";
    const approved = order.reviewResolution === "approved";
    if (order.status === "paid_out") return this.view(order);
    if (wasExpired) {
      if (!this.latePaymentReview || order.reviewResolution !== null) return this.view(order);
    } else if (order.status === "review_required" && !order.reorgHold) {
      return this.view(order);
    } else if (order.status === "awaiting_payment" && this.clock() > order.expiresAt) {
      order.status = "expired";
      order.reorgHold = false;
      this.auditRecord("order_status_changed", orderId, {
        from: "awaiting_payment",
        to: "expired",
        reason: "quote_expired",
      });
      this.saveState();
      return this.view(order);
    }

    const fromStatus = order.status;
    // A paid order is rechecked so a reorg can move it back to review_required.
    const reorgCheck = order.status === "paid" || order.reorgHold;
    let observation: BtcPaymentObservation | null;
    try {
      observation = await this.observeOrder(order);
    } catch (error) {
      this.auditRecord("payment_check_failed", orderId, {
        status: order.status,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
    if (!observation || observation.address !== order.btcAddress) {
      if (wasExpired) return this.view(order);
      if (reorgCheck) {
        order.status = "review_required";
        order.reorgHold = true;
        order.confirmations = 0;
        order.paidAt = null;
        this.handleReorgPause(orderId);
        if (fromStatus !== order.status || order.confirmations !== 0) {
          this.auditRecord("order_status_changed", orderId, {
            from: fromStatus,
            to: "review_required",
            reason: "reorg_payment_missing",
            confirmations: 0,
          });
        }
        this.saveState();
      }
      return this.view(order);
    }
    if (
      !Number.isSafeInteger(observation.sats) ||
      (observation.sats !== order.sats && !approved) ||
      observation.sats <= 0 ||
      typeof observation.txid !== "string" ||
      observation.txid.trim() === ""
    ) {
      if (wasExpired) return this.view(order);
      const reason =
        Number.isSafeInteger(observation.sats) && observation.sats !== order.sats
          ? "wrong_amount"
          : "bad_payment_observation";
      order.status = "review_required";
      order.reorgHold = reorgCheck;
      if (reorgCheck) {
        order.confirmations = 0;
        order.paidAt = null;
        this.handleReorgPause(orderId);
      }
      this.auditRecord("order_status_changed", orderId, {
        from: fromStatus,
        to: "review_required",
        reason,
        observedSats: observation.sats,
      });
      this.saveState();
      return this.view(order);
    }

    const txid = observation.txid.trim();
    const reusedTxid = [...this.orders.values()].some(
      (other) =>
        other.orderId !== order.orderId &&
        other.btcTxid !== null &&
        sharesTxid(other.btcTxid, txid) &&
        (other.status === "paid" || other.status === "paid_out"),
    );
    if (reusedTxid) {
      if (wasExpired) return this.view(order);
      order.status = "review_required";
      order.reorgHold = reorgCheck;
      if (reorgCheck) {
        order.confirmations = 0;
        order.paidAt = null;
        this.handleReorgPause(orderId);
      }
      this.auditRecord("order_status_changed", orderId, {
        from: fromStatus,
        to: "review_required",
        reason: "duplicate_txid",
      });
      this.saveState();
      return this.view(order);
    }

    const confirmations = Number.isInteger(observation.confirmations)
      ? Math.max(0, observation.confirmations)
      : 0;
    order.btcTxid = txid;
    order.confirmations = confirmations;
    if (wasExpired) {
      // Late exact payment: keep it in manual review instead of auto-crediting.
      order.status = "review_required";
      order.reorgHold = false;
      this.auditRecord("order_status_changed", orderId, {
        from: "expired",
        to: "review_required",
        reason: "late_payment",
        confirmations,
      });
      this.saveState();
      return this.view(order);
    }
    if (confirmations >= order.requiredConfirmations) {
      if (!wasExpired && fromStatus !== "paid") order.paidAt = this.clock();
      else if (order.paidAt === null) order.paidAt = this.clock();
      order.status = "paid";
      order.reorgHold = false;
    } else if (reorgCheck) {
      order.status = "review_required";
      order.reorgHold = true;
      order.paidAt = null;
      this.handleReorgPause(orderId);
    } else if (confirmations > 0) {
      order.status = "confirming";
    } else {
      order.status = "awaiting_payment";
    }
    if (fromStatus !== order.status) {
      const reason = reorgCheck
        ? order.status === "paid"
          ? "reconfirmed"
          : "reorg_below_confirmations"
        : "payment_update";
      this.auditRecord("order_status_changed", orderId, {
        from: fromStatus,
        to: order.status,
        reason,
        confirmations,
      });
    }
    this.saveState();
    return this.view(order);
  }

  async payout(
    orderId: string,
    authorization: string,
    meta: OperatorAuthMeta = {},
  ): Promise<PayoutResult> {
    const order = this.requireOrder(orderId);
    this.authorizeOperator("payout", orderId, authorization, meta);
    if (order.status === "paid_out" && order.payoutTxid) {
      return {
        orderId,
        status: "paid_out",
        txid: order.payoutTxid,
        alreadyPaid: true,
      };
    }
    const pauseBefore = this.currentPayoutPause();
    if (pauseBefore !== null) {
      throw new ChainError(`payouts are paused: ${pauseBefore.reason}`, "payout_paused");
    }
    if (order.status === "paid" || order.reorgHold) {
      // Refresh before sending NIGHTOWL so a reorg after the last status check blocks payout.
      await this.checkPayment(orderId);
    }
    const current = this.requireOrder(orderId);
    if (current.status === "paid_out" && current.payoutTxid) {
      return {
        orderId,
        status: "paid_out",
        txid: current.payoutTxid,
        alreadyPaid: true,
      };
    }
    if (current.status !== "paid") {
      throw new ChainError(`order ${orderId} is not paid`, "order_not_paid");
    }
    const pauseAfter = this.currentPayoutPause();
    if (pauseAfter !== null) {
      throw new ChainError(`payouts are paused: ${pauseAfter.reason}`, "payout_paused");
    }
    if (this.payoutDelayMs > 0) {
      if (current.paidAt === null) current.paidAt = this.clock();
      const remaining = current.paidAt + this.payoutDelayMs - this.clock();
      if (remaining > 0) {
        throw new ChainError(
          `payout delay is active for order ${orderId}; wait ${remaining} ms`,
          "payout_delay_active",
        );
      }
    }

    const inFlight = this.inFlightPayouts.get(orderId);
    if (inFlight) {
      return inFlight.then((result) => ({ ...result, alreadyPaid: true }));
    }

    const run = (async () => {
      await this.reserveTreasury(current);
      try {
        return await this.performPayout(current);
      } finally {
        this.reservedUnits.delete(current.orderId);
      }
    })();
    this.inFlightPayouts.set(orderId, run);
    try {
      return await run;
    } finally {
      if (this.inFlightPayouts.get(orderId) === run) {
        this.inFlightPayouts.delete(orderId);
      }
    }
  }

  private async reserveTreasury(order: InternalOrder): Promise<void> {
    if (this.treasuryBalance === null) return;
    let balance: bigint;
    try {
      balance = await this.treasuryBalance();
    } catch (error) {
      this.auditRecord("treasury_check_failed", order.orderId, {
        error: error instanceof Error ? error.message : String(error),
      });
      throw new ChainError(
        `treasury balance check failed for order ${order.orderId}`,
        "treasury_balance_failed",
      );
    }
    let reserved = 0n;
    for (const units of this.reservedUnits.values()) reserved += units;
    const needed = reserved + order.nightowlUnits;
    if (balance < needed) {
      this.auditRecord("treasury_balance_low", order.orderId, {
        balance: balance.toString(),
        needed: needed.toString(),
      });
      throw new ChainError(
        `treasury has ${balance} NIGHTOWL base units; payout needs ${needed}`,
        "treasury_balance_low",
      );
    }
    this.reservedUnits.set(order.orderId, order.nightowlUnits);
  }

  private async performPayout(order: InternalOrder): Promise<PayoutResult> {
    const attempt: PayoutAttempt = {
      id: randomBytes(12).toString("hex"),
      startedAt: this.clock(),
      status: "pending",
      txid: null,
    };
    order.payoutAttempt = attempt;
    // Save the pending payout before sending NIGHTOWL. A crash leaves a hold.
    this.saveState();
    this.auditRecord("payout_started", order.orderId, { attemptId: attempt.id });

    let receipt: PayoutReceipt;
    try {
      receipt = await this.payoutNightowl(
        {
          orderId: order.orderId,
          to: order.nightowlAddress,
          units: order.nightowlUnits,
        },
        { attemptId: attempt.id },
      );
    } catch {
      attempt.status = "failed";
      attempt.txid = null;
      order.payoutAttempt = attempt;
      this.saveState();
      this.auditRecord("payout_failed", order.orderId, { attemptId: attempt.id });
      throw new ChainError(
        `NIGHTOWL payout failed for order ${order.orderId}`,
        "payout_failed",
      );
    }
    if (!receipt || typeof receipt.txid !== "string" || receipt.txid.trim() === "") {
      attempt.status = "failed";
      attempt.txid = null;
      order.payoutAttempt = attempt;
      this.saveState();
      this.auditRecord("payout_failed", order.orderId, {
        attemptId: attempt.id,
        reason: "bad_payout_receipt",
      });
      throw new ChainError(
        `NIGHTOWL payout for order ${order.orderId} returned no transaction id`,
        "bad_payout_receipt",
      );
    }
    const txid = receipt.txid.trim();

    const previous = { ...order };
    order.payoutTxid = txid;
    order.status = "paid_out";
    order.reorgHold = false;
    order.payoutAttempt = { ...attempt, status: "confirmed", txid };
    try {
      this.saveState();
    } catch (error) {
      // NIGHTOWL may have moved. Do not let a retry think this is paid_out.
      Object.assign(order, previous, {
        payoutTxid: null,
        status: "review_required",
        reorgHold: false,
        paidAt: null,
        payoutAttempt: { ...attempt, status: "pending", txid: null },
      });
      throw error;
    }
    this.auditRecord("payout_confirmed", order.orderId, {
      attemptId: attempt.id,
      txid,
    });
    return {
      orderId: order.orderId,
      status: "paid_out",
      txid,
      alreadyPaid: false,
    };
  }

  private loadState(): void {
    const statePath = this.statePath;
    if (!statePath || !existsSync(statePath)) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(statePath, "utf8"));
    } catch {
      throw corruptState(statePath);
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw corruptState(statePath);
    }
    const raw = parsed as Record<string, unknown>;
    if (raw.version !== STATE_VERSION || !Array.isArray(raw.orders)) {
      throw corruptState(statePath);
    }

    let payoutPaused: PayoutPause | null = null;
    if (raw.payoutPaused !== undefined && raw.payoutPaused !== null) {
      if (typeof raw.payoutPaused !== "object" || Array.isArray(raw.payoutPaused)) {
        throw corruptState(statePath);
      }
      const paused = raw.payoutPaused as Record<string, unknown>;
      if (
        typeof paused.reason !== "string" ||
        paused.reason.trim() === "" ||
        !Number.isSafeInteger(paused.at) ||
        (paused.at as number) < 0
      ) {
        throw corruptState(statePath);
      }
      payoutPaused = { reason: paused.reason, at: paused.at as number };
    }

    const loaded = new Map<string, InternalOrder>();
    const recoveredHolds: string[] = [];
    for (const entry of raw.orders) {
      const order = parseStoredOrder(entry, statePath);
      if (loaded.has(order.orderId)) throw corruptState(statePath);
      if (order.status === "paid" && order.payoutAttempt?.status === "pending") {
        // A pending attempt on a paid order means the process stopped mid-payout.
        order.status = "review_required";
        order.reorgHold = false;
        order.paidAt = null;
        recoveredHolds.push(order.orderId);
      }
      loaded.set(order.orderId, order);
    }
    this.payoutPaused = payoutPaused;
    this.orders.clear();
    for (const [orderId, order] of loaded) this.orders.set(orderId, order);
    for (const orderId of recoveredHolds) {
      this.auditRecord("payout_hold_recovered", orderId, { reason: "pending_payout_attempt" });
    }
    if (recoveredHolds.length > 0) this.saveState();
  }

  /** Write only public order fields. Never write the operator secret or signatures. */
  private saveState(): void {
    const statePath = this.statePath;
    if (!statePath) return;
    const payload = {
      version: STATE_VERSION,
      ...(this.payoutPaused === null ? {} : { payoutPaused: this.payoutPaused }),
      orders: [...this.orders.values()].map((order) => ({
        orderId: order.orderId,
        status: order.status,
        reorgHold: order.reorgHold,
        paidAt: order.paidAt,
        nightowlAddress: order.nightowlAddress,
        nightowlUnits: order.nightowlUnits.toString(),
        sats: order.sats,
        amountBtc: order.amountBtc,
        btcAddress: order.btcAddress,
        bip21: order.bip21,
        requiredConfirmations: order.requiredConfirmations,
        createdAt: order.createdAt,
        expiresAt: order.expiresAt,
        btcTxid: order.btcTxid,
        confirmations: order.confirmations,
        payoutTxid: order.payoutTxid,
        payoutAttempt: order.payoutAttempt,
        refundTxid: order.refundTxid,
        reviewResolution: order.reviewResolution,
        reviewReason: order.reviewReason,
        reviewResolvedAt: order.reviewResolvedAt,
      })),
    };
    writeJsonStateFile(statePath, payload, { backup: this.stateBackup });
  }

  private verifyOperatorAuthorization(
    action: OperatorAction,
    orderId: string,
    authorization: string,
    meta: OperatorAuthMeta,
  ): boolean {
    const input: OperatorAuthInput = {
      signature: authorization,
      ...(typeof meta?.timestamp === "string" ? { timestamp: meta.timestamp } : {}),
      ...(typeof meta?.nonce === "string" ? { nonce: meta.nonce } : {}),
    };
    return this.operatorAuth.verify(action, orderId, input);
  }

  private async observeOrder(order: InternalOrder): Promise<BtcPaymentObservation | null> {
    if (typeof this.watcher.observeAll === "function") {
      const observations = await this.watcher.observeAll(order.btcAddress);
      if (!Array.isArray(observations) || observations.length === 0) return null;
      if (observations.length === 1) return observations[0]!;
      const matching = observations.filter(
        (observation) =>
          observation !== null &&
          typeof observation === "object" &&
          observation.address === order.btcAddress,
      );
      if (matching.length !== observations.length) return observations[0] ?? null;
      const invalid = matching.find(
        (observation) =>
          !Number.isSafeInteger(observation.sats) ||
          observation.sats <= 0 ||
          typeof observation.txid !== "string" ||
          observation.txid.trim() === "",
      );
      if (invalid) return invalid;
      const txids = [...new Set(matching.map((observation) => observation.txid.trim()))].join(",");
      const sats = matching.reduce((sum, observation) => sum + observation.sats, 0);
      const confirmations = Math.min(
        ...matching.map((observation) =>
          Number.isInteger(observation.confirmations)
            ? Math.max(0, observation.confirmations)
            : 0,
        ),
      );
      return {
        txid: txids,
        address: order.btcAddress,
        sats,
        confirmations,
      };
    }
    return this.watcher.observe(order.btcAddress, order.sats);
  }

  private currentPayoutPause(): PayoutPause | null {
    return this.payoutPaused;
  }

  private handleReorgPause(orderId: string): void {
    if (!this.pauseOnReorg || this.currentPayoutPause() !== null) return;
    this.payoutPaused = {
      reason: `reorg hold on order ${orderId}`,
      at: this.clock(),
    };
    this.auditRecord("payouts_paused", orderId, {
      reason: this.payoutPaused.reason,
      automatic: true,
    });
  }

  private auditRecord(type: string, orderId: string | null, details?: Record<string, unknown>): void {
    try {
      this.audit.record(type, orderId, details);
    } catch {
      // Audit failures must not break order handling.
    }
  }

  private requireOrder(orderId: string): InternalOrder {
    const order = this.orders.get(orderId);
    if (!order) {
      throw new ChainError(`order ${JSON.stringify(orderId)} not found`, "order_not_found");
    }
    return order;
  }

  private view(order: InternalOrder): DeskOrderView {
    return {
      orderId: order.orderId,
      status: order.status,
      nightowlAddress: order.nightowlAddress,
      nightowlUnits: order.nightowlUnits.toString(),
      sats: order.sats,
      amountBtc: order.amountBtc,
      btcAddress: order.btcAddress,
      bip21: order.bip21,
      requiredConfirmations: order.requiredConfirmations,
      createdAt: order.createdAt,
      expiresAt: order.expiresAt,
      btcTxid: order.btcTxid,
      confirmations: order.confirmations,
      payoutTxid: order.payoutTxid,
      reorgHold: order.reorgHold,
      paidAt: order.paidAt,
      payoutAttemptId: order.payoutAttempt?.id ?? null,
      payoutAttemptStatus: order.payoutAttempt?.status ?? null,
      payoutAttemptStartedAt: order.payoutAttempt?.startedAt ?? null,
      refundTxid: order.refundTxid,
      reviewResolution: order.reviewResolution,
    };
  }
}

function txidSet(value: string): string[] {
  return value
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part !== "");
}

function sharesTxid(left: string, right: string): boolean {
  const leftSet = new Set(txidSet(left));
  return txidSet(right).some((txid) => leftSet.has(txid));
}
