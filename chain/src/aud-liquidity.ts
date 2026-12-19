/**
 * External AUD backing and trade liquidity.
 *
 * AUD is not issued by this chain. A placement records external AUD held in
 * reserve: one AUD is backed 1:1 by one Australian dollar, and each AUD adds
 * 2,000,000,000 liquidity units for currency trades. The backing and liquidity
 * come only from a placement; no chain transaction mints AUD.
 *
 * Move quotes are assessment-only: they estimate the fee and report liquidity,
 * but never move funds, settle a trade, or change the ledger. Move fee
 * settlement is a separate operator write that books the fee as collected in
 * this persisted ledger without changing reserve backing or liquidity units.
 * Liquidity is a capacity signal, not a gate.
 */

import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { assessAudTradeFee } from "./aud-trade-fee.ts";
import type { AudTradeFee } from "./aud-trade-fee.ts";
import { ChainError } from "./errors.ts";

export const AUD_ASSET = "AUD";
/** AUD stays an external asset; this repository never issues or mints it. */
export const AUD_EXTERNAL = true;
/** One external AUD backs one AUD in reserve. */
export const AUD_BACKING_RATIO = "1:1" as const;
/** One AUD adds this many trade liquidity units. */
export const AUD_LIQUIDITY_UNITS_PER_AUD = 2_000_000_000n;
export const AUD_CENTS_PER_AUD = 100n;
export const AUD_LIQUIDITY_UNITS_PER_CENT = AUD_LIQUIDITY_UNITS_PER_AUD / AUD_CENTS_PER_AUD;
export const AUD_STATE_FILE = "aud-liquidity.json";
export const AUD_MOVE_QUOTE_FEE_BPS = "316.66" as const;
export const AUD_MOVE_QUOTE_FEE_STATUS = "assessed-not-collected" as const;
export const AUD_SETTLED_FEE_STATUS = "collected" as const;
export const AUD_MOVE_QUOTE_POLICY = "fee-only-when-liquidity-absent" as const;
export const AUD_SETTLEMENT_REFERENCE_MAX = 200;
/** Full settlement records kept in the ledger and returned in history. */
export const AUD_SETTLEMENT_HISTORY_LIMIT = 100;
/** Compact older references kept so trimmed payment references stay idempotent. */
export const AUD_SETTLEMENT_REFERENCE_INDEX_LIMIT = 10_000;

export interface AudLiquidityState {
  version: 1;
  audCents: string;
  placements: number;
  feeCollectedCents: string;
  feeNightowlCents: string;
  feeLoveriverCents: string;
  feeSettlements: number;
  feeSettlementRecords: AudFeeSettlement[];
  feeSettlementReferences?: AudSettlementReferenceRecord[];
}

export interface AudFeesCollected {
  currency: "AUD";
  collectedCents: string;
  nightowlCents: string;
  loveriverCents: string;
  settlements: number;
}

export interface AudLiquiditySummary {
  asset: "AUD";
  external: true;
  issued: false;
  backing: "1:1";
  audCents: string;
  reserveCents: string;
  liquidityUnits: string;
  liquidityUnitsPerAud: string;
  placements: number;
  feesCollected: AudFeesCollected;
  feeSettlementHistory: AudFeeSettlement[];
  moveQuote: {
    assessmentOnly: true;
    settled: false;
    policy: "fee-only-when-liquidity-absent";
    feeOnlyWithoutLiquidity: true;
    requiresLiquidity: false;
    requiresFee: true;
    feeRateBps: "316.66";
    feeStatus: "assessed-not-collected";
  };
}

export interface AudPlacement {
  audCents: string;
  reserveCents: string;
  liquidityUnits: string;
}

export interface AudCurrencyMoveQuote {
  quote: true;
  assessmentOnly: true;
  settled: false;
  from: string;
  to: string;
  tradeCents: string;
  basis: "liquidity-and-fee" | "fee-only";
  requiresLiquidity: false;
  requiresFee: true;
  liquidityUnitsAvailable: string;
  fee: AudTradeFee;
}

export interface AudCollectedTradeFee extends Omit<AudTradeFee, "status"> {
  status: "collected";
}

export interface AudFeeSettlement {
  settlementId: string;
  reference: string | null;
  settledAt: string;
  from: string;
  to: string;
  tradeCents: string;
  basis: "liquidity-and-fee" | "fee-only";
  assessmentOnly: false;
  settled: true;
  fee: AudCollectedTradeFee;
}

export interface AudFeeSettlementResult {
  settlement: AudFeeSettlement;
  duplicate: boolean;
  feesCollected: AudFeesCollected;
  summary: AudLiquiditySummary;
}

export interface AudSettlementReferenceRecord {
  settlementId: string;
  reference: string;
  settledAt: string;
  from: string;
  to: string;
  tradeCents: string;
  basis: "liquidity-and-fee" | "fee-only";
  feeTotalCents: string;
  feeNightowlCents: string;
  feeLoveriverCents: string;
}

export type AudPublicFeeSettlement = Omit<AudFeeSettlement, "reference">;

export type AudPublicLiquiditySummary = Omit<AudLiquiditySummary, "feeSettlementHistory"> & {
  feeSettlementHistory: AudPublicFeeSettlement[];
};

type Persist = (state: AudLiquidityState) => Promise<void>;

function emptyState(): AudLiquidityState {
  return {
    version: 1,
    audCents: "0",
    placements: 0,
    feeCollectedCents: "0",
    feeNightowlCents: "0",
    feeLoveriverCents: "0",
    feeSettlements: 0,
    feeSettlementRecords: [],
    feeSettlementReferences: [],
  };
}

/** Parse a non-negative integer amount of cents from RPC input. */
export function parseAudCents(value: unknown): bigint {
  if (typeof value === "bigint") {
    if (value < 0n) throw new ChainError("audCents must be a non-negative integer", "bad_request");
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new ChainError("audCents must be a non-negative integer", "bad_request");
    }
    return BigInt(value);
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    return BigInt(value.trim());
  }
  throw new ChainError("audCents must be a non-negative integer", "bad_request");
}

/** Parse a plain AUD amount with at most two decimals into integer cents. */
export function parseAudAmount(value: unknown): bigint {
  if (typeof value !== "string") {
    throw new ChainError("aud must be a decimal string with at most two decimals", "bad_request");
  }
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(value.trim());
  if (!match) {
    throw new ChainError("aud must be a decimal string with at most two decimals", "bad_request");
  }
  const whole = BigInt(match[1]!);
  const fraction = BigInt((match[2] ?? "").padEnd(2, "0") || "0");
  return whole * AUD_CENTS_PER_AUD + fraction;
}

function parseAssetSymbol(value: unknown, label: string): string {
  const symbol = typeof value === "string" ? value.trim().toUpperCase() : "";
  if (!/^[A-Z0-9]{1,16}$/.test(symbol)) {
    throw new ChainError(`${label} must be a 1 to 16 character asset code`, "bad_request");
  }
  return symbol;
}

function parseSettlementReference(value: unknown): string {
  if (value === undefined || value === null) {
    throw new ChainError("reference is required", "bad_request");
  }
  if (typeof value !== "string") {
    throw new ChainError("reference must be a string", "bad_request");
  }
  const reference = value.trim();
  if (reference.length === 0) {
    throw new ChainError("reference is required", "bad_request");
  }
  if (reference.length > AUD_SETTLEMENT_REFERENCE_MAX) {
    throw new ChainError(
      `reference must be ${AUD_SETTLEMENT_REFERENCE_MAX} characters or fewer`,
      "bad_request",
    );
  }
  if (/[\u0000-\u001f\u007f]/.test(reference)) {
    throw new ChainError("reference must not contain control characters", "bad_request");
  }
  return reference;
}

function copySettlement(settlement: AudFeeSettlement): AudFeeSettlement {
  return { ...settlement, fee: { ...settlement.fee } };
}

function copyReferenceRecord(record: AudSettlementReferenceRecord): AudSettlementReferenceRecord {
  return { ...record };
}

function referenceRecordFromSettlement(settlement: AudFeeSettlement): AudSettlementReferenceRecord {
  if (settlement.reference === null) {
    throw new ChainError("settlement has no reference", "bad_liquidity_state");
  }
  return {
    settlementId: settlement.settlementId,
    reference: settlement.reference,
    settledAt: settlement.settledAt,
    from: settlement.from,
    to: settlement.to,
    tradeCents: settlement.tradeCents,
    basis: settlement.basis,
    feeTotalCents: settlement.fee.totalCents,
    feeNightowlCents: settlement.fee.nightowlCents,
    feeLoveriverCents: settlement.fee.loveriverCents,
  };
}

function settlementFromReferenceRecord(record: AudSettlementReferenceRecord): AudFeeSettlement {
  return {
    settlementId: record.settlementId,
    reference: record.reference,
    settledAt: record.settledAt,
    from: record.from,
    to: record.to,
    tradeCents: record.tradeCents,
    basis: record.basis,
    assessmentOnly: false,
    settled: true,
    fee: {
      status: AUD_SETTLED_FEE_STATUS,
      currency: AUD_ASSET,
      basis: "input-market-value",
      rateBps: AUD_MOVE_QUOTE_FEE_BPS,
      tradeCents: record.tradeCents,
      totalCents: record.feeTotalCents,
      nightowlCents: record.feeNightowlCents,
      loveriverCents: record.feeLoveriverCents,
      rounding: "floor-total-cents; odd-cent-to-loveriver",
    },
  };
}

function boundSettlementHistory(
  records: AudFeeSettlement[],
  references: AudSettlementReferenceRecord[],
): { records: AudFeeSettlement[]; references: AudSettlementReferenceRecord[] } {
  while (records.length > AUD_SETTLEMENT_HISTORY_LIMIT) {
    const evicted = records.shift();
    if (evicted && evicted.reference !== null) {
      references.push(referenceRecordFromSettlement(evicted));
    }
  }
  return { records, references };
}

function isCentString(value: unknown): value is string {
  return typeof value === "string" && /^\d+$/.test(value);
}

function parseStoredSettlementRecord(
  value: unknown,
  seenIds: Set<string>,
  seenReferences: Set<string>,
): AudFeeSettlement {
  const invalid = () =>
    new ChainError("AUD liquidity state feeSettlementRecords is invalid", "bad_liquidity_state");
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalid();
  const record = value as Record<string, unknown>;
  const fee = record.fee;
  const rawReference = record.reference;
  if (
    rawReference !== undefined &&
    rawReference !== null &&
    (typeof rawReference !== "string" || rawReference.length === 0)
  ) {
    throw invalid();
  }
  const reference = typeof rawReference === "string" ? rawReference : null;
  if (
    typeof record.settlementId !== "string" ||
    record.settlementId.length === 0 ||
    typeof record.settledAt !== "string" ||
    record.settledAt.length === 0 ||
    typeof record.from !== "string" ||
    !/^[A-Z0-9]{1,16}$/.test(record.from) ||
    typeof record.to !== "string" ||
    !/^[A-Z0-9]{1,16}$/.test(record.to) ||
    !isCentString(record.tradeCents) ||
    (record.basis !== "liquidity-and-fee" && record.basis !== "fee-only") ||
    record.assessmentOnly !== false ||
    record.settled !== true ||
    typeof fee !== "object" ||
    fee === null ||
    Array.isArray(fee)
  ) {
    throw invalid();
  }
  const storedFee = fee as Record<string, unknown>;
  if (
    storedFee.status !== AUD_SETTLED_FEE_STATUS ||
    storedFee.currency !== AUD_ASSET ||
    storedFee.basis !== "input-market-value" ||
    storedFee.rateBps !== AUD_MOVE_QUOTE_FEE_BPS ||
    storedFee.tradeCents !== record.tradeCents ||
    !isCentString(storedFee.totalCents) ||
    !isCentString(storedFee.nightowlCents) ||
    !isCentString(storedFee.loveriverCents) ||
    storedFee.rounding !== "floor-total-cents; odd-cent-to-loveriver"
  ) {
    throw invalid();
  }
  if (
    BigInt(storedFee.nightowlCents) + BigInt(storedFee.loveriverCents) !==
    BigInt(storedFee.totalCents)
  ) {
    throw invalid();
  }
  if (seenIds.has(record.settlementId)) throw invalid();
  seenIds.add(record.settlementId);
  if (reference !== null) {
    if (seenReferences.has(reference)) throw invalid();
    seenReferences.add(reference);
  }
  return {
    settlementId: record.settlementId,
    reference,
    settledAt: record.settledAt,
    from: record.from,
    to: record.to,
    tradeCents: record.tradeCents,
    basis: record.basis,
    assessmentOnly: false,
    settled: true,
    fee: {
      status: AUD_SETTLED_FEE_STATUS,
      currency: AUD_ASSET,
      basis: "input-market-value",
      rateBps: AUD_MOVE_QUOTE_FEE_BPS,
      tradeCents: storedFee.tradeCents,
      totalCents: storedFee.totalCents,
      nightowlCents: storedFee.nightowlCents,
      loveriverCents: storedFee.loveriverCents,
      rounding: "floor-total-cents; odd-cent-to-loveriver",
    },
  };
}

function parseStoredReferenceRecord(
  value: unknown,
  seenIds: Set<string>,
  seenReferences: Set<string>,
): AudSettlementReferenceRecord {
  const invalid = () =>
    new ChainError("AUD liquidity state feeSettlementReferences is invalid", "bad_liquidity_state");
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalid();
  const record = value as Record<string, unknown>;
  if (
    typeof record.settlementId !== "string" ||
    record.settlementId.length === 0 ||
    typeof record.reference !== "string" ||
    record.reference.length === 0 ||
    record.reference.length > AUD_SETTLEMENT_REFERENCE_MAX ||
    typeof record.settledAt !== "string" ||
    record.settledAt.length === 0 ||
    typeof record.from !== "string" ||
    !/^[A-Z0-9]{1,16}$/.test(record.from) ||
    typeof record.to !== "string" ||
    !/^[A-Z0-9]{1,16}$/.test(record.to) ||
    !isCentString(record.tradeCents) ||
    (record.basis !== "liquidity-and-fee" && record.basis !== "fee-only") ||
    !isCentString(record.feeTotalCents) ||
    !isCentString(record.feeNightowlCents) ||
    !isCentString(record.feeLoveriverCents)
  ) {
    throw invalid();
  }
  if (
    BigInt(record.feeNightowlCents) + BigInt(record.feeLoveriverCents) !==
    BigInt(record.feeTotalCents)
  ) {
    throw invalid();
  }
  if (seenIds.has(record.settlementId)) throw invalid();
  seenIds.add(record.settlementId);
  if (seenReferences.has(record.reference)) throw invalid();
  seenReferences.add(record.reference);
  return {
    settlementId: record.settlementId,
    reference: record.reference,
    settledAt: record.settledAt,
    from: record.from,
    to: record.to,
    tradeCents: record.tradeCents,
    basis: record.basis,
    feeTotalCents: record.feeTotalCents,
    feeNightowlCents: record.feeNightowlCents,
    feeLoveriverCents: record.feeLoveriverCents,
  };
}

function parseState(value: unknown): AudLiquidityState {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ChainError("AUD liquidity state is not an object", "bad_liquidity_state");
  }
  const state = value as Record<string, unknown>;
  if (state.version !== 1) {
    throw new ChainError("AUD liquidity state version must be 1", "bad_liquidity_state");
  }
  if (typeof state.audCents !== "string" || !/^\d+$/.test(state.audCents)) {
    throw new ChainError("AUD liquidity state audCents is invalid", "bad_liquidity_state");
  }
  if (
    typeof state.placements !== "number" ||
    !Number.isSafeInteger(state.placements) ||
    state.placements < 0
  ) {
    throw new ChainError("AUD liquidity state placements is invalid", "bad_liquidity_state");
  }
  const readFeeCents = (field: string): string => {
    const value = state[field];
    if (value === undefined) return "0";
    if (typeof value !== "string" || !/^\d+$/.test(value)) {
      throw new ChainError(`AUD liquidity state ${field} is invalid`, "bad_liquidity_state");
    }
    return value;
  };
  const feeCollectedCents = readFeeCents("feeCollectedCents");
  const feeNightowlCents = readFeeCents("feeNightowlCents");
  const feeLoveriverCents = readFeeCents("feeLoveriverCents");
  const rawSettlements = state.feeSettlements;
  const feeSettlements = rawSettlements === undefined ? 0 : rawSettlements;
  if (
    typeof feeSettlements !== "number" ||
    !Number.isSafeInteger(feeSettlements) ||
    feeSettlements < 0
  ) {
    throw new ChainError("AUD liquidity state feeSettlements is invalid", "bad_liquidity_state");
  }
  if (BigInt(feeNightowlCents) + BigInt(feeLoveriverCents) !== BigInt(feeCollectedCents)) {
    throw new ChainError("AUD liquidity state fee split is invalid", "bad_liquidity_state");
  }
  let feeSettlementRecords: AudFeeSettlement[] = [];
  let feeSettlementReferences: AudSettlementReferenceRecord[] = [];
  const seenIds = new Set<string>();
  const seenReferences = new Set<string>();
  if (state.feeSettlementRecords !== undefined) {
    if (!Array.isArray(state.feeSettlementRecords)) {
      throw new ChainError("AUD liquidity state feeSettlementRecords is invalid", "bad_liquidity_state");
    }
    feeSettlementRecords = state.feeSettlementRecords.map((record) =>
      parseStoredSettlementRecord(record, seenIds, seenReferences),
    );
  }
  if (state.feeSettlementReferences !== undefined) {
    if (!Array.isArray(state.feeSettlementReferences)) {
      throw new ChainError("AUD liquidity state feeSettlementReferences is invalid", "bad_liquidity_state");
    }
    feeSettlementReferences = state.feeSettlementReferences.map((record) =>
      parseStoredReferenceRecord(record, seenIds, seenReferences),
    );
  }
  if (feeSettlementRecords.length + feeSettlementReferences.length > feeSettlements) {
    throw new ChainError("AUD liquidity state fee settlement records are invalid", "bad_liquidity_state");
  }
  if (feeSettlementReferences.length > AUD_SETTLEMENT_REFERENCE_INDEX_LIMIT) {
    throw new ChainError(
      "AUD liquidity state fee settlement reference index exceeds the limit",
      "bad_liquidity_state",
    );
  }
  return {
    version: 1,
    audCents: state.audCents,
    placements: state.placements,
    feeCollectedCents,
    feeNightowlCents,
    feeLoveriverCents,
    feeSettlements,
    feeSettlementRecords,
    feeSettlementReferences,
  };
}

export class AudLiquidityLedger {
  private audCents: bigint;
  private placements: number;
  private feeCollectedCents: bigint;
  private feeNightowlCents: bigint;
  private feeLoveriverCents: bigint;
  private feeSettlements: number;
  private feeSettlementRecords: AudFeeSettlement[];
  private feeSettlementReferences: AudSettlementReferenceRecord[];
  private readonly persist?: Persist;
  private queue: Promise<void> = Promise.resolve();

  constructor(initial: AudLiquidityState = emptyState(), persist?: Persist) {
    const state = parseState(initial);
    this.audCents = BigInt(state.audCents);
    this.placements = state.placements;
    this.feeCollectedCents = BigInt(state.feeCollectedCents);
    this.feeNightowlCents = BigInt(state.feeNightowlCents);
    this.feeLoveriverCents = BigInt(state.feeLoveriverCents);
    this.feeSettlements = state.feeSettlements;
    const bounded = boundSettlementHistory(
      state.feeSettlementRecords.map(copySettlement),
      (state.feeSettlementReferences ?? []).map(copyReferenceRecord),
    );
    if (bounded.references.length > AUD_SETTLEMENT_REFERENCE_INDEX_LIMIT) {
      throw new ChainError(
        "AUD liquidity state fee settlement reference index exceeds the limit",
        "bad_liquidity_state",
      );
    }
    this.feeSettlementRecords = bounded.records;
    this.feeSettlementReferences = bounded.references;
    this.persist = persist;
  }

  get state(): AudLiquidityState {
    return {
      version: 1,
      audCents: this.audCents.toString(),
      placements: this.placements,
      feeCollectedCents: this.feeCollectedCents.toString(),
      feeNightowlCents: this.feeNightowlCents.toString(),
      feeLoveriverCents: this.feeLoveriverCents.toString(),
      feeSettlements: this.feeSettlements,
      feeSettlementRecords: this.feeSettlementRecords.map(copySettlement),
      feeSettlementReferences: this.feeSettlementReferences.map(copyReferenceRecord),
    };
  }

  private feesCollected(): AudFeesCollected {
    return {
      currency: "AUD",
      collectedCents: this.feeCollectedCents.toString(),
      nightowlCents: this.feeNightowlCents.toString(),
      loveriverCents: this.feeLoveriverCents.toString(),
      settlements: this.feeSettlements,
    };
  }

  summary(): AudLiquiditySummary {
    const liquidityUnits = this.audCents * AUD_LIQUIDITY_UNITS_PER_CENT;
    return {
      asset: AUD_ASSET,
      external: AUD_EXTERNAL,
      issued: false,
      backing: AUD_BACKING_RATIO,
      audCents: this.audCents.toString(),
      reserveCents: this.audCents.toString(),
      liquidityUnits: liquidityUnits.toString(),
      liquidityUnitsPerAud: AUD_LIQUIDITY_UNITS_PER_AUD.toString(),
      placements: this.placements,
      feesCollected: this.feesCollected(),
      feeSettlementHistory: this.feeSettlementRecords.map(copySettlement),
      moveQuote: {
        assessmentOnly: true,
        settled: false,
        policy: AUD_MOVE_QUOTE_POLICY,
        feeOnlyWithoutLiquidity: true,
        requiresLiquidity: false,
        requiresFee: true,
        feeRateBps: AUD_MOVE_QUOTE_FEE_BPS,
        feeStatus: AUD_MOVE_QUOTE_FEE_STATUS,
      },
    };
  }

  /** Public view of the ledger summary; payment references stay private. */
  publicSummary(): AudPublicLiquiditySummary {
    const summary = this.summary();
    return {
      ...summary,
      feeSettlementHistory: summary.feeSettlementHistory.map((settlement) => {
        const { reference: _reference, ...publicRecord } = settlement;
        return publicRecord;
      }),
    };
  }

  /** Record an external AUD placement. The write persists before state changes. */
  async place(input: bigint | string | number): Promise<{ placement: AudPlacement; summary: AudLiquiditySummary }> {
    const add = parseAudCents(input);
    const run = async (): Promise<{ placement: AudPlacement; summary: AudLiquiditySummary }> => {
      const nextCents = this.audCents + add;
      const nextState: AudLiquidityState = {
        version: 1,
        audCents: nextCents.toString(),
        placements: this.placements + 1,
        feeCollectedCents: this.feeCollectedCents.toString(),
        feeNightowlCents: this.feeNightowlCents.toString(),
        feeLoveriverCents: this.feeLoveriverCents.toString(),
        feeSettlements: this.feeSettlements,
        feeSettlementRecords: this.feeSettlementRecords.map(copySettlement),
        feeSettlementReferences: this.feeSettlementReferences.map(copyReferenceRecord),
      };
      await this.persist?.(nextState);
      this.audCents = nextCents;
      this.placements = nextState.placements;
      const liquidityUnits = add * AUD_LIQUIDITY_UNITS_PER_CENT;
      return {
        placement: {
          audCents: add.toString(),
          reserveCents: add.toString(),
          liquidityUnits: liquidityUnits.toString(),
        },
        summary: this.summary(),
      };
    };
    const result = this.queue.then(run, run);
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /**
   * Collect the AUD trade fee for a move. The payment reference is required so
   * retries cannot collect twice. The fee is persisted before state changes
   * and split into NIGHTOWL and Loveriver buckets. Reserve backing and liquidity
   * units do not change.
   */
  async settleMoveFee(
    fromInput: unknown,
    toInput: unknown,
    tradeCentsInput: unknown,
    referenceInput: unknown,
  ): Promise<AudFeeSettlementResult> {
    const from = parseAssetSymbol(fromInput, "from");
    const to = parseAssetSymbol(toInput, "to");
    const tradeCents = parseAudCents(tradeCentsInput);
    const reference = parseSettlementReference(referenceInput);
    const fee = assessAudTradeFee(from, tradeCents);
    const total = BigInt(fee.totalCents);
    if (total <= 0n) {
      throw new ChainError("AUD trade fee is zero; nothing to collect", "bad_request");
    }
    const nightowl = BigInt(fee.nightowlCents);
    const loveriver = BigInt(fee.loveriverCents);
    const run = async (): Promise<AudFeeSettlementResult> => {
      const existing =
        this.feeSettlementRecords.find((record) => record.reference === reference) ??
        (() => {
          const older = this.feeSettlementReferences.find((record) => record.reference === reference);
          return older ? settlementFromReferenceRecord(older) : undefined;
        })();
      if (existing) {
        if (
          existing.from !== from ||
          existing.to !== to ||
          existing.tradeCents !== tradeCents.toString()
        ) {
          throw new ChainError(
            "settlement reference already used for a different payment",
            "settlement_reference_conflict",
          );
        }
        return {
          settlement: copySettlement(existing),
          duplicate: true,
          feesCollected: this.feesCollected(),
          summary: this.summary(),
        };
      }
      const nextCollected = this.feeCollectedCents + total;
      const nextNightowl = this.feeNightowlCents + nightowl;
      const nextLoveriver = this.feeLoveriverCents + loveriver;
      const nextSettlements = this.feeSettlements + 1;
      const liquidityUnits = this.audCents * AUD_LIQUIDITY_UNITS_PER_CENT;
      const settlement: AudFeeSettlement = {
        settlementId: `aud-fee-${nextSettlements}`,
        reference,
        settledAt: new Date().toISOString(),
        from,
        to,
        tradeCents: tradeCents.toString(),
        basis: liquidityUnits > 0n ? "liquidity-and-fee" : "fee-only",
        assessmentOnly: false,
        settled: true,
        fee: { ...fee, status: AUD_SETTLED_FEE_STATUS },
      };
      const bounded = boundSettlementHistory(
        [...this.feeSettlementRecords.map(copySettlement), copySettlement(settlement)],
        this.feeSettlementReferences.map(copyReferenceRecord),
      );
      const nextRecords = bounded.records;
      const nextReferences = bounded.references;
      if (nextReferences.length > AUD_SETTLEMENT_REFERENCE_INDEX_LIMIT) {
        throw new ChainError(
          `settlement reference index is full (${AUD_SETTLEMENT_REFERENCE_INDEX_LIMIT} entries); cannot record a new settlement`,
          "settlement_reference_index_full",
        );
      }
      const nextState: AudLiquidityState = {
        version: 1,
        audCents: this.audCents.toString(),
        placements: this.placements,
        feeCollectedCents: nextCollected.toString(),
        feeNightowlCents: nextNightowl.toString(),
        feeLoveriverCents: nextLoveriver.toString(),
        feeSettlements: nextSettlements,
        feeSettlementRecords: nextRecords.map(copySettlement),
        feeSettlementReferences: nextReferences.map(copyReferenceRecord),
      };
      await this.persist?.(nextState);
      this.feeCollectedCents = nextCollected;
      this.feeNightowlCents = nextNightowl;
      this.feeLoveriverCents = nextLoveriver;
      this.feeSettlements = nextSettlements;
      this.feeSettlementRecords = nextRecords;
      this.feeSettlementReferences = nextReferences;
      const feesCollected = this.feesCollected();
      return {
        settlement: copySettlement(settlement),
        duplicate: false,
        feesCollected,
        summary: this.summary(),
      };
    };
    const result = this.queue.then(run, run);
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /**
   * Build an assessment-only quote for a currency move. It reports liquidity
   * and fee but never moves funds or changes ledger state.
   */
  quoteMove(fromInput: unknown, toInput: unknown, tradeCentsInput: unknown): AudCurrencyMoveQuote {
    const from = parseAssetSymbol(fromInput, "from");
    const to = parseAssetSymbol(toInput, "to");
    const tradeCents = parseAudCents(tradeCentsInput);
    const liquidityUnits = this.audCents * AUD_LIQUIDITY_UNITS_PER_CENT;
    const fee = assessAudTradeFee(from, tradeCents);
    return {
      quote: true,
      assessmentOnly: true,
      settled: false,
      from,
      to,
      tradeCents: tradeCents.toString(),
      basis: liquidityUnits > 0n ? "liquidity-and-fee" : "fee-only",
      requiresLiquidity: false,
      requiresFee: true,
      liquidityUnitsAvailable: liquidityUnits.toString(),
      fee,
    };
  }
}

/** Open the persistent ledger in a node data directory. */
export async function openAudLiquidityLedger(dataDir: string): Promise<AudLiquidityLedger> {
  const path = join(dataDir, AUD_STATE_FILE);
  let state: AudLiquidityState = emptyState();
  try {
    const text = await readFile(path, "utf8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new ChainError("AUD liquidity state is not valid JSON", "bad_liquidity_state");
    }
    state = parseState(parsed);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      if (error instanceof ChainError) throw error;
      throw new ChainError("AUD liquidity state is unreadable", "bad_liquidity_state");
    }
  }

  const persist: Persist = async (next) => {
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    const temporary = join(dataDir, `.aud-liquidity-${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
      await rename(temporary, path);
    } catch {
      await rm(temporary, { force: true });
      throw new ChainError("could not save AUD liquidity state", "liquidity_store_failed");
    }
  };
  return new AudLiquidityLedger(state, persist);
}
