/**
 * Provenance for a successful quote: which venues actually priced the pair.
 *
 * A source is named only when it supplied a fresh two-sided price for a side
 * the answer used. When LI.FI's USD price valued a token the book does not
 * list, the USDT/AUD (or USDC/AUD) bridge that performed the conversion is
 * named too, and only if it is fresh.
 */

import { AUD, isFresh, isUsablePrice } from "./fiat.ts";
import type { FiatPrice, FiatPriceBook, FiatRules } from "./fiat.ts";
import { usdBridge } from "./quote-valuation.ts";
import type { ValueBasis } from "./quote-valuation.ts";

/** A kept quote's source, plus the bases its AUD values were computed from. */
export interface SourcedQuote {
  source: string;
  valueInBasis: ValueBasis | null;
  valueOutBasis: ValueBasis | null;
}

export interface QuoteProvenanceOptions {
  book: FiatPriceBook | null;
  rules: FiatRules;
  now: number;
  fromCode: string;
  toCode: string;
  quotes: readonly SourcedQuote[];
}

export function quotePriceSources(options: QuoteProvenanceOptions): string[] {
  const { book, rules, now, fromCode, toCode, quotes } = options;
  if (!book) return [];

  const usablePrice = (price: FiatPrice): boolean =>
    isFresh(price, now, rules.maxAgeMs) && isUsablePrice(price);

  const valueCodes = new Set<string>();
  if (fromCode !== AUD) valueCodes.add(fromCode);
  if (toCode !== AUD) valueCodes.add(toCode);
  // A bridge is provenance only when a kept quote's own valuation used it.
  // Reading the recorded basis, rather than re-deriving whether we would use
  // the bridge today, keeps the name tied to the valuation that actually ran.
  const usedBridge = quotes.some(
    (quote) =>
      quote.source === "lifi" &&
      (quote.valueInBasis === "lifi-usd" || quote.valueOutBasis === "lifi-usd"),
  );
  if (usedBridge) {
    const bridge = usdBridge(book, rules, now);
    if (bridge) valueCodes.add(bridge.code);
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
