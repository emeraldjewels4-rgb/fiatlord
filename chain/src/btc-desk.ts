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
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { isValidAddress } from "./crypto.ts";
import {
  normalizeMainnetBitcoinAddress,
  sameBitcoinAddress,
} from "./bitcoin-address.ts";
import { BtcDeskAuditLog, buildReconciliationExport, buildReconciliationReport } from "./btc-desk-audit.ts";
import type {
  AuditVerifyResult,
  BtcDeskEvent,
  ReconciliationExport,
  ReconciliationInputOrder,
  ReconciliationOptions,
  ReconciliationReport,
} from "./btc-desk-audit.ts";
import type { PayoutBroadcastLookup, PayoutBroadcastScanResult } from "./btc-desk-broadcast.ts";
import { payoutAttemptMemo } from "./btc-desk-payout-memo.ts";
import {
  isValidTransactionId,
  matchPayoutTransaction,
  matchRefundTransaction,
} from "./btc-desk-tx-verify.ts";
import type {
  PayoutTransactionLookup,
  PayoutTxFacts,
  RefundTransactionLookup,
  RefundTxFacts,
} from "./btc-desk-tx-verify.ts";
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
const DEFAULT_PAYOUT_WINDOW_MS = 24 * 60 * 60 * 1000;
const DEFAULT_LATE_PAYMENT_GRACE_MS = 2 * 60 * 1000;
const DEFAULT_MAX_REFUND_FEE_SATS = 10_000;
const SAT_PER_BTC = 100_000_000;
const HEX64_PATTERN = /^[0-9a-f]{64}$/i;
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
  approvalSignature?: string;
  approvalTimestamp?: string;
  approvalNonce?: string;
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
  /** Rolling window for the payout cap. Defaults to 24 hours. */
  payoutWindowMs?: number;
  /** Injectable state writer for tests; defaults to writeJsonStateFile. */
  stateWriter?: (statePath: string, payload: unknown, options?: { backup?: boolean }) => void;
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
  /** How long a payment first seen before expiry may still confirm. */
  latePaymentGraceMs?: number;
  /** Initial price timestamp. Defaults to the desk clock. */
  priceUpdatedAt?: number;
  /** Pause new quotes when the price is older than this. Null disables the check. */
  priceMaxAgeMs?: number | null;
  /** Global cap on non-closed orders. */
  maxOpenOrders?: number | null;
  /** Global cap on sats locked in non-closed orders. */
  maxOpenOrderSats?: number | null;
  /** Cap on non-closed orders for one client key. */
  maxOpenOrdersPerClient?: number | null;
  /** JSON lines file for archived closed orders. Defaults to <statePath>.archive.jsonl. */
  archivePath?: string;
  /** Optional read-only role key. */
  readOnlySecret?: string;
  /** Optional payout role key. */
  payoutSecret?: string;
  /** Optional second-person approval key. */
  approverSecret?: string;
  /** Orders at or above this NIGHTOWL unit size need a second approval. */
  dualApprovalNightowlUnits?: bigint | null;
  /** Refunds at or above this BTC sat size need a second approval. */
  dualApprovalRefundSats?: number | null;
  /** Require a buyer BTC refund address on new orders and verified refunds. */
  requireBuyerBtcRefundAddress?: boolean;
  /** Maximum fee allowed in a buyer refund. Defaults to 10,000 sats. */
  maxRefundFeeSats?: number;
}

export interface DeskOrderView {
  orderId: string;
  status: DeskOrderStatus;
  nightowlAddress: string;
  nightowlUnits: string;
  sats: number;
  amountBtc: string;
  btcAddress: string;
  buyerBtcRefundAddress: string | null;
  bip21: string;
  requiredConfirmations: number;
  createdAt: number;
  expiresAt: number;
  btcTxid: string | null;
  observedBtcTxid: string | null;
  observedSats: number | null;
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

export interface PriceView {
  satsPerNightowl: string;
  updatedAt: number;
  maxAgeMs: number | null;
  stale: boolean;
}

export interface DeskHealthView {
  status: "ok" | "degraded";
  auditWriteFailed: boolean;
  reconciliationHold: string | null;
  priceStale: boolean;
  paused: boolean;
  pausedReason: string | null;
}

export interface ReconciliationRunResult {
  ok: boolean;
  mismatches: string[];
  checkedOrders: number;
  btcExpectedSats: number | null;
  btcObservedSats: number | null;
  treasuryUnits: string | null;
  treasuryNeededUnits: string | null;
  payoutReorgs: Array<{ orderId: string; txid: string }>;
  hold: string | null;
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
  startHeight: number | null;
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
  buyerBtcRefundAddress: string | null;
  bip21: string;
  requiredConfirmations: number;
  createdAt: number;
  expiresAt: number;
  btcTxid: string | null;
  observedBtcTxid: string | null;
  observedSats: number | null;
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
  paymentFirstSeenAt: number | null;
  idempotencyKey: string | null;
  clientKey: string | null;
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
  const buyerBtcRefundAddressRaw = raw.buyerBtcRefundAddress;
  const bip21 = raw.bip21;
  const requiredConfirmations = raw.requiredConfirmations;
  const createdAt = raw.createdAt;
  const expiresAt = raw.expiresAt;
  const btcTxid = raw.btcTxid;
  const observedBtcTxidRaw = raw.observedBtcTxid;
  const observedSatsRaw = raw.observedSats;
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
  let buyerBtcRefundAddress: string | null = null;
  if (buyerBtcRefundAddressRaw !== undefined && buyerBtcRefundAddressRaw !== null) {
    if (
      typeof buyerBtcRefundAddressRaw !== "string" ||
      buyerBtcRefundAddressRaw.trim() === ""
    ) {
      throw corruptState(statePath);
    }
    try {
      buyerBtcRefundAddress = normalizeMainnetBitcoinAddress(buyerBtcRefundAddressRaw);
    } catch {
      throw corruptState(statePath);
    }
  }
  if (
    buyerBtcRefundAddress !== null &&
    sameBitcoinAddress(btcAddress, buyerBtcRefundAddress)
  ) {
    throw corruptState(statePath);
  }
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
  let observedBtcTxid: string | null = null;
  if (observedBtcTxidRaw !== undefined && observedBtcTxidRaw !== null) {
    if (typeof observedBtcTxidRaw !== "string" || observedBtcTxidRaw.trim() === "") {
      throw corruptState(statePath);
    }
    observedBtcTxid = observedBtcTxidRaw;
  }
  let observedSats: number | null = null;
  if (observedSatsRaw !== undefined && observedSatsRaw !== null) {
    if (!Number.isSafeInteger(observedSatsRaw) || (observedSatsRaw as number) <= 0) {
      throw corruptState(statePath);
    }
    observedSats = observedSatsRaw as number;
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
    const attemptStartHeight = attempt.startHeight;
    if (
      typeof attempt.id !== "string" ||
      attempt.id.trim() === "" ||
      !Number.isSafeInteger(attempt.startedAt) ||
      (attempt.startedAt as number) < 0 ||
      (attempt.status !== "pending" &&
        attempt.status !== "failed" &&
        attempt.status !== "confirmed") ||
      (attemptTxid !== null && (typeof attemptTxid !== "string" || attemptTxid.trim() === "")) ||
      (attemptStartHeight !== undefined &&
        attemptStartHeight !== null &&
        (!Number.isSafeInteger(attemptStartHeight) || (attemptStartHeight as number) < 0))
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
      startHeight:
        attemptStartHeight === undefined || attemptStartHeight === null
          ? null
          : (attemptStartHeight as number),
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
  let paymentFirstSeenAt: number | null = null;
  const paymentFirstSeenAtRaw = raw.paymentFirstSeenAt;
  if (paymentFirstSeenAtRaw !== undefined && paymentFirstSeenAtRaw !== null) {
    if (!Number.isSafeInteger(paymentFirstSeenAtRaw) || (paymentFirstSeenAtRaw as number) < 0) {
      throw corruptState(statePath);
    }
    paymentFirstSeenAt = paymentFirstSeenAtRaw as number;
  }
  let idempotencyKey: string | null = null;
  const idempotencyKeyRaw = raw.idempotencyKey;
  if (idempotencyKeyRaw !== undefined && idempotencyKeyRaw !== null) {
    if (
      typeof idempotencyKeyRaw !== "string" ||
      idempotencyKeyRaw.trim() === "" ||
      idempotencyKeyRaw.length > 200
    ) {
      throw corruptState(statePath);
    }
    idempotencyKey = idempotencyKeyRaw;
  }
  let clientKey: string | null = null;
  const clientKeyRaw = raw.clientKey;
  if (clientKeyRaw !== undefined && clientKeyRaw !== null) {
    if (
      typeof clientKeyRaw !== "string" ||
      clientKeyRaw.trim() === "" ||
      clientKeyRaw.length > 200 ||
      /\s/.test(clientKeyRaw)
    ) {
      throw corruptState(statePath);
    }
    clientKey = clientKeyRaw;
  }

  return {
    orderId,
    status,
    nightowlAddress,
    nightowlUnits,
    sats: sats as number,
    amountBtc,
    btcAddress,
    buyerBtcRefundAddress,
    bip21,
    requiredConfirmations: requiredConfirmations as number,
    createdAt: createdAt as number,
    expiresAt: expiresAt as number,
    btcTxid: btcTxid as string | null,
    observedBtcTxid,
    observedSats,
    confirmations: confirmations as number,
    payoutTxid: payoutTxid as string | null,
    reorgHold,
    paidAt,
    payoutAttempt,
    refundTxid,
    reviewResolution,
    reviewReason,
    reviewResolvedAt,
    paymentFirstSeenAt,
    idempotencyKey,
    clientKey,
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
  private priceSatsPerNightowl: bigint;
  private priceUpdatedAt: number;
  private readonly priceMaxAgeMs: number | null;
  private priceOverridden = false;
  private readonly maxSatsPerOrder: number;
  private readonly maxOpenOrders: number | null;
  private readonly maxOpenOrderSats: number | null;
  private readonly maxOpenOrdersPerClient: number | null;
  private readonly archivePath: string | null;
  private readonly dualApprovalNightowlUnits: bigint | null;
  private readonly dualApprovalRefundSats: number | null;
  private readonly requireBuyerBtcRefundAddress: boolean;
  private readonly maxRefundFeeSats: number;
  private readonly latePaymentGraceMs: number;
  private readonly hasApproverSecret: boolean;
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
  private treasuryCache: { units: bigint; at: number } | null = null;
  private readonly latePaymentReview: boolean;
  private readonly payoutBroadcastLookup: PayoutBroadcastLookup | null;
  private readonly payoutTransactionLookup: PayoutTransactionLookup | null;
  private readonly refundTransactionLookup: RefundTransactionLookup | null;
  private readonly allowedNightowlAddresses: ReadonlySet<string> | null;
  private readonly maxPayoutUnitsPerWindow: bigint | null;
  private readonly payoutWindowMs: number;
  private readonly stateWriter: (
    statePath: string,
    payload: unknown,
    options?: { backup?: boolean },
  ) => void;
  private readonly orders = new Map<string, InternalOrder>();
  private readonly inFlightPayouts = new Map<string, Promise<PayoutResult>>();
  private readonly inFlightUnits = new Map<string, bigint>();
  private readonly reservedUnits = new Map<string, bigint>();
  private payoutPaused: PayoutPause | null = null;
  private reconciliationHold: PayoutPause | null = null;
  private auditWriteFailed = false;
  private startupReconciled = false;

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

    if (typeof options.priceSatsPerNightowl !== "bigint" || options.priceSatsPerNightowl <= 0n) {
      throw new ChainError("priceSatsPerNightowl must be a positive whole number of sats", "bad_config");
    }
    this.priceSatsPerNightowl = options.priceSatsPerNightowl;
    const priceUpdatedAt = options.priceUpdatedAt ?? this.clock();
    if (!Number.isSafeInteger(priceUpdatedAt) || priceUpdatedAt < 0) {
      throw new ChainError("priceUpdatedAt must be a non-negative whole number", "bad_config");
    }
    this.priceUpdatedAt = priceUpdatedAt;
    if (options.priceMaxAgeMs !== undefined && options.priceMaxAgeMs !== null) {
      if (!Number.isSafeInteger(options.priceMaxAgeMs) || options.priceMaxAgeMs <= 0) {
        throw new ChainError("priceMaxAgeMs must be a positive whole number", "bad_config");
      }
      this.priceMaxAgeMs = options.priceMaxAgeMs;
    } else {
      this.priceMaxAgeMs = null;
    }

    if (!Number.isSafeInteger(options.maxSatsPerOrder) || options.maxSatsPerOrder < DUST_FLOOR_SAT) {
      throw new ChainError(
        `maxSatsPerOrder must be a whole number of at least ${DUST_FLOOR_SAT} sats`,
        "bad_config",
      );
    }
    this.maxSatsPerOrder = options.maxSatsPerOrder;

    if (options.maxOpenOrders !== undefined && options.maxOpenOrders !== null) {
      if (!Number.isSafeInteger(options.maxOpenOrders) || options.maxOpenOrders <= 0) {
        throw new ChainError("maxOpenOrders must be a positive whole number", "bad_config");
      }
      this.maxOpenOrders = options.maxOpenOrders;
    } else {
      this.maxOpenOrders = null;
    }
    if (options.maxOpenOrderSats !== undefined && options.maxOpenOrderSats !== null) {
      if (!Number.isSafeInteger(options.maxOpenOrderSats) || options.maxOpenOrderSats <= 0) {
        throw new ChainError("maxOpenOrderSats must be a positive whole number", "bad_config");
      }
      this.maxOpenOrderSats = options.maxOpenOrderSats;
    } else {
      this.maxOpenOrderSats = null;
    }
    if (options.maxOpenOrdersPerClient !== undefined && options.maxOpenOrdersPerClient !== null) {
      if (
        !Number.isSafeInteger(options.maxOpenOrdersPerClient) ||
        options.maxOpenOrdersPerClient <= 0
      ) {
        throw new ChainError("maxOpenOrdersPerClient must be a positive whole number", "bad_config");
      }
      this.maxOpenOrdersPerClient = options.maxOpenOrdersPerClient;
    } else {
      this.maxOpenOrdersPerClient = null;
    }
    if (options.archivePath !== undefined) {
      if (typeof options.archivePath !== "string" || options.archivePath.trim() === "") {
        throw new ChainError("archivePath must not be empty", "bad_config");
      }
      this.archivePath = options.archivePath.trim();
    } else {
      this.archivePath = null;
    }
    if (options.dualApprovalNightowlUnits !== undefined && options.dualApprovalNightowlUnits !== null) {
      if (
        typeof options.dualApprovalNightowlUnits !== "bigint" ||
        options.dualApprovalNightowlUnits <= 0n
      ) {
        throw new ChainError(
          "dualApprovalNightowlUnits must be a positive whole number of base units",
          "bad_config",
        );
      }
      this.dualApprovalNightowlUnits = options.dualApprovalNightowlUnits;
    } else {
      this.dualApprovalNightowlUnits = null;
    }
    if (options.dualApprovalRefundSats !== undefined && options.dualApprovalRefundSats !== null) {
      if (!Number.isSafeInteger(options.dualApprovalRefundSats) || options.dualApprovalRefundSats <= 0) {
        throw new ChainError("dualApprovalRefundSats must be a positive whole number", "bad_config");
      }
      this.dualApprovalRefundSats = options.dualApprovalRefundSats;
    } else {
      this.dualApprovalRefundSats = null;
    }
    if (
      options.requireBuyerBtcRefundAddress !== undefined &&
      typeof options.requireBuyerBtcRefundAddress !== "boolean"
    ) {
      throw new ChainError("requireBuyerBtcRefundAddress must be a boolean", "bad_config");
    }
    this.requireBuyerBtcRefundAddress = options.requireBuyerBtcRefundAddress === true;
    const maxRefundFeeSats = options.maxRefundFeeSats ?? DEFAULT_MAX_REFUND_FEE_SATS;
    if (!Number.isSafeInteger(maxRefundFeeSats) || maxRefundFeeSats <= 0) {
      throw new ChainError("maxRefundFeeSats must be a positive whole number", "bad_config");
    }
    this.maxRefundFeeSats = maxRefundFeeSats;
    const latePaymentGraceMs = options.latePaymentGraceMs ?? DEFAULT_LATE_PAYMENT_GRACE_MS;
    if (!Number.isSafeInteger(latePaymentGraceMs) || latePaymentGraceMs < 0) {
      throw new ChainError("latePaymentGraceMs must be a non-negative whole number", "bad_config");
    }
    this.latePaymentGraceMs = latePaymentGraceMs;
    if (options.approverSecret !== undefined) {
      if (typeof options.approverSecret !== "string" || options.approverSecret.trim() === "") {
        throw new ChainError("approverSecret must not be empty", "bad_config");
      }
      this.hasApproverSecret = true;
    } else {
      this.hasApproverSecret = false;
    }
    if (
      (this.dualApprovalNightowlUnits !== null || this.dualApprovalRefundSats !== null) &&
      !this.hasApproverSecret
    ) {
      throw new ChainError(
        "dual approval is configured but no second approver secret is set",
        "bad_config",
      );
    }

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

    if (
      options.payoutBroadcastLookup !== undefined &&
      (options.payoutBroadcastLookup === null ||
        typeof options.payoutBroadcastLookup.headHeight !== "function" ||
        typeof options.payoutBroadcastLookup.scan !== "function")
    ) {
      throw new ChainError(
        "payoutBroadcastLookup must provide headHeight and scan",
        "bad_config",
      );
    }
    this.payoutBroadcastLookup = options.payoutBroadcastLookup ?? null;

    if (
      options.payoutTransactionLookup !== undefined &&
      (options.payoutTransactionLookup === null ||
        typeof options.payoutTransactionLookup.getTransaction !== "function")
    ) {
      throw new ChainError(
        "payoutTransactionLookup must provide getTransaction",
        "bad_config",
      );
    }
    this.payoutTransactionLookup = options.payoutTransactionLookup ?? null;

    if (
      options.refundTransactionLookup !== undefined &&
      (options.refundTransactionLookup === null ||
        typeof options.refundTransactionLookup.getTransaction !== "function")
    ) {
      throw new ChainError(
        "refundTransactionLookup must provide getTransaction",
        "bad_config",
      );
    }
    this.refundTransactionLookup = options.refundTransactionLookup ?? null;

    this.allowedNightowlAddresses = null;
    if (options.allowedNightowlAddresses !== undefined) {
      if (
        !Array.isArray(options.allowedNightowlAddresses) ||
        options.allowedNightowlAddresses.length === 0
      ) {
        throw new ChainError(
          "allowedNightowlAddresses must be a non-empty array",
          "bad_config",
        );
      }
      const allowed = new Set<string>();
      for (const address of options.allowedNightowlAddresses) {
        if (typeof address !== "string" || !isValidAddress(address)) {
          throw new ChainError(
            "allowedNightowlAddresses contains an invalid NIGHTOWL address",
            "bad_config",
          );
        }
        allowed.add(address);
      }
      this.allowedNightowlAddresses = allowed;
    }

    const payoutWindowMs = options.payoutWindowMs ?? DEFAULT_PAYOUT_WINDOW_MS;
    if (!Number.isSafeInteger(payoutWindowMs) || payoutWindowMs <= 0) {
      throw new ChainError("payoutWindowMs must be a positive whole number", "bad_config");
    }
    this.payoutWindowMs = payoutWindowMs;
    if (options.maxPayoutUnitsPerWindow !== undefined) {
      if (
        typeof options.maxPayoutUnitsPerWindow !== "bigint" ||
        options.maxPayoutUnitsPerWindow <= 0n
      ) {
        throw new ChainError(
          "maxPayoutUnitsPerWindow must be a positive whole number of base units",
          "bad_config",
        );
      }
      this.maxPayoutUnitsPerWindow = options.maxPayoutUnitsPerWindow;
    } else {
      this.maxPayoutUnitsPerWindow = null;
    }

    if (options.stateWriter !== undefined && typeof options.stateWriter !== "function") {
      throw new ChainError("stateWriter must be a function", "bad_config");
    }
    this.stateWriter = options.stateWriter ?? writeJsonStateFile;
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
      this.operatorAuth = new OperatorAuth({
        secret: this.operatorSecret,
        previousSecrets: previousOperatorSecrets,
        ...(options.readOnlySecret === undefined ? {} : { readOnlySecret: options.readOnlySecret }),
        ...(options.payoutSecret === undefined ? {} : { payoutSecret: options.payoutSecret }),
        ...(options.approverSecret === undefined ? {} : { approverSecret: options.approverSecret }),
        now: this.clock,
        allowLegacyAuthForTests: options.allowLegacyAuthForTests === true,
        nonceStatePath: options.nonceStatePath,
      });
    } catch (error) {
      this.stateLockHandle?.release();
      this.stateLockHandle = null;
      throw error;
    }
  }

  /** Release the state lock and stop any resources owned by this desk. */
  close(): void {
    this.operatorAuth.close();
    this.stateLockHandle?.release();
    this.stateLockHandle = null;
  }

  createOrder(input: {
    nightowlAddress: string;
    nightowlUnits: bigint | string;
    buyerBtcRefundAddress?: string | null;
    idempotencyKey?: string | null;
    clientKey?: string | null;
  }): DeskOrderView {
    if (!isValidAddress(input.nightowlAddress)) {
      throw new ChainError("invalid NIGHTOWL address", "bad_address");
    }
    if (
      this.allowedNightowlAddresses !== null &&
      !this.allowedNightowlAddresses.has(input.nightowlAddress)
    ) {
      throw new ChainError(
        "NIGHTOWL address is not on the desk allowlist",
        "address_not_allowed",
      );
    }
    let buyerBtcRefundAddress: string | null = null;
    if (input.buyerBtcRefundAddress !== undefined && input.buyerBtcRefundAddress !== null) {
      if (typeof input.buyerBtcRefundAddress !== "string") {
        throw new ChainError("invalid buyer BTC refund address", "bad_address");
      }
      try {
        buyerBtcRefundAddress = normalizeMainnetBitcoinAddress(input.buyerBtcRefundAddress);
      } catch {
        throw new ChainError("invalid buyer BTC refund address", "bad_address");
      }
    }
    let idempotencyKey: string | null = null;
    if (input.idempotencyKey !== undefined && input.idempotencyKey !== null) {
      if (
        typeof input.idempotencyKey !== "string" ||
        input.idempotencyKey.trim() === "" ||
        input.idempotencyKey.trim().length > 200 ||
        /\s/.test(input.idempotencyKey.trim())
      ) {
        throw new ChainError("idempotencyKey must be 1-200 characters without spaces", "bad_request");
      }
      idempotencyKey = input.idempotencyKey.trim();
    }
    let clientKey: string | null = null;
    if (input.clientKey !== undefined && input.clientKey !== null) {
      if (
        typeof input.clientKey !== "string" ||
        input.clientKey.trim() === "" ||
        input.clientKey.trim().length > 200 ||
        /\s/.test(input.clientKey.trim())
      ) {
        throw new ChainError("clientKey must be 1-200 characters without spaces", "bad_request");
      }
      clientKey = input.clientKey.trim();
    }
    const nightowlUnits = parseNightowlUnits(input.nightowlUnits);
    if (idempotencyKey !== null) {
      const existing = [...this.orders.values()].find(
        (order) => order.idempotencyKey === idempotencyKey,
      );
      if (existing) {
        if (
          existing.nightowlAddress !== input.nightowlAddress ||
          existing.nightowlUnits !== nightowlUnits ||
          existing.buyerBtcRefundAddress !== buyerBtcRefundAddress ||
          existing.clientKey !== clientKey
        ) {
          throw new ChainError(
            "idempotencyKey was already used with different order details",
            "idempotency_conflict",
          );
        }
        return this.view(existing);
      }
    }
    this.assertAuditWritable();
    this.assertNoReconciliationHold();
    this.assertPriceFresh();
    if (this.requireBuyerBtcRefundAddress && buyerBtcRefundAddress === null) {
      throw new ChainError(
        "a buyer BTC refund address is required for this desk",
        "refund_address_required",
      );
    }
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
    const openOrders = [...this.orders.values()].filter(
      (order) => order.status !== "expired" && order.status !== "paid_out",
    );
    if (this.maxOpenOrders !== null && openOrders.length >= this.maxOpenOrders) {
      throw new ChainError(
        `desk already has ${openOrders.length} open orders (limit ${this.maxOpenOrders})`,
        "order_limit_exceeded",
      );
    }
    if (this.maxOpenOrderSats !== null) {
      const openSats = openOrders.reduce((sum, order) => sum + order.sats, 0);
      if (openSats + sats > this.maxOpenOrderSats) {
        throw new ChainError(
          `open orders would lock ${openSats + sats} sats (limit ${this.maxOpenOrderSats})`,
          "order_limit_exceeded",
        );
      }
    }
    if (this.maxOpenOrdersPerClient !== null && clientKey !== null) {
      const clientOpenOrders = openOrders.filter((order) => order.clientKey === clientKey).length;
      if (clientOpenOrders >= this.maxOpenOrdersPerClient) {
        throw new ChainError(
          `client already has ${clientOpenOrders} open orders (limit ${this.maxOpenOrdersPerClient})`,
          "order_limit_exceeded",
        );
      }
    }
    if (this.treasuryCache !== null) {
      let needed = nightowlUnits;
      for (const order of openOrders) needed += order.nightowlUnits;
      if (this.treasuryCache.units < needed) {
        this.auditRecord("treasury_balance_low", null, {
          balance: this.treasuryCache.units.toString(),
          needed: needed.toString(),
          source: "quote",
        });
        throw new ChainError(
          `treasury has ${this.treasuryCache.units} NIGHTOWL base units; open orders need ${needed}`,
          "treasury_balance_low",
        );
      }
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
    if (
      buyerBtcRefundAddress !== null &&
      sameBitcoinAddress(btcAddress, buyerBtcRefundAddress)
    ) {
      throw new ChainError(
        "buyer BTC refund address must differ from the order BTC address",
        "bad_address",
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
      buyerBtcRefundAddress,
      bip21: `bitcoin:${btcAddress}?amount=${amountBtc}`,
      requiredConfirmations: this.minConfirmations,
      createdAt,
      expiresAt: createdAt + this.quoteTtlMs,
      btcTxid: null,
      observedBtcTxid: null,
      observedSats: null,
      confirmations: 0,
      payoutTxid: null,
      reorgHold: false,
      paidAt: null,
      payoutAttempt: null,
      refundTxid: null,
      reviewResolution: null,
      reviewReason: null,
      reviewResolvedAt: null,
      paymentFirstSeenAt: null,
      idempotencyKey,
      clientKey,
    };
    this.orders.set(orderId, order);
    try {
      this.saveState();
    } catch (error) {
      this.orders.delete(orderId);
      throw error;
    }
    this.auditRecord("order_created", orderId, { sats, btcAddress });
    if (this.auditWriteFailed) {
      this.orders.delete(orderId);
      try {
        this.saveState();
      } catch {
        // Keep the desk blocked by the audit failure flag.
      }
      throw new ChainError(
        "audit log write failed; order was not created",
        "audit_failed",
      );
    }
    return this.view(order);
  }

  getOrder(orderId: string): DeskOrderView {
    return this.view(this.requireOrder(orderId));
  }

  findOrderIdByIdempotencyKey(idempotencyKey: string): string | null {
    if (typeof idempotencyKey !== "string" || idempotencyKey.trim() === "") return null;
    const key = idempotencyKey.trim();
    const order = [...this.orders.values()].find((entry) => entry.idempotencyKey === key);
    return order?.orderId ?? null;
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
          expectedPayoutMemo: attempt === null ? null : payoutAttemptMemo(attempt.id),
          reviewResolution: order.reviewResolution,
          reviewReason: order.reviewReason,
          suggestedActions,
        };
      });
  }

  getPayoutControl(): PayoutControlView {
    const pause = this.currentPayoutPause();
    return {
      paused: pause !== null,
      reason: pause?.reason ?? null,
      pausedAt: pause?.at ?? null,
    };
  }

  getPrice(): PriceView {
    return {
      satsPerNightowl: this.priceSatsPerNightowl.toString(),
      updatedAt: this.priceUpdatedAt,
      maxAgeMs: this.priceMaxAgeMs,
      stale: this.isPriceStale(),
    };
  }

  updatePrice(
    satsPerNightowl: bigint | string | number,
    authorization: string,
    meta: OperatorAuthMeta = {},
  ): PriceView {
    this.authorizeOperator("price", "price-control", authorization, meta);
    let next: bigint;
    if (typeof satsPerNightowl === "bigint") {
      next = satsPerNightowl;
    } else if (typeof satsPerNightowl === "number" && Number.isSafeInteger(satsPerNightowl)) {
      next = BigInt(satsPerNightowl);
    } else if (typeof satsPerNightowl === "string" && WHOLE_UNITS_PATTERN.test(satsPerNightowl.trim())) {
      next = BigInt(satsPerNightowl.trim());
    } else {
      throw new ChainError("satsPerNightowl must be a positive whole number of sats", "bad_amount");
    }
    if (next <= 0n) {
      throw new ChainError("satsPerNightowl must be a positive whole number of sats", "bad_amount");
    }
    const previousPrice = this.priceSatsPerNightowl;
    const previousUpdatedAt = this.priceUpdatedAt;
    const previousOverridden = this.priceOverridden;
    this.priceSatsPerNightowl = next;
    this.priceUpdatedAt = this.clock();
    this.priceOverridden = true;
    try {
      this.saveState();
    } catch (error) {
      this.priceSatsPerNightowl = previousPrice;
      this.priceUpdatedAt = previousUpdatedAt;
      this.priceOverridden = previousOverridden;
      throw error;
    }
    this.auditRecord("price_updated", null, { satsPerNightowl: next.toString() });
    return this.getPrice();
  }

  getHealth(): DeskHealthView {
    const pause = this.currentPayoutPause();
    const priceStale = this.isPriceStale();
    const degraded = this.auditWriteFailed || this.reconciliationHold !== null || priceStale;
    return {
      status: degraded ? "degraded" : "ok",
      auditWriteFailed: this.auditWriteFailed,
      reconciliationHold: this.reconciliationHold?.reason ?? null,
      priceStale,
      paused: pause !== null,
      pausedReason: pause?.reason ?? null,
    };
  }

  archiveClosedOrders(
    authorization: string,
    options: { before?: number } = {},
    meta: OperatorAuthMeta = {},
  ): { archived: number } {
    this.authorizeOperator("report", "order-archive", authorization, meta);
    const before = options.before ?? this.clock();
    if (!Number.isSafeInteger(before) || before < 0) {
      throw new ChainError("archive before time must be a non-negative whole number", "bad_request");
    }
    const archivePath = this.archivePath ?? (this.statePath === null ? null : `${this.statePath}.archive.jsonl`);
    if (archivePath === null) {
      throw new ChainError("order archive needs a statePath or archivePath", "bad_config");
    }
    const selected = [...this.orders.values()].filter((order) => {
      if (order.status === "expired") {
        const closedAt = order.reviewResolvedAt ?? order.expiresAt;
        return closedAt <= before;
      }
      if (order.status === "paid_out") {
        const closedAt = order.reviewResolvedAt ?? order.paidAt ?? order.createdAt;
        return closedAt <= before;
      }
      return false;
    });
    if (selected.length === 0) return { archived: 0 };
    try {
      mkdirSync(dirname(archivePath), { recursive: true });
      const lines = selected
        .map((order) =>
          JSON.stringify({
            archivedAt: this.clock(),
            order: {
              ...order,
              nightowlUnits: order.nightowlUnits.toString(),
            },
          }),
        )
        .join("\n");
      appendFileSync(archivePath, `${lines}\n`, "utf8");
    } catch {
      throw new ChainError("cannot write BTC desk order archive", "state_write_failed");
    }
    const snapshots = selected.map((order) => cloneOrder(order));
    for (const order of selected) this.orders.delete(order.orderId);
    try {
      this.saveState();
    } catch (error) {
      for (const order of snapshots) this.orders.set(order.orderId, order);
      throw error;
    }
    this.auditRecord("orders_archived", null, { count: selected.length, before });
    return { archived: selected.length };
  }

  async runReconciliation(): Promise<ReconciliationRunResult> {
    const mismatches: string[] = [];
    const payoutReorgs: Array<{ orderId: string; txid: string }> = [];
    let btcExpectedSats: number | null = null;
    let btcObservedSats: number | null = null;
    let treasuryUnits: string | null = null;
    let treasuryNeededUnits: string | null = null;
    const checkedOrders = this.orders.size;
    const tracked = [...this.orders.values()].filter(
      (order) => order.status === "paid" || order.status === "paid_out",
    );
    if (typeof this.watcher.observeAll === "function" && tracked.length > 0) {
      btcExpectedSats = 0;
      btcObservedSats = 0;
      for (const order of tracked) {
        const expectedSats = order.observedSats ?? order.sats;
        btcExpectedSats += expectedSats;
        let observations: BtcPaymentObservation[];
        try {
          observations = await this.watcher.observeAll(order.btcAddress);
        } catch (error) {
          mismatches.push(
            `BTC watcher failed for order ${order.orderId}: ${error instanceof Error ? error.message : String(error)}`,
          );
          continue;
        }
        const observedSats = (Array.isArray(observations) ? observations : [])
          .filter(
            (observation) =>
              observation !== null &&
              typeof observation === "object" &&
              observation.address === order.btcAddress &&
              Number.isSafeInteger(observation.sats) &&
              observation.sats > 0,
          )
          .reduce((sum, observation) => sum + observation.sats, 0);
        btcObservedSats += observedSats;
        if (observedSats !== expectedSats) {
          mismatches.push(
            `order ${order.orderId} BTC expected ${expectedSats} sats, observed ${observedSats} sats`,
          );
        }
      }
    }
    if (this.payoutTransactionLookup !== null) {
      for (const order of this.orders.values()) {
        if (order.status !== "paid_out" || order.payoutTxid === null) continue;
        const txid = order.payoutTxid;
        let facts: PayoutTxFacts | null;
        try {
          facts = await this.payoutTransactionLookup.getTransaction(txid);
        } catch (error) {
          mismatches.push(
            `payout lookup failed for order ${order.orderId}: ${error instanceof Error ? error.message : String(error)}`,
          );
          continue;
        }
        const confirmations = facts?.confirmations ?? 0;
        if (
          facts === null ||
          facts.inChain !== true ||
          !Number.isInteger(confirmations) ||
          confirmations < 1
        ) {
          payoutReorgs.push({ orderId: order.orderId, txid });
          mismatches.push(
            `payout ${txid} for order ${order.orderId} is not confirmed (confirmations ${confirmations})`,
          );
        }
      }
    }
    if (this.treasuryBalance !== null) {
      try {
        const balance = await this.treasuryBalance();
        this.treasuryCache = { units: balance, at: this.clock() };
        treasuryUnits = balance.toString();
      } catch (error) {
        mismatches.push(
          `treasury balance check failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (this.treasuryCache !== null) {
        let needed = 0n;
        for (const order of this.orders.values()) {
          const open =
            order.status !== "expired" && order.status !== "paid_out";
          const pending = order.payoutAttempt?.status === "pending";
          if (open || pending) needed += order.nightowlUnits;
        }
        treasuryNeededUnits = needed.toString();
        if (this.treasuryCache.units < needed) {
          mismatches.push(
            `treasury has ${this.treasuryCache.units} NIGHTOWL units; open orders and pending payouts need ${needed}`,
          );
        }
      }
    }
    const snapshots = new Map<string, InternalOrder>();
    for (const reorg of payoutReorgs) {
      const order = this.orders.get(reorg.orderId);
      if (!order || snapshots.has(order.orderId)) continue;
      snapshots.set(order.orderId, cloneOrder(order));
      this.auditRecord("payout_reorg_detected", order.orderId, { txid: reorg.txid });
      order.status = "review_required";
      order.payoutTxid = null;
      order.reorgHold = false;
      order.paidAt = null;
      order.reviewResolution = null;
      order.reviewReason = null;
      order.reviewResolvedAt = null;
      if (order.payoutAttempt !== null) {
        order.payoutAttempt = { ...order.payoutAttempt, status: "pending", txid: null };
      }
    }
    if (mismatches.length > 0) {
      const reason = mismatches.join("; ").slice(0, 500);
      const previousHold = this.reconciliationHold;
      this.reconciliationHold = { reason, at: this.clock() };
      try {
        this.saveState();
      } catch (error) {
        this.reconciliationHold = previousHold;
        for (const [orderId, snapshot] of snapshots) this.orders.set(orderId, snapshot);
        throw error;
      }
      this.auditRecord("reconciliation_failed", null, {
        reason,
        mismatchCount: mismatches.length,
      });
      this.auditRecord("payouts_paused", null, {
        reason: `reconciliation hold: ${reason}`,
        automatic: true,
      });
    } else if (snapshots.size > 0) {
      try {
        this.saveState();
      } catch (error) {
        for (const [orderId, snapshot] of snapshots) this.orders.set(orderId, snapshot);
        throw error;
      }
    }
    return {
      ok: mismatches.length === 0,
      mismatches,
      checkedOrders,
      btcExpectedSats,
      btcObservedSats,
      treasuryUnits,
      treasuryNeededUnits,
      payoutReorgs,
      hold: this.reconciliationHold?.reason ?? null,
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
    const previous = this.payoutPaused;
    this.payoutPaused = { reason: reason.trim(), at: this.clock() };
    try {
      this.saveState();
    } catch (error) {
      this.payoutPaused = previous;
      throw error;
    }
    this.auditRecord("payouts_paused", null, { reason: this.payoutPaused.reason });
    return this.getPayoutControl();
  }

  resumePayouts(authorization: string, meta: OperatorAuthMeta = {}): PayoutControlView {
    this.authorizeOperator("resume", "payout-control", authorization, meta);
    const previous = this.payoutPaused;
    const previousHold = this.reconciliationHold;
    this.payoutPaused = null;
    this.reconciliationHold = null;
    try {
      this.saveState();
    } catch (error) {
      this.payoutPaused = previous;
      this.reconciliationHold = previousHold;
      throw error;
    }
    this.auditRecord("payouts_resumed", null, {
      clearedReconciliationHold: previousHold !== null,
    });
    return this.getPayoutControl();
  }

  private failTransactionCheck(
    orderId: string,
    action: string,
    reason: string,
    txid: string | null,
    message: string,
    code: "transaction_lookup_failed" | "transaction_verification_failed",
  ): never {
    this.auditRecord("transaction_verification_failed", orderId, {
      action,
      reason,
      ...(txid === null ? {} : { txid }),
    });
    throw new ChainError(message, code);
  }

  private async verifyPayoutForReview(
    order: InternalOrder,
    action: string,
    txidRaw: string,
  ): Promise<{ txid: string; confirmations: number } | null> {
    const lookup = this.payoutTransactionLookup;
    if (lookup === null) return null;
    if (!isValidTransactionId(txidRaw)) {
      return this.failTransactionCheck(
        order.orderId,
        action,
        "invalid_txid",
        null,
        "NIGHTOWL payout transaction id must be 64 hex characters",
        "transaction_verification_failed",
      );
    }
    const txid = txidRaw.trim().toLowerCase();
    let facts: PayoutTxFacts | null;
    try {
      facts = await lookup.getTransaction(txid);
    } catch {
      return this.failTransactionCheck(
        order.orderId,
        action,
        "lookup_failed",
        txid,
        "NIGHTOWL payout transaction lookup failed",
        "transaction_lookup_failed",
      );
    }
    if (facts === null) {
      return this.failTransactionCheck(
        order.orderId,
        action,
        "not_found",
        txid,
        `NIGHTOWL payout transaction ${txid} was not found`,
        "transaction_verification_failed",
      );
    }
    const attempt = order.payoutAttempt;
    if (attempt === null) {
      throw new ChainError(
        `order ${order.orderId} has no pending payout to confirm`,
        "review_not_allowed",
      );
    }
    const result = matchPayoutTransaction(facts, {
      txid,
      to: order.nightowlAddress,
      units: order.nightowlUnits,
      memo: payoutAttemptMemo(attempt.id),
    });
    if (!result.ok) {
      return this.failTransactionCheck(
        order.orderId,
        action,
        result.reason,
        txid,
        result.message,
        "transaction_verification_failed",
      );
    }
    return { txid, confirmations: result.confirmations };
  }

  private async verifyRefundForReview(
    order: InternalOrder,
    action: string,
    txidRaw: string,
  ): Promise<{ txid: string; confirmations: number } | null> {
    const lookup = this.refundTransactionLookup;
    if (lookup === null) return null;
    if (!isValidTransactionId(txidRaw)) {
      return this.failTransactionCheck(
        order.orderId,
        action,
        "invalid_txid",
        null,
        "BTC refund transaction id must be 64 hex characters",
        "transaction_verification_failed",
      );
    }
    const txid = txidRaw.trim().toLowerCase();
    const paymentTxid = order.btcTxid ?? order.observedBtcTxid;
    if (paymentTxid === null || paymentTxid.trim() === "") {
      return this.failTransactionCheck(
        order.orderId,
        action,
        "no_recorded_payment",
        txid,
        "order has no recorded BTC payment to check for this refund",
        "transaction_verification_failed",
      );
    }
    const paymentSats = BigInt(order.observedSats ?? order.sats);
    let facts: RefundTxFacts | null;
    try {
      facts = await lookup.getTransaction(txid);
    } catch {
      return this.failTransactionCheck(
        order.orderId,
        action,
        "lookup_failed",
        txid,
        "BTC refund transaction lookup failed",
        "transaction_lookup_failed",
      );
    }
    if (facts === null) {
      return this.failTransactionCheck(
        order.orderId,
        action,
        "not_found",
        txid,
        `BTC refund transaction ${txid} was not found`,
        "transaction_verification_failed",
      );
    }
    const result = matchRefundTransaction(facts, {
      txid,
      paymentTxid,
      paymentAddress: order.btcAddress,
      paymentSats,
      orderBtcAddress: order.btcAddress,
      buyerRefundAddress: order.buyerBtcRefundAddress,
      maxRefundFeeSats: this.maxRefundFeeSats,
    });
    if (!result.ok) {
      return this.failTransactionCheck(
        order.orderId,
        action,
        result.reason,
        txid,
        result.message,
        "transaction_verification_failed",
      );
    }
    return { txid, confirmations: result.confirmations };
  }

  async resolveReview(
    orderId: string,
    authorization: string,
    input: ReviewInput,
    meta: OperatorAuthMeta = {},
  ): Promise<DeskOrderView> {
    this.authorizeOperator("review", orderId, authorization, meta);
    this.assertAuditWritable();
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
    if (input.action === "confirm_payout" || input.action === "retry_payout") {
      this.assertNoReconciliationHold();
    }
    if (
      input.action === "refund" &&
      this.dualApprovalRefundSats !== null &&
      (order.observedSats ?? order.sats) >= this.dualApprovalRefundSats
    ) {
      this.requireSecondApproval("refund", orderId, meta);
    }
    if (
      (input.action === "confirm_payout" || input.action === "retry_payout") &&
      this.dualApprovalNightowlUnits !== null &&
      order.nightowlUnits >= this.dualApprovalNightowlUnits
    ) {
      this.requireSecondApproval(input.action, orderId, meta);
    }
    const reason = input.reason.trim();
    const txidRaw = typeof input.txid === "string" ? input.txid.trim() : "";
    const now = this.clock();
    const snapshot = cloneOrder(order);
    const finish = (
      resolution: string,
      statusChange?: Record<string, unknown>,
      verification?: { kind: "payout" | "refund"; confirmations: number },
    ): DeskOrderView => {
      order.reviewResolution = resolution;
      order.reviewReason = reason;
      order.reviewResolvedAt = now;
      try {
        this.saveState();
      } catch (error) {
        Object.assign(order, snapshot);
        throw error;
      }
      if (statusChange !== undefined) {
        this.auditRecord("order_status_changed", orderId, statusChange);
      }
      this.auditRecord("review_resolved", orderId, {
        action: input.action,
        resolution,
        reason,
        ...(txidRaw === "" ? {} : { txid: txidRaw }),
        ...(verification === undefined ? {} : { verification }),
      });
      if (this.auditWriteFailed) {
        Object.assign(order, snapshot);
        try {
          this.saveState();
        } catch {
          // Keep the desk blocked by the audit failure flag.
        }
        throw new ChainError(
          "audit log write failed; review was not applied",
          "audit_failed",
        );
      }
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
        return finish("approved", {
          from: "review_required",
          to: "paid",
          resolution: "approved",
        });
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
        return finish("rejected", {
          from,
          to: "expired",
          resolution: "rejected",
        });
      }
      case "refund": {
        if (order.status !== "review_required" && order.status !== "expired" && order.status !== "paid") {
          throw new ChainError(`order ${orderId} cannot be refunded in status ${order.status}`, "review_not_allowed");
        }
        if (txidRaw === "") {
          throw new ChainError("a refund needs a BTC refund transaction id", "bad_request");
        }
        if (this.requireBuyerBtcRefundAddress && order.buyerBtcRefundAddress === null) {
          throw new ChainError(
            "order has no buyer BTC refund address; verified refunds are blocked",
            "refund_address_required",
          );
        }
        const verified = await this.verifyRefundForReview(order, input.action, txidRaw);
        const refundTxid = verified === null ? txidRaw : verified.txid;
        const from = order.status;
        cancelPendingPayout();
        order.refundTxid = refundTxid;
        order.reorgHold = false;
        order.status = "expired";
        order.paidAt = null;
        return finish(
          "refunded",
          {
            from,
            to: "expired",
            resolution: "refunded",
          },
          verified === null ? undefined : { kind: "refund", confirmations: verified.confirmations },
        );
      }
      case "confirm_payout": {
        if (order.status !== "review_required" || order.payoutAttempt === null) {
          throw new ChainError(`order ${orderId} has no pending payout to confirm`, "review_not_allowed");
        }
        if (txidRaw === "") {
          throw new ChainError("confirming a payout needs a NIGHTOWL transaction id", "bad_request");
        }
        const verified = await this.verifyPayoutForReview(order, input.action, txidRaw);
        const payoutTxid = verified === null ? txidRaw : verified.txid;
        order.payoutTxid = payoutTxid;
        order.payoutAttempt = {
          ...order.payoutAttempt,
          status: "confirmed",
          txid: payoutTxid,
        };
        order.status = "paid_out";
        order.reorgHold = false;
        return finish(
          "payout_confirmed",
          {
            from: "review_required",
            to: "paid_out",
            resolution: "payout_confirmed",
          },
          verified === null ? undefined : { kind: "payout", confirmations: verified.confirmations },
        );
      }
      case "retry_payout": {
        if (order.status !== "review_required" || order.payoutAttempt === null) {
          throw new ChainError(`order ${orderId} has no pending payout to retry`, "review_not_allowed");
        }
        await this.assertRetryBroadcastClear(orderId, order);
        order.payoutAttempt = {
          ...order.payoutAttempt,
          status: "failed",
          txid: null,
        };
        order.reorgHold = false;
        order.paidAt = now;
        order.status = "paid";
        return finish("payout_retried", {
          from: "review_required",
          to: "paid",
          resolution: "payout_retried",
        });
      }
    }
  }

  /**
   * Startup checks that need async node reads. Call before listening or after
   * constructing a desk directly. Checks fail closed when configured.
   */
  async reconcileStartup(): Promise<void> {
    if (this.startupReconciled) return;
    const pendingAttempts = [...this.orders.values()].filter(
      (order) => order.payoutAttempt?.status === "pending",
    );
    if (this.payoutBroadcastLookup !== null) {
      let changed = false;
      for (const order of pendingAttempts) {
        const attempt = order.payoutAttempt!;
        const fromHeight = attempt.startHeight ?? 0;
        let result: PayoutBroadcastScanResult;
        try {
          result = await this.scanBroadcastProof(attempt.id, fromHeight);
        } catch (error) {
          throw new ChainError(
            `startup reconciliation failed for order ${order.orderId}: ${error instanceof Error ? error.message : String(error)}`,
            "startup_reconciliation_failed",
          );
        }
        if (result.found) {
          if (attempt.txid !== result.txid) {
            attempt.txid = result.txid;
            changed = true;
            this.auditRecord("startup_broadcast_found", order.orderId, {
              attemptId: attempt.id,
              txid: result.txid,
            });
          }
        }
      }
      if (changed) this.saveState();
    }
    if (this.treasuryBalance !== null) {
      let balance: bigint;
      try {
        balance = await this.treasuryBalance();
      } catch (error) {
        this.auditRecord("startup_treasury_failed", null, {
          error: error instanceof Error ? error.message : String(error),
        });
        throw new ChainError(
          `startup treasury balance check failed: ${error instanceof Error ? error.message : String(error)}`,
          "startup_treasury_failed",
        );
      }
      this.treasuryCache = { units: balance, at: this.clock() };
      let needed = 0n;
      for (const order of pendingAttempts) needed += order.nightowlUnits;
      if (balance < needed) {
        this.auditRecord("startup_treasury_short", null, {
          balance: balance.toString(),
          needed: needed.toString(),
        });
        throw new ChainError(
          `startup treasury has ${balance} NIGHTOWL base units; pending holds need ${needed}`,
          "startup_treasury_short",
        );
      }
    }
    this.startupReconciled = true;
  }

  async checkPayment(orderId: string): Promise<DeskOrderView> {
    const order = this.requireOrder(orderId);
    const wasExpired = order.status === "expired";
    const approved = order.reviewResolution === "approved";
    const graceArrival =
      order.paymentFirstSeenAt !== null &&
      order.paymentFirstSeenAt <= order.expiresAt &&
      this.clock() <= order.expiresAt + this.latePaymentGraceMs;
    if (order.status === "paid_out") return this.view(order);
    if (wasExpired) {
      if ((!this.latePaymentReview && !graceArrival) || order.reviewResolution !== null) {
        return this.view(order);
      }
    } else if (order.status === "review_required" && !order.reorgHold) {
      return this.view(order);
    } else if (
      order.status === "awaiting_payment" &&
      this.clock() > order.expiresAt &&
      !graceArrival
    ) {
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
    const observedTxid =
      typeof observation.txid === "string" ? observation.txid.trim() : "";
    const validObserved =
      Number.isSafeInteger(observation.sats) && observation.sats > 0 && observedTxid !== "";
    if (validObserved && order.paymentFirstSeenAt === null) {
      order.paymentFirstSeenAt = this.clock();
    }
    if (
      !Number.isSafeInteger(observation.sats) ||
      (observation.sats !== order.sats && !approved) ||
      observation.sats <= 0 ||
      typeof observation.txid !== "string" ||
      observation.txid.trim() === ""
    ) {
      if (wasExpired && !graceArrival) return this.view(order);
      if (validObserved) {
        order.observedBtcTxid = observedTxid;
        order.observedSats = observation.sats;
      }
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
      if (wasExpired && !graceArrival) return this.view(order);
      if (validObserved) {
        order.observedBtcTxid = observedTxid;
        order.observedSats = observation.sats;
      }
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
    order.observedBtcTxid = txid;
    order.observedSats = observation.sats;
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
    this.assertAuditWritable();
    this.assertNoReconciliationHold();
    if (
      this.dualApprovalNightowlUnits !== null &&
      order.nightowlUnits >= this.dualApprovalNightowlUnits
    ) {
      this.requireSecondApproval("payout", orderId, meta);
    }
    if (
      this.allowedNightowlAddresses !== null &&
      !this.allowedNightowlAddresses.has(order.nightowlAddress)
    ) {
      throw new ChainError(
        "NIGHTOWL address is not on the desk allowlist",
        "payout_address_not_allowed",
      );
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
      this.inFlightUnits.set(current.orderId, current.nightowlUnits);
      try {
        await this.reserveTreasury(current);
        return await this.performPayout(current);
      } finally {
        this.inFlightUnits.delete(current.orderId);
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
    this.treasuryCache = { units: balance, at: this.clock() };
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

  private assertPayoutLimit(order: InternalOrder): void {
    const cap = this.maxPayoutUnitsPerWindow;
    if (cap === null) return;
    const cutoff = this.clock() - this.payoutWindowMs;
    let used = 0n;
    const counted = new Set<string>();
    for (const other of this.orders.values()) {
      const attempt = other.payoutAttempt;
      if (!attempt) continue;
      if (attempt.status !== "pending" && attempt.status !== "confirmed") continue;
      if (attempt.startedAt <= cutoff) continue;
      counted.add(other.orderId);
      used += other.nightowlUnits;
    }
    for (const [orderId, units] of this.inFlightUnits) {
      if (counted.has(orderId)) continue;
      used += units;
    }
    if (used > cap) {
      this.auditRecord("payout_limit_exceeded", order.orderId, {
        used: used.toString(),
        cap: cap.toString(),
        windowMs: this.payoutWindowMs,
      });
      throw new ChainError(
        `payout of ${order.nightowlUnits} NIGHTOWL units would exceed the ${cap} unit window limit`,
        "payout_limit_exceeded",
      );
    }
  }

  private async assertRetryBroadcastClear(orderId: string, order: InternalOrder): Promise<void> {
    if (this.payoutBroadcastLookup === null) return;
    const attempt = order.payoutAttempt;
    if (attempt === null || attempt.status !== "pending") return;
    const fromHeight = attempt.startHeight ?? 0;
    let result: PayoutBroadcastScanResult;
    try {
      result = await this.scanBroadcastProof(attempt.id, fromHeight);
    } catch (error) {
      this.auditRecord("payout_retry_blocked", orderId, {
        attemptId: attempt.id,
        reason: "coverage_unproven",
      });
      throw new ChainError(
        `payout broadcast lookup did not prove coverage for order ${orderId}: ${error instanceof Error ? error.message : String(error)}`,
        "payout_lookup_uncovered",
      );
    }
    if (result.found) {
      this.auditRecord("payout_retry_blocked", orderId, {
        attemptId: attempt.id,
        reason: "broadcast_found",
        txid: result.txid,
      });
      throw new ChainError(
        `payout attempt for order ${orderId} was broadcast as ${result.txid}; use confirm_payout`,
        "payout_broadcast_found",
      );
    }
  }

  private async scanBroadcastProof(
    attemptId: string,
    fromHeight: number,
  ): Promise<PayoutBroadcastScanResult> {
    const lookup = this.payoutBroadcastLookup;
    if (lookup === null) {
      throw new ChainError("payout broadcast lookup is not configured", "payout_lookup_uncovered");
    }
    let result: PayoutBroadcastScanResult;
    try {
      result = await lookup.scan(attemptId, fromHeight);
    } catch (error) {
      throw new ChainError(
        `payout broadcast lookup failed: ${error instanceof Error ? error.message : String(error)}`,
        "payout_lookup_uncovered",
      );
    }
    if (result.found) {
      const txid = typeof result.txid === "string" ? result.txid.trim() : "";
      if (txid === "") {
        throw new ChainError(
          "payout broadcast lookup returned an empty transaction id",
          "payout_lookup_uncovered",
        );
      }
      return { found: true, txid };
    }
    let head: number;
    try {
      head = await lookup.headHeight();
    } catch (error) {
      throw new ChainError(
        `payout broadcast lookup failed to read the head: ${error instanceof Error ? error.message : String(error)}`,
        "payout_lookup_uncovered",
      );
    }
    if (
      !Number.isSafeInteger(result.fromHeight) ||
      result.fromHeight < 0 ||
      result.fromHeight > fromHeight ||
      !Number.isSafeInteger(result.toHeight) ||
      result.toHeight < result.fromHeight ||
      result.toHeight < head ||
      typeof result.headHash !== "string" ||
      !HEX64_PATTERN.test(result.headHash)
    ) {
      throw new ChainError(
        "payout broadcast lookup did not prove block coverage",
        "payout_lookup_uncovered",
      );
    }
    return result;
  }

  private async performPayout(order: InternalOrder): Promise<PayoutResult> {
    this.assertPayoutLimit(order);
    let startHeight: number | null = null;
    if (this.payoutBroadcastLookup !== null) {
      try {
        const height = await this.payoutBroadcastLookup.headHeight();
        if (!Number.isSafeInteger(height) || height < 0) {
          throw new Error("invalid node height");
        }
        startHeight = height;
      } catch (error) {
        this.auditRecord("payout_lookup_failed", order.orderId, {
          reason: error instanceof Error ? error.message : String(error),
        });
        throw new ChainError(
          `payout broadcast lookup failed before send for order ${order.orderId}`,
          "payout_lookup_failed",
        );
      }
    }
    const attempt: PayoutAttempt = {
      id: randomBytes(12).toString("hex"),
      startedAt: this.clock(),
      status: "pending",
      txid: null,
      startHeight,
    };
    const previousAttempt = order.payoutAttempt;
    order.payoutAttempt = attempt;
    // Save the pending payout before sending NIGHTOWL. A crash leaves a hold.
    try {
      this.saveState();
    } catch (error) {
      order.payoutAttempt = previousAttempt;
      throw error;
    }
    this.auditRecord("payout_started", order.orderId, { attemptId: attempt.id });
    if (this.auditWriteFailed) {
      attempt.status = "failed";
      attempt.txid = null;
      order.payoutAttempt = attempt;
      try {
        this.saveState();
      } catch {
        order.payoutAttempt = { ...attempt, status: "pending", txid: null };
        order.status = "review_required";
        order.paidAt = null;
      }
      throw new ChainError("audit log write failed; payout was not sent", "audit_failed");
    }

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
      try {
        this.saveState();
      } catch (error) {
        order.payoutAttempt = { ...attempt, status: "pending", txid: null };
        order.status = "review_required";
        order.paidAt = null;
        throw error;
      }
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
      try {
        this.saveState();
      } catch (error) {
        order.payoutAttempt = { ...attempt, status: "pending", txid: null };
        order.status = "review_required";
        order.paidAt = null;
        throw error;
      }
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

    const previous = cloneOrder(order);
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

    let reconciliationHold: PayoutPause | null = null;
    if (raw.reconciliationHold !== undefined && raw.reconciliationHold !== null) {
      if (typeof raw.reconciliationHold !== "object" || Array.isArray(raw.reconciliationHold)) {
        throw corruptState(statePath);
      }
      const hold = raw.reconciliationHold as Record<string, unknown>;
      if (
        typeof hold.reason !== "string" ||
        hold.reason.trim() === "" ||
        !Number.isSafeInteger(hold.at) ||
        (hold.at as number) < 0
      ) {
        throw corruptState(statePath);
      }
      reconciliationHold = { reason: hold.reason, at: hold.at as number };
    }
    const hasStoredPrice = raw.priceSatsPerNightowl !== undefined || raw.priceUpdatedAt !== undefined;
    if (hasStoredPrice) {
      if (
        typeof raw.priceSatsPerNightowl !== "string" ||
        !WHOLE_UNITS_PATTERN.test(raw.priceSatsPerNightowl) ||
        BigInt(raw.priceSatsPerNightowl) <= 0n ||
        !Number.isSafeInteger(raw.priceUpdatedAt) ||
        (raw.priceUpdatedAt as number) < 0
      ) {
        throw corruptState(statePath);
      }
      this.priceSatsPerNightowl = BigInt(raw.priceSatsPerNightowl);
      this.priceUpdatedAt = raw.priceUpdatedAt as number;
      this.priceOverridden = true;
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
    this.reconciliationHold = reconciliationHold;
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
      ...(this.reconciliationHold === null ? {} : { reconciliationHold: this.reconciliationHold }),
      ...(this.priceOverridden
        ? {
            priceSatsPerNightowl: this.priceSatsPerNightowl.toString(),
            priceUpdatedAt: this.priceUpdatedAt,
          }
        : {}),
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
        buyerBtcRefundAddress: order.buyerBtcRefundAddress,
        bip21: order.bip21,
        requiredConfirmations: order.requiredConfirmations,
        createdAt: order.createdAt,
        expiresAt: order.expiresAt,
        btcTxid: order.btcTxid,
        observedBtcTxid: order.observedBtcTxid,
        observedSats: order.observedSats,
        confirmations: order.confirmations,
        payoutTxid: order.payoutTxid,
        payoutAttempt: order.payoutAttempt,
        refundTxid: order.refundTxid,
        reviewResolution: order.reviewResolution,
        reviewReason: order.reviewReason,
        reviewResolvedAt: order.reviewResolvedAt,
        paymentFirstSeenAt: order.paymentFirstSeenAt,
        idempotencyKey: order.idempotencyKey,
        clientKey: order.clientKey,
      })),
    };
    this.stateWriter(statePath, payload, { backup: this.stateBackup });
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
    return this.payoutPaused ?? this.reconciliationHold;
  }

  private isPriceStale(): boolean {
    if (this.priceMaxAgeMs === null) return false;
    const age = this.clock() - this.priceUpdatedAt;
    return age > this.priceMaxAgeMs;
  }

  private assertPriceFresh(): void {
    if (!this.isPriceStale()) return;
    throw new ChainError(
      `desk price is stale; last update was ${this.priceUpdatedAt}`,
      "price_stale",
    );
  }

  private assertNoReconciliationHold(): void {
    if (this.reconciliationHold === null) return;
    throw new ChainError(
      `desk is halted by reconciliation: ${this.reconciliationHold.reason}`,
      "reconciliation_mismatch",
    );
  }

  private assertAuditWritable(): void {
    if (!this.auditWriteFailed) return;
    throw new ChainError(
      "audit log write failed; desk actions are blocked until audit is repaired",
      "audit_failed",
    );
  }

  private requireSecondApproval(action: string, orderId: string, meta: OperatorAuthMeta): void {
    if (!this.hasApproverSecret) {
      throw new ChainError(
        `second operator approval is required for ${action} on order ${orderId}, but no approver key is configured`,
        "second_approval_required",
      );
    }
    const signature = typeof meta?.approvalSignature === "string" ? meta.approvalSignature.trim() : "";
    if (signature === "") {
      throw new ChainError(
        `second operator approval is required for ${action} on order ${orderId}`,
        "second_approval_required",
      );
    }
    const verified = this.operatorAuth.verifyApproval(orderId, {
      signature,
      ...(typeof meta?.approvalTimestamp === "string" ? { timestamp: meta.approvalTimestamp } : {}),
      ...(typeof meta?.approvalNonce === "string" ? { nonce: meta.approvalNonce } : {}),
    });
    if (!verified) {
      throw new ChainError("second operator approval is invalid", "invalid_second_approval");
    }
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
      this.auditWriteFailed = true;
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
      buyerBtcRefundAddress: order.buyerBtcRefundAddress,
      bip21: order.bip21,
      requiredConfirmations: order.requiredConfirmations,
      createdAt: order.createdAt,
      expiresAt: order.expiresAt,
      btcTxid: order.btcTxid,
      observedBtcTxid: order.observedBtcTxid,
      observedSats: order.observedSats,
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

function cloneOrder(order: InternalOrder): InternalOrder {
  return {
    ...order,
    payoutAttempt: order.payoutAttempt === null ? null : { ...order.payoutAttempt },
  };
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
