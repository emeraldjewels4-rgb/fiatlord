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
import { raceWithSignal } from "./abort.ts";
import type { FetchLike } from "./fetch.ts";
import { fetchGenericPrices } from "./generic-venue.ts";
import type { Logger } from "./log.ts";
import type { QuoteMetrics } from "./quote-metrics.ts";
import { fetchIndependentReservePrices } from "./independentreserve.ts";
import { fetchKrakenPrices } from "./kraken.ts";

export interface FiatPriceResult {
  book: FiatPriceBook;
  /** Venues that failed while another still answered */
  warnings: string[];
}

export type PriceSource = (signal?: AbortSignal) => Promise<FiatPriceBook | FiatPriceResult>;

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

const FAILURE_TTL_MS = 5_000;

/**
 * Share one fetch across concurrent quotes, reuse it briefly, and do not hammer
 * a venue that just failed. A failed load is cached for a short backoff; the
 * next quote gets the same error without opening another connection.
 */
function cachedSource(
  load: (signal?: AbortSignal) => Promise<FiatPriceBook>,
  now: () => number,
  ttlMs = 10_000,
  onLookup?: (hit: boolean) => void,
): (signal?: AbortSignal) => Promise<FiatPriceBook> {
  let cached: { at: number; book: FiatPriceBook } | null = null;
  let failed: { at: number; error: unknown } | null = null;
  let inflight: {
    promise: Promise<FiatPriceBook>;
    controller: AbortController;
    waiters: number;
  } | null = null;

  return async (signal?: AbortSignal) => {
    signal?.throwIfAborted();
    const at = now();
    if (cached !== null && at - cached.at >= 0 && at - cached.at < ttlMs) {
      onLookup?.(true);
      return cached.book;
    }
    if (failed !== null && at - failed.at >= 0 && at - failed.at < FAILURE_TTL_MS) {
      onLookup?.(true);
      throw failed.error;
    }
    onLookup?.(false);

    if (inflight === null) {
      const controller = new AbortController();
      const promise = load(controller.signal)
        .then((book) => {
          cached = { at: now(), book };
          failed = null;
          return book;
        })
        .catch((error: unknown) => {
          if (!controller.signal.aborted) failed = { at: now(), error };
          throw error;
        })
        .finally(() => {
          if (inflight?.promise === promise) inflight = null;
        });
      inflight = { promise, controller, waiters: 0 };
    }

    const entry = inflight;
    entry.waiters += 1;
    try {
      // An individual waiter can leave without aborting the fetch shared by
      // the others. The shared controller is aborted only when every waiter
      // has gone, so one disconnected caller cannot poison a healthy quote.
      return await raceWithSignal(entry.promise, signal);
    } finally {
      entry.waiters -= 1;
      if (entry.waiters === 0 && inflight === entry) entry.controller.abort();
    }
  };
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  name: string,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error("aborted"));
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (run: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      run();
    };
    const onAbort = (): void => finish(() => reject(signal?.reason ?? new Error("aborted")));
    const timer = setTimeout(() => {
      finish(() => reject(new ChainError(`${name} timed out after ${timeoutMs} ms`, "prices_unavailable")));
    }, timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => finish(() => resolve(value)),
      (error: unknown) => finish(() => reject(error)),
    );
  });
}

/** A CoinSpot-shaped public ticker. */
export function coinSpotSource(
  venue: FiatVenueConfig,
  fetchImpl?: FetchLike,
  now: () => number = Date.now,
  onLookup?: (hit: boolean) => void,
): (signal?: AbortSignal) => Promise<FiatPriceBook> {
  return cachedSource(
    (signal) => fetchCoinSpotPrices({ url: venue.url, source: venue.name, fetchImpl, now, signal }),
    now,
    10_000,
    onLookup,
  );
}

/** A BTC Markets v3 AUD market list plus bulk tickers. */
export function btcMarketsSource(
  venue: FiatVenueConfig,
  fetchImpl?: FetchLike,
  now: () => number = Date.now,
  onLookup?: (hit: boolean) => void,
): (signal?: AbortSignal) => Promise<FiatPriceBook> {
  return cachedSource(
    (signal) => fetchBtcMarketsPrices({ baseUrl: venue.url, source: venue.name, fetchImpl, now, signal }),
    now,
    10_000,
    onLookup,
  );
}

/** Independent Reserve summaries for the venue's configured symbols. */
export function independentReserveSource(
  venue: FiatVenueConfig,
  fetchImpl?: FetchLike,
  now: () => number = Date.now,
  onLookup?: (hit: boolean) => void,
): (signal?: AbortSignal) => Promise<FiatPriceBook> {
  return cachedSource(
    (signal) => fetchIndependentReservePrices({
      baseUrl: venue.url,
      symbols: venue.symbols ?? [],
      source: venue.name,
      fetchImpl,
      now,
      signal,
    }),
    now,
    10_000,
    onLookup,
  );
}

/** A Kraken-shaped public ticker (AssetPairs + Ticker). */
export function krakenSource(
  venue: FiatVenueConfig,
  fetchImpl?: FetchLike,
  now: () => number = Date.now,
  onLookup?: (hit: boolean) => void,
): (signal?: AbortSignal) => Promise<FiatPriceBook> {
  return cachedSource(
    (signal) => fetchKrakenPrices({ baseUrl: venue.url, source: venue.name, fetchImpl, now, signal }),
    now,
    10_000,
    onLookup,
  );
}

/** Any JSON ticker with a configured field mapping. */
export function genericSource(
  venue: FiatVenueConfig,
  fetchImpl?: FetchLike,
  now: () => number = Date.now,
  onLookup?: (hit: boolean) => void,
): (signal?: AbortSignal) => Promise<FiatPriceBook> {
  return cachedSource(
    (signal) => fetchGenericPrices({
      source: venue.name,
      url: venue.url,
      mapping: venue.mapping,
      fetchImpl,
      now,
      signal,
    }),
    now,
    10_000,
    onLookup,
  );
}

function sourceFor(
  venue: FiatVenueConfig,
  fetchImpl?: FetchLike,
  now: () => number = Date.now,
  onLookup?: (hit: boolean) => void,
): (signal?: AbortSignal) => Promise<FiatPriceBook> {
  switch (venue.kind) {
    case "coinspot":
      return coinSpotSource(venue, fetchImpl, now, onLookup);
    case "kraken":
      return krakenSource(venue, fetchImpl, now, onLookup);
    case "btcmarkets":
      return btcMarketsSource(venue, fetchImpl, now, onLookup);
    case "independentreserve":
      return independentReserveSource(venue, fetchImpl, now, onLookup);
    case "generic":
      return genericSource(venue, fetchImpl, now, onLookup);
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
  log?: Logger,
  metrics?: QuoteMetrics,
): PriceSource {
  const timeoutMs = fiat.fetchTimeoutMs ?? 4_000;
  const feeds: {
    name: string;
    load: (signal?: AbortSignal) => Promise<FiatPriceResult>;
  }[] = configuredFiatVenues(fiat).map((venue) => {
    const load = sourceFor(venue, fetchImpl, now, (hit) => {
      metrics?.record(hit ? "fiat_cache_hit" : "fiat_cache_miss");
      log?.debug("fiat cache", { venue: venue.name, hit });
    });
    let lastSuccess: { at: number; book: FiatPriceBook } | null = null;
    let lastFailure: { at: number; error: unknown } | null = null;

    return {
      name: venue.name,
      load: async (signal?: AbortSignal) => {
        signal?.throwIfAborted();
        const at = now();
        if (lastFailure && at - lastFailure.at >= 0 && at - lastFailure.at < FAILURE_TTL_MS) {
          // The failure backoff must not hide a still-fresh successful book:
          // serve it with the warning for the whole backoff window instead of
          // turning one transient failure into five seconds of no quote.
          if (lastSuccess && now() - lastSuccess.at <= fiat.maxAgeMs) {
            metrics?.record("fiat_feed_backoff");
            metrics?.record("fiat_feed_stale");
            log?.debug("fiat feed", { venue: venue.name, ok: true, stale: true, backoff: true });
            return {
              book: lastSuccess.book,
              warnings: [
                `${venue.name}: ${errorMessage(lastFailure.error)}; using the last fresh quote`,
              ],
            };
          }
          metrics?.record("fiat_feed_backoff");
          metrics?.record("fiat_feed_failure");
          log?.debug("fiat feed", { venue: venue.name, ok: false, backoff: true });
          throw lastFailure.error;
        }
        const started = Date.now();
        try {
          const book = await withTimeout(load(signal), timeoutMs, venue.name, signal);
          lastSuccess = { at: now(), book };
          lastFailure = null;
          metrics?.record("fiat_feed_success");
          log?.debug("fiat feed", {
            venue: venue.name,
            ok: true,
            stale: false,
            durationMs: Date.now() - started,
          });
          return { book, warnings: [] };
        } catch (error) {
          if (signal?.aborted) throw error;
          metrics?.record("fiat_feed_failure");
          lastFailure = { at: now(), error };
          // A failed refresh may serve the last still-fresh book, but never a
          // price older than the configured maximum age.
          if (lastSuccess && now() - lastSuccess.at <= fiat.maxAgeMs) {
            metrics?.record("fiat_feed_stale");
            log?.debug("fiat feed", {
              venue: venue.name,
              ok: true,
              stale: true,
              durationMs: Date.now() - started,
              reason: errorMessage(error),
            });
            return {
              book: lastSuccess.book,
              warnings: [
                `${venue.name}: ${errorMessage(error)}; using the last fresh quote`,
              ],
            };
          }
          log?.debug("fiat feed", {
            venue: venue.name,
            ok: false,
            stale: false,
            durationMs: Date.now() - started,
            reason: errorMessage(error),
          });
          throw error;
        }
      },
    };
  });

  return async (signal?: AbortSignal) => {
    signal?.throwIfAborted();
    const results = await Promise.allSettled(feeds.map((feed) => feed.load(signal)));
    const books: FiatPriceBook[] = [];
    const warnings: string[] = [];
    const errors: string[] = [];

    for (let index = 0; index < results.length; index += 1) {
      const result = results[index]!;
      const feed = feeds[index]!;
      if (result.status === "fulfilled") {
        books.push(result.value.book);
        warnings.push(...result.value.warnings);
      } else {
        errors.push(`${feed.name}: ${errorMessage(result.reason)}`);
      }
    }

    if (books.length === 0) {
      metrics?.record("fiat_all_failed");
      throw new ChainError(
        `no fiat price feed is available (${errors.join("; ")})`,
        "prices_unavailable",
      );
    }
    return { book: mergePriceBooks(books), warnings: [...warnings, ...errors] };
  };
}
