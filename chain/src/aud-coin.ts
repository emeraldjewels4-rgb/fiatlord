/**
 * Read-only XE.com valuation of external AUD into USDC.
 *
 * This route stays quote-only. It does not support real USDC redemption.
 * AUD stays external: this module never issues, mints, custodies or moves AUD
 * or USDC. It reads XE.com's Currency Data API mid-market rate for AUD/USDC,
 * applies an optional integer inflation correction, and converts AUD cents to
 * exact 6-decimal USDC micro-units with floor rounding.
 */

import { parseAudCents } from "./aud-liquidity.ts";
import { ChainError, errorMessage } from "./errors.ts";
import type { FetchLike } from "./fetch.ts";
import { jsonObject } from "./fetch.ts";

export const DEFAULT_XE_API_URL = "https://xecdapi.xe.com/v1/convert_from";
export const USDC_DECIMALS = 6;
export const USDC_UNIT = 1_000_000n;
export const INFLATION_BPS_SCALE = 10_000n;
export const MAX_AUD_INFLATION_BPS = 100_000;

export interface XeAudValuationOptions {
  /** XE Currency Data API key. Used as a Bearer token, or Basic with accountId. */
  apiKey?: string;
  /** Optional XE account id for legacy Basic authentication. */
  accountId?: string;
  /** Default: `https://xecdapi.xe.com/v1/convert_from`. */
  apiUrl?: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  now?: () => number;
  /** Temporary cache window for the XE mid rate; default 60 seconds. */
  cacheTtlMs?: number;
}

export interface XeAudCoinQuote {
  ok: true;
  asset: "AUD";
  external: true;
  issued: false;
  backing: "1:1";
  audCents: string;
  aud: string;
  inflationBps: number;
  inflationCorrection: {
    formula: "rate * 10000 / (10000 + inflationBps)";
    scale: string;
  };
  xe: {
    source: "xe.com";
    pair: "AUD/USDC";
    rate: string;
    asOf: string;
    fetchedAt: string;
  };
  inflationAdjustedRate: string;
  quoteOnly: true;
  redemption: {
    supported: false;
    reason: string;
  };
  usdc: {
    asset: "USDC";
    decimals: 6;
    units: string;
    amount: string;
    rounding: "floor";
    settlement: "quote-only";
  };
  note: string;
}

export interface AudCoinValuation {
  configured: boolean;
  status(): { configured: boolean; source: "xe.com"; pair: "AUD/USDC"; url: string };
  quote(audCents: bigint | string | number, inflationBps?: number, signal?: AbortSignal): Promise<XeAudCoinQuote>;
}

function splitWholeFraction(text: string): { whole: string; fraction: string } | null {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(text);
  if (!match) return null;
  return { whole: match[1]!, fraction: match[2] ?? "" };
}

function decimalFraction(value: unknown): { numerator: bigint; denominator: bigint; text: string } | null {
  const text = typeof value === "number" ? String(value) : typeof value === "string" ? value.trim() : "";
  const parts = splitWholeFraction(text);
  if (!parts) return null;
  const denominator = 10n ** BigInt(parts.fraction.length);
  const numerator = BigInt(parts.whole) * denominator + BigInt(parts.fraction || "0");
  if (numerator <= 0n) return null;
  return { numerator, denominator, text };
}

function formatFixed(units: bigint, decimals: number): string {
  const divisor = 10n ** BigInt(decimals);
  const whole = units / divisor;
  const fraction = (units % divisor).toString().padStart(decimals, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

function formatAudCents(cents: bigint): string {
  const whole = cents / 100n;
  const fraction = (cents % 100n).toString().padStart(2, "0");
  return `${whole}.${fraction}`;
}

function floorDecimal(numerator: bigint, denominator: bigint, places: number): string {
  return formatFixed((numerator * 10n ** BigInt(places)) / denominator, places);
}

/** Parse a non-negative integer inflation rate in basis points. */
export function parseAudInflationBps(value: unknown): number {
  if (typeof value === "number") {
    if (!Number.isInteger(value) || value < 0 || value > MAX_AUD_INFLATION_BPS) {
      throw new ChainError(
        `inflationBps must be an integer from 0 to ${MAX_AUD_INFLATION_BPS}`,
        "bad_request",
      );
    }
    return value;
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    if (!Number.isSafeInteger(parsed) || parsed > MAX_AUD_INFLATION_BPS) {
      throw new ChainError(
        `inflationBps must be an integer from 0 to ${MAX_AUD_INFLATION_BPS}`,
        "bad_request",
      );
    }
    return parsed;
  }
  throw new ChainError(
    `inflationBps must be an integer from 0 to ${MAX_AUD_INFLATION_BPS}`,
    "bad_request",
  );
}

export class XeAudValuationClient implements AudCoinValuation {
  private readonly apiKey: string;
  private readonly accountId: string;
  private readonly apiUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly cacheTtlMs: number;
  private cached: { at: number; rate: { mid: string; asOf: string } } | null = null;

  constructor(options: XeAudValuationOptions = {}) {
    this.apiKey = options.apiKey?.trim() ?? "";
    this.accountId = options.accountId?.trim() ?? "";
    this.apiUrl = options.apiUrl?.trim() || DEFAULT_XE_API_URL;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 8_000;
    this.now = options.now ?? Date.now;
    this.cacheTtlMs = options.cacheTtlMs ?? 60_000;
  }

  get configured(): boolean {
    return this.apiKey.length > 0;
  }

  status(): { configured: boolean; source: "xe.com"; pair: "AUD/USDC"; url: string } {
    return {
      configured: this.configured,
      source: "xe.com",
      pair: "AUD/USDC",
      url: this.apiUrl,
    };
  }

  private authHeader(): string | null {
    if (!this.configured) return null;
    if (this.accountId.length > 0) {
      return `Basic ${Buffer.from(`${this.accountId}:${this.apiKey}`, "utf8").toString("base64")}`;
    }
    return `Bearer ${this.apiKey}`;
  }

  private async loadRate(signal?: AbortSignal): Promise<{ mid: string; asOf: string }> {
    if (!this.configured) {
      throw new ChainError("XE currency feed is not configured; set XE_API_KEY", "xe_not_configured");
    }
    const now = this.now();
    if (this.cached && now - this.cached.at >= 0 && now - this.cached.at < this.cacheTtlMs) {
      return this.cached.rate;
    }

    const url = new URL(this.apiUrl);
    url.searchParams.set("from", "AUD");
    url.searchParams.set("to", "USDC");
    url.searchParams.set("amount", "1");
    url.searchParams.set("crypto", "true");

    const timeout = AbortSignal.timeout(this.timeoutMs);
    const combined = signal ? AbortSignal.any([timeout, signal]) : timeout;
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        headers: {
          accept: "application/json",
          authorization: this.authHeader()!,
        },
        signal: combined,
      });
    } catch (error) {
      throw new ChainError(`XE currency feed is unreachable: ${errorMessage(error)}`, "xe_unavailable");
    }

    if (!response.ok) {
      const code = response.status === 401 || response.status === 403 ? "xe_auth_failed" : "xe_unavailable";
      throw new ChainError(`XE currency feed returned HTTP ${response.status}`, code);
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch (error) {
      throw new ChainError(`XE currency feed is not valid JSON: ${errorMessage(error)}`, "xe_unavailable");
    }
    const object = jsonObject(body);
    const to = object?.to;
    const rows = Array.isArray(to) ? to : [];
    const usdcRow = rows
      .map((row) => jsonObject(row))
      .find((row) => typeof row?.quotecurrency === "string" && row.quotecurrency.toUpperCase() === "USDC");
    const mid = decimalFraction(usdcRow?.mid);
    if (!object || (typeof object.from === "string" && object.from.toUpperCase() !== "AUD") || !mid) {
      throw new ChainError("XE currency feed returned no usable AUD/USDC mid rate", "xe_unavailable");
    }
    const fetchedAt = new Date(now).toISOString();
    const asOf = typeof object.timestamp === "string" && object.timestamp.length > 0 ? object.timestamp : fetchedAt;
    const rate = { mid: mid.text, asOf };
    this.cached = { at: now, rate };
    return rate;
  }

  async quote(
    audCentsInput: bigint | string | number,
    inflationBpsInput: unknown = 0,
    signal?: AbortSignal,
  ): Promise<XeAudCoinQuote> {
    const audCents = parseAudCents(audCentsInput);
    const inflationBps = parseAudInflationBps(inflationBpsInput);
    const rate = await this.loadRate(signal);
    const mid = decimalFraction(rate.mid);
    if (!mid) throw new ChainError("XE currency feed returned no usable AUD/USDC mid rate", "xe_unavailable");

    const inflationDivisor = INFLATION_BPS_SCALE + BigInt(inflationBps);
    const adjustedNumerator = mid.numerator * INFLATION_BPS_SCALE;
    const adjustedDenominator = mid.denominator * inflationDivisor;
    // AUD cents / 100 * adjustedRate * 1,000,000 USDC micro-units = cents * rate * 10,000.
    const usdcUnits = (audCents * adjustedNumerator * 10_000n) / adjustedDenominator;
    const fetchedAt = new Date(this.now()).toISOString();

    return {
      ok: true,
      asset: "AUD",
      external: true,
      issued: false,
      backing: "1:1",
      audCents: audCents.toString(),
      aud: formatAudCents(audCents),
      inflationBps,
      inflationCorrection: {
        formula: "rate * 10000 / (10000 + inflationBps)",
        scale: INFLATION_BPS_SCALE.toString(),
      },
      xe: {
        source: "xe.com",
        pair: "AUD/USDC",
        rate: floorDecimal(mid.numerator, mid.denominator, 12),
        asOf: rate.asOf,
        fetchedAt,
      },
      inflationAdjustedRate: floorDecimal(adjustedNumerator, adjustedDenominator, 12),
      quoteOnly: true,
      redemption: {
        supported: false,
        reason: "AUD stays external; this route only values AUD and does not redeem it for USDC.",
      },
      usdc: {
        asset: "USDC",
        decimals: USDC_DECIMALS,
        units: usdcUnits.toString(),
        amount: formatFixed(usdcUnits, USDC_DECIMALS),
        rounding: "floor",
        settlement: "quote-only",
      },
      note: "Read-only valuation. AUD stays external; this quote does not issue AUD, redeem AUD, custody funds or send USDC.",
    };
  }
}

export function createXeAudValuationClient(
  env: NodeJS.ProcessEnv = process.env,
  options: Omit<XeAudValuationOptions, "apiKey" | "accountId" | "apiUrl"> = {},
): XeAudValuationClient {
  return new XeAudValuationClient({
    ...options,
    apiKey: env.XE_API_KEY,
    accountId: env.XE_ACCOUNT_ID,
    apiUrl: env.XE_API_URL,
  });
}
