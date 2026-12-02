/**
 * Independent Reserve's public AUD market summaries.
 *
 * This venue is configured with a small `symbols` list rather than fetching
 * every market: its public API is one request per pair, so a broad refresh
 * would be dozens of calls. The default list uses it as an AVAX/AUD fallback
 * alongside the broader BTC Markets book. A summary without both sides is
 * dropped, and one failed symbol does not hide the others.
 */

import { ChainError, errorMessage } from "./errors.ts";
import type { FiatPriceBook } from "./fiat.ts";
import { fetchJson, jsonObject, positiveNumber } from "./fetch.ts";
import type { FetchLike } from "./fetch.ts";

export interface IndependentReserveOptions {
  /** API root, e.g. https://api.independentreserve.com */
  baseUrl: string;
  /** Symbols to quote; the API calls this the primary currency code. */
  symbols: readonly string[];
  /** Label written into the merged book; defaults to independentreserve */
  source?: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  now?: () => number;
  signal?: AbortSignal;
}

/** Independent Reserve's legacy code for Bitcoin does not match the desk. */
const SYMBOL_ALIASES: Record<string, string> = { xbt: "btc" };

function deskCode(value: string): string {
  const lower = value.trim().toLowerCase();
  return SYMBOL_ALIASES[lower] ?? lower;
}

function summaryBook(
  body: unknown,
  fallbackCode: string,
  fetchedAt: number,
): { code: string; bid: number; ask: number; last: number; asOf: number } | null {
  const summary = jsonObject(body);
  if (!summary) return null;

  const rawCode = typeof summary.PrimaryCurrencyCode === "string"
    ? summary.PrimaryCurrencyCode
    : fallbackCode;
  const code = deskCode(rawCode);
  if (code.length === 0) return null;

  const bid = positiveNumber(summary.CurrentHighestBidPrice);
  const ask = positiveNumber(summary.CurrentLowestOfferPrice);
  if (bid === null || ask === null || ask < bid) return null;
  const last = positiveNumber(summary.LastPrice) ?? (bid + ask) / 2;
  const created = typeof summary.CreatedTimestampUtc === "string"
    ? Date.parse(summary.CreatedTimestampUtc)
    : NaN;
  const asOf =
    Number.isFinite(created) && created > 0 && created <= fetchedAt + 5_000
      ? created
      : fetchedAt;

  return { code, bid, ask, last, asOf };
}

export async function fetchIndependentReservePrices(
  options: IndependentReserveOptions,
): Promise<FiatPriceBook> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const base = options.baseUrl.replace(/\/+$/, "");
  const timeoutMs = options.timeoutMs ?? 8_000;
  const symbols = [...new Set(options.symbols.map((symbol) => symbol.trim().toLowerCase()).filter(Boolean))];

  if (symbols.length === 0) {
    throw new ChainError("price feed has no configured symbols", "prices_unavailable");
  }

  const fetchedAt = now();
  const results = await Promise.allSettled(
    symbols.map((symbol) => {
      const url = new URL(`${base}/Public/GetMarketSummary`);
      url.searchParams.set("primaryCurrencyCode", symbol);
      url.searchParams.set("secondaryCurrencyCode", "aud");
      return fetchJson(fetchImpl, url, { what: `summary ${symbol}`, timeoutMs, signal: options.signal });
    }),
  );

  const book: FiatPriceBook = new Map();
  const failures: string[] = [];
  for (let index = 0; index < results.length; index += 1) {
    const result = results[index]!;
    const symbol = symbols[index]!;
    if (result.status === "rejected") {
      failures.push(errorMessage(result.reason));
      continue;
    }
    const quote = summaryBook(result.value, symbol, fetchedAt);
    if (!quote) continue;
    const prices = book.get(quote.code) ?? [];
    prices.push({
      bid: quote.bid,
      ask: quote.ask,
      last: quote.last,
      source: options.source ?? "independentreserve",
      asOf: quote.asOf,
    });
    book.set(quote.code, prices);
  }

  if (book.size === 0) {
    const detail = failures.length > 0 ? ` (${failures.join("; ")})` : "";
    throw new ChainError(`price feed returned no usable AUD quotes${detail}`, "prices_unavailable");
  }
  return book;
}
