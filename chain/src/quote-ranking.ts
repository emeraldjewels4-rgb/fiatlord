/**
 * Ranking for the quote desk.
 *
 * The biggest output wins regardless of source; an executable route beats a
 * reference when outputs are equal. The sort is stable, so otherwise-equal
 * quotes keep the order the desk built them in.
 */

export interface RankableQuote {
  amountOut: string;
  executable: boolean;
}

export interface RankedQuotes<T extends RankableQuote> {
  ranked: T[];
  best: T;
  bestExecutable: T | null;
}

/** Rank a non-empty list of quotes; the caller guarantees at least one. */
export function rankQuotes<T extends RankableQuote>(quotes: readonly T[]): RankedQuotes<T> {
  const ranked = [...quotes].sort((left, right) => {
    const difference = BigInt(right.amountOut) - BigInt(left.amountOut);
    if (difference !== 0n) return difference > 0n ? 1 : -1;
    return Number(right.executable) - Number(left.executable);
  });
  return {
    ranked,
    best: ranked[0]!,
    bestExecutable: ranked.find((quote) => quote.executable) ?? null,
  };
}
