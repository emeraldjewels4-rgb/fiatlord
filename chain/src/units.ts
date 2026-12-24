/** Amounts are integer units of 10^-8 NIGHTOWL, kept as bigint everywhere inside the node. */

import { ChainError } from "./errors.ts";

export const DECIMALS = 8;
export const UNIT = 10n ** BigInt(DECIMALS);

const DECIMAL_PATTERN = /^(\d+)(?:\.(\d{0,8}))?$/;
const INTEGER_PATTERN = /^(0|[1-9]\d*)$/;

/** "1.5" -> 150000000n. Rejects more precision than the chain can represent. */
export function parseAmount(text: string): bigint {
  const trimmed = text.trim();
  const match = DECIMAL_PATTERN.exec(trimmed);
  if (!match) {
    throw new ChainError(`invalid amount ${JSON.stringify(text)}`, "bad_amount");
  }
  const whole = BigInt(match[1]!);
  const fraction = (match[2] ?? "").padEnd(DECIMALS, "0");
  return whole * UNIT + BigInt(fraction || "0");
}

/** 150000000n -> "1.5". Trailing zeros are not printed. */
export function formatAmount(units: bigint): string {
  const negative = units < 0n;
  const absolute = negative ? -units : units;
  const whole = absolute / UNIT;
  const fraction = (absolute % UNIT).toString().padStart(DECIMALS, "0").replace(/0+$/, "");
  const body = fraction.length > 0 ? `${whole}.${fraction}` : `${whole}`;
  return negative ? `-${body}` : body;
}

/** Wire amounts are unsigned decimal strings with no leading zeros. */
export function isUnitString(value: unknown): value is string {
  return typeof value === "string" && INTEGER_PATTERN.test(value);
}

export function parseUnits(value: string): bigint {
  if (!isUnitString(value)) {
    throw new ChainError(`invalid unit amount ${JSON.stringify(value)}`, "bad_amount");
  }
  return BigInt(value);
}

const FRACTION_DIGITS = 18;

/** Parse a decimal text into base units of a coin with `decimals` places. */
export function parseCoinAmount(text: string, decimals: number): bigint {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > FRACTION_DIGITS) {
    throw new ChainError(`invalid decimals ${JSON.stringify(decimals)}`, "bad_amount");
  }
  const trimmed = text.trim();
  const pattern = decimals === 0 ? /^(\d+)$/ : new RegExp(`^(\\d+)(?:\\.(\\d{0,${decimals}}))?$`);
  const match = pattern.exec(trimmed);
  if (!match) {
    throw new ChainError(`invalid amount ${JSON.stringify(text)}`, "bad_amount");
  }
  const unit = 10n ** BigInt(decimals);
  const whole = BigInt(match[1]!);
  const fraction = (match[2] ?? "").padEnd(decimals, "0");
  return whole * unit + BigInt(fraction || "0");
}

/** Format base units of a coin with `decimals` places. Trailing zeros are not printed. */
export function formatCoinAmount(units: bigint, decimals: number): string {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > FRACTION_DIGITS) {
    throw new ChainError(`invalid decimals ${JSON.stringify(decimals)}`, "bad_amount");
  }
  if (decimals === 0) return units.toString();
  const negative = units < 0n;
  const absolute = negative ? -units : units;
  const unit = 10n ** BigInt(decimals);
  const whole = absolute / unit;
  const fraction = (absolute % unit).toString().padStart(decimals, "0").replace(/0+$/, "");
  const body = fraction.length > 0 ? `${whole}.${fraction}` : `${whole}`;
  return negative ? `-${body}` : body;
}
