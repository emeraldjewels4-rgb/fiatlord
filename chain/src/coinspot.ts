/**
 * CoinSpot's public ticker, normalised into AUD prices.
 *
 * This adapter is used by any `fiat.venues` entry with kind "coinspot". Every
 * quoted code is an AUD pair, with a bid and an ask, so it can price BTC and
 * the coins the exchange lists without a second FX lookup. A code without both
 * a bid and an ask is dropped rather than guessed at.
 */

import { ChainError } from "./errors.ts";
import type { FiatPriceBook } from "./fiat.ts";
import { fetchJson, jsonObject, positiveNumber } from "./fetch.ts";
import type { FetchLike } from "./fetch.ts";

export interface CoinSpotOptions {
  url: string;
  /** Label written into the merged book; defaults to coinspot */
  source?: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  now?: () => number;
  signal?: AbortSignal;
}

export async function fetchCoinSpotPrices(options: CoinSpotOptions): Promise<FiatPriceBook> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;

  const body = await fetchJson(fetchImpl, options.url, {
    timeoutMs: options.timeoutMs ?? 6_000,
    signal: options.signal,
  });
  const root = jsonObject(body);
  if (!root || root.status !== "ok") {
    throw new ChainError("price feed answered without status ok", "prices_unavailable");
  }
  const prices = jsonObject(root.prices);
  if (!prices) {
    throw new ChainError("price feed carried no prices object", "prices_unavailable");
  }

  const asOf = now();
  const book: FiatPriceBook = new Map();
  for (const [rawCode, rawQuote] of Object.entries(prices)) {
    const code = rawCode.trim().toLowerCase();
    if (code.length === 0) continue;
    // CoinSpot symbolizes non-AUD markets with an underscore (btc_usdt).
    // Those prices are not AUD and must not enter the AUD book.
    if (code.includes("_")) continue;

    const quote = jsonObject(rawQuote);
    if (!quote) continue;

    const bid = positiveNumber(quote.bid);
    const ask = positiveNumber(quote.ask);
    // A one-sided entry is not a tradeable price. Filling the missing side
    // from the last trade would let a stale or halted market beat a real bid.
    if (bid === null || ask === null || ask < bid) continue;
    const last = positiveNumber(quote.last) ?? (bid + ask) / 2;

    book.set(code, [
      {
        bid,
        ask,
        last,
        source: options.source ?? "coinspot",
        asOf,
      },
    ]);
  }

  if (book.size === 0) {
    throw new ChainError("price feed carried no usable quotes", "prices_unavailable");
  }
  return book;
}
