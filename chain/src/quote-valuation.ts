/**
 * AUD valuation of a quote's input and output.
 *
 * A configured venue's own AUD price is preferred. When the book has no fresh
 * price for a token that LI.FI priced in USD, the disclosed USDT/AUD (or
 * USDC/AUD) bridge converts it, and the basis names the source that was used.
 */

import { bestAsk, bestBid, fromSmallestUnits } from "./fiat.ts";
import type { FiatPrice, FiatPriceBook, FiatRules } from "./fiat.ts";

/** Where a displayed AUD value came from: a venue name, "aud", or "lifi-usd". */
export type ValueBasis = string;

export interface AudValue {
  value: number;
  source: string;
}

export interface Valuation {
  value: number | null;
  basis: ValueBasis | null;
}

/**
 * Value `units` at the book's best bid for a sale, or at the last trade of the
 * venue with the cheapest ask for a purchase. Null when no fresh price answers.
 */
export function audValue(
  book: FiatPriceBook,
  code: string,
  units: bigint,
  decimals: number,
  side: "bid" | "last",
  rules: FiatRules,
  now: number,
): AudValue | null {
  const price = side === "bid"
    ? bestBid(book, code, rules, now)
    : bestAsk(book, code, rules, now);
  if (!price) return null;
  const unit = side === "bid" ? price.bid : price.last > 0 ? price.last : price.ask;
  return { value: fromSmallestUnits(units, decimals) * unit, source: price.source };
}

export interface UsdBridge {
  code: "usdt" | "usdc";
  price: FiatPrice;
}

/**
 * The configured book's USDT/AUD price is the disclosed USD->AUD bridge for a
 * token no venue lists. Its USDC/AUD line is the fallback when USDT has no
 * usable bid. Valuation and provenance both use this selector, so they cannot
 * name different bridges.
 */
export function usdBridge(book: FiatPriceBook, rules: FiatRules, now: number): UsdBridge | null {
  const usdt = bestBid(book, "usdt", rules, now);
  if (usdt) return { code: "usdt", price: usdt };
  const usdc = bestBid(book, "usdc", rules, now);
  if (usdc) return { code: "usdc", price: usdc };
  return null;
}

function usdToAud(book: FiatPriceBook, rules: FiatRules, now: number): number | null {
  const bridge = usdBridge(book, rules, now);
  if (!bridge) return null;
  return bridge.price.last > 0 ? bridge.price.last : bridge.price.ask;
}

/** Value in AUD from the book, or from LI.FI's USD price through the FX bridge. */
export function valued(
  book: FiatPriceBook,
  code: string,
  units: bigint,
  decimals: number,
  usdPrice: number | null,
  side: "bid" | "last",
  rules: FiatRules,
  now: number,
): Valuation {
  const bookValue = audValue(book, code, units, decimals, side, rules, now);
  if (bookValue !== null) return { value: bookValue.value, basis: bookValue.source };
  if (usdPrice === null) return { value: null, basis: null };
  const fx = usdToAud(book, rules, now);
  if (fx === null) return { value: null, basis: null };
  return {
    value: fromSmallestUnits(units, decimals) * usdPrice * fx,
    basis: "lifi-usd",
  };
}
