/**
 * Fiat rules for swap quotes.
 *
 * The rules are deliberately small: AUD is the base, a sell is priced at the
 * bid and a buy at the ask, the desk keeps a fixed spread, and a price is only
 * usable while it is two-sided and fresh. When several sources quote the same
 * asset the best one wins - the highest bid for a sale and the lowest ask for a
 * purchase - so a quote is never taken from a worse source just because it
 * answered first. No price is averaged or invented: an asset without a usable
 * quote is reported as unquoted.
 */

export const AUD = "aud";
/** The chain value that marks AUD itself; it never goes to an aggregator. */
export const FIAT_CHAIN = "fiat";
export const DEFAULT_SPREAD_BPS = 50;
export const DEFAULT_MAX_AGE_MS = 120_000;
/** A source more than 10% from the median is treated as a bad print. */
export const DEFAULT_MAX_SOURCE_DEVIATION_BPS = 1_000;

export interface FiatPrice {
  bid: number;
  ask: number;
  last: number;
  source: string;
  asOf: number;
}

/** Several sources can quote one code; each entry keeps its own timestamp. */
export type FiatPriceBook = Map<string, FiatPrice[]>;

export interface FiatRules {
  base: "AUD";
  spreadBps: number;
  maxAgeMs: number;
  /** 0 disables the cross-venue outlier guard. */
  maxSourceDeviationBps?: number;
}

export function defaultFiatRules(): FiatRules {
  return {
    base: "AUD",
    spreadBps: DEFAULT_SPREAD_BPS,
    maxAgeMs: DEFAULT_MAX_AGE_MS,
    maxSourceDeviationBps: DEFAULT_MAX_SOURCE_DEVIATION_BPS,
  };
}

export interface FiatLeg {
  code: string;
  amount: number;
  price: number;
  source: string;
  asOf: number;
}

export interface FiatSwapQuote {
  source: "fiat";
  from: FiatLeg;
  to: FiatLeg;
  amountIn: number;
  amountOut: number;
  spreadBps: number;
  asOf: number;
}

export interface FiatSwapInput {
  from: string;
  to: string;
  /** human units of `from` (AUD for the fiat side) */
  amount: number;
  book: FiatPriceBook;
  rules: FiatRules;
  now: number;
}

export function isFresh(price: FiatPrice, now: number, maxAgeMs: number): boolean {
  if (!Number.isFinite(price.asOf)) return false;
  const age = now - price.asOf;
  // A source's clock can be a few seconds ahead of ours; a timestamp slightly
  // in the future is still this quote, not a stale one.
  return age >= -5_000 && age <= maxAgeMs;
}

/** A price that can be quoted: finite, positive, two-sided and not crossed. */
export function isUsablePrice(price: FiatPrice): boolean {
  return (
    Number.isFinite(price.bid) &&
    Number.isFinite(price.ask) &&
    price.bid > 0 &&
    price.ask > 0 &&
    price.ask >= price.bid
  );
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[middle]!
    : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/**
 * The fresh, two-sided prices that survive the cross-venue sanity check.
 * Three or more quotes are required before an outlier can be identified; with
 * two quotes there is no independent median to compare against.
 */
function splitPrices(
  book: FiatPriceBook,
  code: string,
  rules: FiatRules,
  now: number,
): { kept: FiatPrice[]; outliers: { price: FiatPrice; deviationBps: number }[] } {
  const fresh = (book.get(code.toLowerCase()) ?? []).filter(
    (price) => isUsablePrice(price) && isFresh(price, now, rules.maxAgeMs),
  );
  const deviationBps = rules.maxSourceDeviationBps ?? DEFAULT_MAX_SOURCE_DEVIATION_BPS;
  if (fresh.length < 3 || deviationBps <= 0) return { kept: fresh, outliers: [] };

  const bidMedian = median(fresh.map((price) => price.bid));
  const askMedian = median(fresh.map((price) => price.ask));
  const limit = deviationBps / 10_000;
  const kept: FiatPrice[] = [];
  const outliers: { price: FiatPrice; deviationBps: number }[] = [];
  for (const price of fresh) {
    const bidDeviation = Math.abs(price.bid - bidMedian) / bidMedian;
    const askDeviation = Math.abs(price.ask - askMedian) / askMedian;
    // A bad print usually moves both sides; one wildly wrong side is enough to
    // distrust the venue's whole row.
    if (bidDeviation <= limit && askDeviation <= limit) {
      kept.push(price);
    } else {
      outliers.push({ price, deviationBps: Math.round(Math.max(bidDeviation, askDeviation) * 10_000) });
    }
  }
  return { kept, outliers };
}

/** The fresh, two-sided prices that survive the cross-venue sanity check. */
export function usablePrices(
  book: FiatPriceBook,
  code: string,
  rules: FiatRules,
  now: number,
): FiatPrice[] {
  return splitPrices(book, code, rules, now).kept;
}

/** Name every fresh print the cross-venue guard skipped, so it is not silent. */
export function outlierWarnings(
  book: FiatPriceBook,
  code: string,
  rules: FiatRules,
  now: number,
): string[] {
  return splitPrices(book, code, rules, now).outliers.map(
    ({ price, deviationBps }) =>
      `${price.source}: ${code.toUpperCase()} quote is ${deviationBps} bps from the cross-venue median; ignored`,
  );
}

/** The strongest buyer: a sale is never priced below the best available bid. */
export function bestBid(
  book: FiatPriceBook,
  code: string,
  rules: FiatRules,
  now: number,
): FiatPrice | null {
  let best: FiatPrice | null = null;
  for (const price of usablePrices(book, code, rules, now)) {
    if (best === null || price.bid > best.bid) best = price;
  }
  return best;
}

/** The cheapest seller: a purchase is never priced above the best available ask. */
export function bestAsk(
  book: FiatPriceBook,
  code: string,
  rules: FiatRules,
  now: number,
): FiatPrice | null {
  let best: FiatPrice | null = null;
  for (const price of usablePrices(book, code, rules, now)) {
    if (best === null || price.ask < best.ask) best = price;
  }
  return best;
}

export function applySpread(amount: number, spreadBps: number): number {
  if (!Number.isFinite(amount) || amount <= 0) return 0;
  if (!Number.isInteger(spreadBps) || spreadBps < 0 || spreadBps >= 10_000) return amount;
  return amount * (1 - spreadBps / 10_000);
}

/** The same rule on an integer amount, floored so a quote never claims a unit it cannot pay. */
export function applySpreadUnits(amount: bigint, spreadBps: number): bigint {
  if (amount <= 0n) return 0n;
  if (!Number.isInteger(spreadBps) || spreadBps < 0 || spreadBps >= 10_000) {
    throw new RangeError("spreadBps must be an integer from 0 to 9999");
  }
  const bps = BigInt(spreadBps);
  return (amount * (10_000n - bps)) / 10_000n;
}

export function fromSmallestUnits(value: bigint, decimals: number): number {
  if (value <= 0n || !Number.isInteger(decimals) || decimals < 0) return 0;
  return Number(value) / 10 ** decimals;
}

/**
 * Fiat amounts are display-level, so this conversion is deliberately floored
 * and lossy above Number.MAX_SAFE_INTEGER: it is used for a fiat reference
 * quote, never for signing an on-chain transaction (the aggregator's exact
 * integer amount is used there).
 */
export function toSmallestUnits(amount: number, decimals: number): bigint {
  if (!Number.isFinite(amount) || amount <= 0 || !Number.isInteger(decimals) || decimals < 0) {
    return 0n;
  }
  const factor = 10 ** decimals;
  if (!Number.isFinite(factor)) return 0n;
  return BigInt(Math.floor(amount * factor));
}

/**
 * Cross-rate one asset into another through AUD under the rules above. Returns
 * null when either leg has no fresh two-sided price; the caller decides whether
 * another source can still answer.
 */
export function quoteFiatSwap(input: FiatSwapInput): FiatSwapQuote | null {
  const from = input.from.toLowerCase();
  const to = input.to.toLowerCase();
  if (!Number.isFinite(input.amount) || input.amount <= 0) return null;
  if (from === to) return null;

  const audLeg = (amount: number): FiatLeg => ({
    code: AUD,
    amount,
    price: 1,
    source: "aud",
    asOf: input.now,
  });

  if (from === AUD) {
    const buy = bestAsk(input.book, to, input.rules, input.now);
    if (!buy) return null;
    const amountOut = applySpread(input.amount / buy.ask, input.rules.spreadBps);
    if (!(amountOut > 0)) return null;
    return {
      source: "fiat",
      from: audLeg(input.amount),
      to: { code: to, amount: amountOut, price: buy.ask, source: buy.source, asOf: buy.asOf },
      amountIn: input.amount,
      amountOut,
      spreadBps: input.rules.spreadBps,
      asOf: input.now,
    };
  }

  const sell = bestBid(input.book, from, input.rules, input.now);
  if (!sell) return null;
  const audAmount = input.amount * sell.bid;
  const fromLeg: FiatLeg = {
    code: from,
    amount: input.amount,
    price: sell.bid,
    source: sell.source,
    asOf: sell.asOf,
  };

  if (to === AUD) {
    const amountOut = applySpread(audAmount, input.rules.spreadBps);
    if (!(amountOut > 0)) return null;
    return {
      source: "fiat",
      from: fromLeg,
      to: audLeg(amountOut),
      amountIn: input.amount,
      amountOut,
      spreadBps: input.rules.spreadBps,
      asOf: input.now,
    };
  }

  const buy = bestAsk(input.book, to, input.rules, input.now);
  if (!buy) return null;
  const amountOut = applySpread(audAmount / buy.ask, input.rules.spreadBps);
  if (!(amountOut > 0)) return null;
  return {
    source: "fiat",
    from: fromLeg,
    to: { code: to, amount: amountOut, price: buy.ask, source: buy.source, asOf: buy.asOf },
    amountIn: input.amount,
    amountOut,
    spreadBps: input.rules.spreadBps,
    asOf: input.now,
  };
}
