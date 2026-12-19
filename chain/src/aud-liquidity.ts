/**
 * External AUD backing and trade liquidity.
 *
 * AUD is not issued by this chain. A placement records external AUD held in
 * reserve: one AUD is backed 1:1 by one Australian dollar, and each AUD adds
 * 2,000,000,000 liquidity units for currency trades. The backing and liquidity
 * come only from a placement; no chain transaction mints AUD.
 *
 * Move quotes are assessment-only: they estimate the fee and report liquidity,
 * but never move funds, settle a trade, or change the ledger. Liquidity is a
 * capacity signal, not a gate.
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
export const AUD_MOVE_QUOTE_POLICY = "fee-only-when-liquidity-absent" as const;

export interface AudLiquidityState {
  version: 1;
  audCents: string;
  placements: number;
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

type Persist = (state: AudLiquidityState) => Promise<void>;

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
  return { version: 1, audCents: state.audCents, placements: state.placements };
}

export class AudLiquidityLedger {
  private audCents: bigint;
  private placements: number;
  private readonly persist?: Persist;
  private queue: Promise<void> = Promise.resolve();

  constructor(initial: AudLiquidityState = { version: 1, audCents: "0", placements: 0 }, persist?: Persist) {
    const state = parseState(initial);
    this.audCents = BigInt(state.audCents);
    this.placements = state.placements;
    this.persist = persist;
  }

  get state(): AudLiquidityState {
    return { version: 1, audCents: this.audCents.toString(), placements: this.placements };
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

  /** Record an external AUD placement. The write persists before state changes. */
  async place(input: bigint | string | number): Promise<{ placement: AudPlacement; summary: AudLiquiditySummary }> {
    const add = parseAudCents(input);
    const run = async (): Promise<{ placement: AudPlacement; summary: AudLiquiditySummary }> => {
      const nextCents = this.audCents + add;
      const nextState: AudLiquidityState = {
        version: 1,
        audCents: nextCents.toString(),
        placements: this.placements + 1,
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
  let state: AudLiquidityState = { version: 1, audCents: "0", placements: 0 };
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
