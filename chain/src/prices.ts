/**
 * The fiat price book, assembled from every configured venue.
 *
 * The venue list is `fiat.venues`: CoinSpot-, Kraken-, BTC Markets- and
 * Independent Reserve-shaped tickers use their named adapters, and any other
 * JSON ticker can describe its shape with a `mapping`. Each venue is cached and fetched independently, a failure in one
 * never suppresses the others, and the merged book keeps every source so
 * `bestBid`/`bestAsk` can pick the best side.
 */

import type { FiatConfig, FiatVenueConfig } from "./config.ts";
import { configuredFiatVenues } from "./config.ts";
import { fetchBtcMarketsPrices } from "./btcmarkets.ts";
import { fetchCoinSpotPrices } from "./coinspot.ts";
import { ChainError, errorMessage } from "./errors.ts";
import type { FiatPriceBook } from "./fiat.ts";
import type { FetchLike } from "./fetch.ts";
import { fetchGenericPrices } from "./generic-venue.ts";
import { fetchIndependentReservePrices } from "./independentreserve.ts";
import { fetchKrakenPrices } from "./kraken.ts";

export interface FiatPriceResult {
  book: FiatPriceBook;
  /** Venues that failed while another still answered */
  warnings: string[];
}

export type PriceSource = () => Promise<FiatPriceBook | FiatPriceResult>;

/** Combine books without dropping a source's quote for a shared code. */
export function mergePriceBooks(books: readonly FiatPriceBook[]): FiatPriceBook {
  const merged: FiatPriceBook = new Map();
  for (const book of books) {
    for (const [code, prices] of book) {
      const existing = merged.get(code);
      if (existing) existing.push(...prices);
      else merged.set(code, [...prices]);
    }
  }
  return merged;
}

/** Share one fetch across concurrent quotes, and reuse it briefly. */
function cachedSource(
  load: () => Promise<FiatPriceBook>,
  now: () => number,
  ttlMs = 10_000,
): () => Promise<FiatPriceBook> {
  let cached: { at: number; book: FiatPriceBook } | null = null;
  let inflight: Promise<FiatPriceBook> | null = null;

  return async () => {
    const at = now();
    if (cached !== null && at - cached.at >= 0 && at - cached.at < ttlMs) {
      return cached.book;
    }
    if (inflight === null) {
      inflight = load()
        .then((book) => {
          cached = { at: now(), book };
          return book;
        })
        .finally(() => {
          inflight = null;
        });
    }
    return inflight;
  };
}

/** A CoinSpot-shaped public ticker. */
export function coinSpotSource(
  venue: FiatVenueConfig,
  fetchImpl?: FetchLike,
  now: () => number = Date.now,
): () => Promise<FiatPriceBook> {
  return cachedSource(
    () => fetchCoinSpotPrices({ url: venue.url, source: venue.name, fetchImpl, now }),
    now,
  );
}

/** A BTC Markets v3 AUD market list plus bulk tickers. */
export function btcMarketsSource(
  venue: FiatVenueConfig,
  fetchImpl?: FetchLike,
  now: () => number = Date.now,
): () => Promise<FiatPriceBook> {
  return cachedSource(
    () => fetchBtcMarketsPrices({ baseUrl: venue.url, source: venue.name, fetchImpl, now }),
    now,
  );
}

/** Independent Reserve summaries for the venue's configured symbols. */
export function independentReserveSource(
  venue: FiatVenueConfig,
  fetchImpl?: FetchLike,
  now: () => number = Date.now,
): () => Promise<FiatPriceBook> {
  return cachedSource(
    () => fetchIndependentReservePrices({
      baseUrl: venue.url,
      symbols: venue.symbols ?? [],
      source: venue.name,
      fetchImpl,
      now,
    }),
    now,
  );
}

/** A Kraken-shaped public ticker (AssetPairs + Ticker). */
export function krakenSource(
  venue: FiatVenueConfig,
  fetchImpl?: FetchLike,
  now: () => number = Date.now,
): () => Promise<FiatPriceBook> {
  return cachedSource(
    () => fetchKrakenPrices({ baseUrl: venue.url, source: venue.name, fetchImpl, now }),
    now,
  );
}

/** Any JSON ticker with a configured field mapping. */
export function genericSource(
  venue: FiatVenueConfig,
  fetchImpl?: FetchLike,
  now: () => number = Date.now,
): () => Promise<FiatPriceBook> {
  return cachedSource(
    () => fetchGenericPrices({
      source: venue.name,
      url: venue.url,
      mapping: venue.mapping,
      fetchImpl,
      now,
    }),
    now,
  );
}

function sourceFor(
  venue: FiatVenueConfig,
  fetchImpl?: FetchLike,
  now: () => number = Date.now,
): () => Promise<FiatPriceBook> {
  switch (venue.kind) {
    case "coinspot":
      return coinSpotSource(venue, fetchImpl, now);
    case "kraken":
      return krakenSource(venue, fetchImpl, now);
    case "btcmarkets":
      return btcMarketsSource(venue, fetchImpl, now);
    case "independentreserve":
      return independentReserveSource(venue, fetchImpl, now);
    case "generic":
      return genericSource(venue, fetchImpl, now);
  }
}

/**
 * Every configured fiat venue, merged. A single venue failing is not a quote
 * failure: the others still answer, and the result carries a warning naming
 * the failed feed. Only when all of them fail is the book unavailable.
 */
export function fiatPriceSource(
  fiat: FiatConfig,
  fetchImpl?: FetchLike,
  now: () => number = Date.now,
): PriceSource {
  const feeds: { name: string; load: () => Promise<FiatPriceBook> }[] =
    configuredFiatVenues(fiat).map((venue) => ({
      name: venue.name,
      load: sourceFor(venue, fetchImpl, now),
    }));

  return async () => {
    const results = await Promise.allSettled(feeds.map((feed) => feed.load()));
    const books: FiatPriceBook[] = [];
    const errors: string[] = [];

    for (let index = 0; index < results.length; index += 1) {
      const result = results[index]!;
      const feed = feeds[index]!;
      if (result.status === "fulfilled") books.push(result.value);
      else errors.push(`${feed.name}: ${errorMessage(result.reason)}`);
    }

    if (books.length === 0) {
      throw new ChainError(
        `no fiat price feed is available (${errors.join("; ")})`,
        "prices_unavailable",
      );
    }
    return { book: mergePriceBooks(books), warnings: errors };
  };
}
