/**
 * Provenance for a successful quote: which venues actually priced the pair.
 *
 * A source is named only when it supplied a fresh two-sided price for a side
 * the answer used. When LI.FI's USD price valued a token the book does not
 * list, the USDT/AUD (or USDC/AUD) bridge that performed the conversion is
 * named too, and only if it is fresh.
 */

import { AUD, isFresh } from "./fiat.ts";
import type { FiatPrice, FiatPriceBook, FiatRules } from "./fiat.ts";
import type { AggregatorQuote } from "./lifi.ts";

export interface SourcedQuote {
  source: string;
}

export interface QuoteProvenanceOptions {
  book: FiatPriceBook | null;
  rules: FiatRules;
  now: number;
  fromCode: string;
  toCode: string;
  quotes: readonly SourcedQuote[];
  aggregatorQuote: AggregatorQuote | null;
}

export function quotePriceSources(options: QuoteProvenanceOptions): string[] {
  const { book, rules, now, fromCode, toCode, quotes, aggregatorQuote } = options;
  if (!book) return [];

  const usablePrice = (price: FiatPrice): boolean =>
    isFresh(price, now, rules.maxAgeMs) && price.bid > 0 && price.ask >= price.bid;
  const hasFresh = (code: string): boolean => (book.get(code) ?? []).some(usablePrice);

  const valueCodes = new Set<string>();
  if (fromCode !== AUD) valueCodes.add(fromCode);
  if (toCode !== AUD) valueCodes.add(toCode);
  // Only a LI.FI quote that was actually kept can use the USD bridge, and
  // only for a missing side that has a USD price to convert. Otherwise the
  // bridge is provenance for a valuation that never happened.
  const missingWithUsd = (code: string, priceUSD: number | null): boolean =>
    code !== AUD && !hasFresh(code) && priceUSD !== null;
  const usedAggregator = quotes.some((quote) => quote.source === "lifi");
  if (
    usedAggregator &&
    aggregatorQuote !== null &&
    (missingWithUsd(fromCode, aggregatorQuote.fromToken.priceUSD) ||
      missingWithUsd(toCode, aggregatorQuote.toToken.priceUSD))
  ) {
    // usdToAud uses USDT/AUD first, then USDC/AUD; name only the bridge the
    // conversion would actually use, not both.
    if (hasFresh("usdt")) valueCodes.add("usdt");
    else if (hasFresh("usdc")) valueCodes.add("usdc");
  }

  return [
    ...new Set(
      [...valueCodes].flatMap((code) =>
        (book.get(code) ?? [])
          .filter(usablePrice)
          .map((price) => price.source),
      ),
    ),
  ].sort();
}
