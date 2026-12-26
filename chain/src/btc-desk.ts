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

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { isValidAddress } from "./crypto.ts";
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
}

export interface PayoutInstruction {
  orderId: string;
  to: string;
  units: bigint;
}

export interface PayoutReceipt {
  txid: string;
}

export type PayoutNightowl = (instruction: PayoutInstruction) => Promise<PayoutReceipt>;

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
}

export interface PayoutResult {
  orderId: string;
  status: "paid_out";
  txid: string;
  alreadyPaid: boolean;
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
}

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
  private readonly orders = new Map<string, InternalOrder>();
  private readonly inFlightPayouts = new Map<string, Promise<PayoutResult>>();

  constructor(options: BtcDeskOptions) {
    if (typeof options.operatorSecret !== "string" || options.operatorSecret.trim() === "") {
      throw new ChainError(
        `${OPERATOR_SECRET_ENV} is required; the desk has no built-in secret`,
        "missing_operator_secret",
      );
    }
    this.operatorSecret = validateOperatorSecret(options.operatorSecret);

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

    this.clock = options.now ?? (() => Date.now());
    this.nextOrderId = options.newOrderId ?? (() => randomBytes(12).toString("hex"));
    this.nextBtcAddress = options.newBtcAddress ?? (() => `mockbtc1q${randomBytes(20).toString("hex")}`);
    if (options.statePath !== undefined && options.statePath.trim() === "") {
      throw new ChainError("statePath must not be empty", "bad_config");
    }
    this.statePath = options.statePath?.trim() ?? null;
    this.loadState();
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
    };
    this.orders.set(orderId, order);
    this.saveState();
    return this.view(order);
  }

  getOrder(orderId: string): DeskOrderView {
    return this.view(this.requireOrder(orderId));
  }

  async checkPayment(orderId: string): Promise<DeskOrderView> {
    const order = this.requireOrder(orderId);
    if (
      order.status === "paid_out" ||
      order.status === "expired" ||
      (order.status === "review_required" && !order.reorgHold)
    ) {
      return this.view(order);
    }
    if (order.status === "awaiting_payment" && this.clock() > order.expiresAt) {
      order.status = "expired";
      this.saveState();
      return this.view(order);
    }

    // A paid order is rechecked so a reorg can move it back to review_required.
    const reorgCheck = order.status === "paid" || order.reorgHold;
    const observation = await this.watcher.observe(order.btcAddress, order.sats);
    if (!observation || observation.address !== order.btcAddress) {
      if (reorgCheck) {
        order.status = "review_required";
        order.reorgHold = true;
        order.confirmations = 0;
        this.saveState();
      }
      return this.view(order);
    }
    if (
      !Number.isSafeInteger(observation.sats) ||
      observation.sats !== order.sats ||
      typeof observation.txid !== "string" ||
      observation.txid.trim() === ""
    ) {
      order.status = "review_required";
      order.reorgHold = reorgCheck;
      if (reorgCheck) order.confirmations = 0;
      this.saveState();
      return this.view(order);
    }

    const txid = observation.txid.trim();
    const reusedTxid = [...this.orders.values()].some(
      (other) =>
        other.orderId !== order.orderId &&
        other.btcTxid !== null &&
        other.btcTxid.trim().toLowerCase() === txid.toLowerCase() &&
        (other.status === "paid" || other.status === "paid_out"),
    );
    if (reusedTxid) {
      order.status = "review_required";
      order.reorgHold = reorgCheck;
      this.saveState();
      return this.view(order);
    }

    const confirmations = Number.isInteger(observation.confirmations)
      ? Math.max(0, observation.confirmations)
      : 0;
    order.btcTxid = txid;
    order.confirmations = confirmations;
    if (confirmations >= order.requiredConfirmations) {
      order.status = "paid";
      order.reorgHold = false;
    } else if (reorgCheck) {
      order.status = "review_required";
      order.reorgHold = true;
    } else if (confirmations > 0) {
      order.status = "confirming";
    } else {
      order.status = "awaiting_payment";
    }
    this.saveState();
    return this.view(order);
  }

  async payout(orderId: string, authorization: string): Promise<PayoutResult> {
    const order = this.requireOrder(orderId);
    if (!this.isOperatorAuthorization(orderId, authorization)) {
      throw new ChainError(
        "only the operator can authorize a NIGHTOWL payout",
        "invalid_operator_authorization",
      );
    }
    if (order.status === "paid_out" && order.payoutTxid) {
      return {
        orderId,
        status: "paid_out",
        txid: order.payoutTxid,
        alreadyPaid: true,
      };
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

    const inFlight = this.inFlightPayouts.get(orderId);
    if (inFlight) {
      return inFlight.then((result) => ({ ...result, alreadyPaid: true }));
    }

    const run = this.performPayout(current);
    this.inFlightPayouts.set(orderId, run);
    try {
      return await run;
    } finally {
      if (this.inFlightPayouts.get(orderId) === run) {
        this.inFlightPayouts.delete(orderId);
      }
    }
  }

  private async performPayout(order: InternalOrder): Promise<PayoutResult> {
    let receipt: PayoutReceipt;
    try {
      receipt = await this.payoutNightowl({
        orderId: order.orderId,
        to: order.nightowlAddress,
        units: order.nightowlUnits,
      });
    } catch {
      throw new ChainError(
        `NIGHTOWL payout failed for order ${order.orderId}`,
        "payout_failed",
      );
    }
    if (!receipt || typeof receipt.txid !== "string" || receipt.txid.trim() === "") {
      throw new ChainError(
        `NIGHTOWL payout for order ${order.orderId} returned no transaction id`,
        "bad_payout_receipt",
      );
    }
    const txid = receipt.txid.trim();
    order.payoutTxid = txid;
    order.status = "paid_out";
    this.saveState();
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
    const loaded = new Map<string, InternalOrder>();
    for (const entry of raw.orders) {
      const order = parseStoredOrder(entry, statePath);
      if (loaded.has(order.orderId)) throw corruptState(statePath);
      loaded.set(order.orderId, order);
    }
    this.orders.clear();
    for (const [orderId, order] of loaded) this.orders.set(orderId, order);
  }

  /** Write only public order fields. Never write the operator secret or signatures. */
  private saveState(): void {
    const statePath = this.statePath;
    if (!statePath) return;
    const payload = {
      version: STATE_VERSION,
      orders: [...this.orders.values()].map((order) => ({
        orderId: order.orderId,
        status: order.status,
        reorgHold: order.reorgHold,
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
      })),
    };
    try {
      mkdirSync(dirname(statePath), { recursive: true });
      const temp = `${statePath}.tmp`;
      writeFileSync(temp, `${JSON.stringify(payload, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      renameSync(temp, statePath);
    } catch {
      throw new ChainError(
        `cannot write BTC desk state ${JSON.stringify(statePath)}`,
        "state_write_failed",
      );
    }
  }

  private isOperatorAuthorization(orderId: string, authorization: string): boolean {
    if (typeof authorization !== "string" || !/^[0-9a-f]{64}$/i.test(authorization.trim())) {
      return false;
    }
    const expected = Buffer.from(signPayoutAuthorization(this.operatorSecret, orderId), "hex");
    const actual = Buffer.from(authorization.trim(), "hex");
    return expected.length === actual.length && timingSafeEqual(expected, actual);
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
    };
  }
}
