/**
 * Kraken's public AUD ticker, normalised into the shared fiat price book.
 *
 * This adapter is used by any `fiat.venues` entry with kind "kraken". Every
 * pair it lists in AUD has a bid and an ask, so the desk can take the best
 * price across venues and still answer when one feed is down. Only pairs whose
 * quote asset is AUD are read; a pair without both sides is dropped rather
 * than filled in from its last trade.
 */

import { ChainError } from "./errors.ts";
import type { FiatPriceBook } from "./fiat.ts";
import { fetchJson, jsonObject, positiveNumber } from "./fetch.ts";
import type { FetchLike } from "./fetch.ts";

export interface KrakenOptions {
  /** API root, e.g. https://api.kraken.com/0/public */
  baseUrl: string;
  /** Label written into the merged book; defaults to kraken */
  source?: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  now?: () => number;
  signal?: AbortSignal;
}

interface KrakenPair {
  pair: string;
  symbol: string;
}

/** Kraken's legacy asset codes that do not match the ticker people know. */
const ASSET_ALIASES: Record<string, string> = {
  XBT: "BTC",
  XXBT: "BTC",
  XDG: "DOGE",
  XXDG: "DOGE",
  XETH: "ETH",
  XLTC: "LTC",
  XXRP: "XRP",
};

/** Fiat bases are not crypto quotes, even when Kraken lists them against AUD. */
const FIAT_BASES = new Set(["AUD", "EUR", "USD", "GBP", "JPY", "CHF", "CAD"]);

/** A Kraken result object, refusing any response that carries API errors. */
function krakenResult(body: unknown, what: string): Record<string, unknown> {
  const root = jsonObject(body);
  if (!root) {
    throw new ChainError(`price feed ${what} response is not an object`, "prices_unavailable");
  }
  if (Array.isArray(root.error) && root.error.length > 0) {
    throw new ChainError(
      `price feed ${what} returned ${root.error.map(String).join(", ")}`,
      "prices_unavailable",
    );
  }
  const result = jsonObject(root.result);
  if (!result) {
    throw new ChainError(`price feed ${what} response carried no result`, "prices_unavailable");
  }
  return result;
}

function audPairs(assetPairs: Record<string, unknown>): KrakenPair[] {
  const pairs: KrakenPair[] = [];
  for (const [pair, raw] of Object.entries(assetPairs)) {
    const info = jsonObject(raw);
    if (!info || info.quote !== "ZAUD") continue;

    const wsname = typeof info.wsname === "string" ? info.wsname : "";
    const rawBase = (wsname.split("/")[0] ?? "").trim().toUpperCase();
    if (rawBase.length === 0) continue;
    const symbol = ASSET_ALIASES[rawBase] ?? rawBase;
    if (FIAT_BASES.has(symbol)) continue;
    pairs.push({ pair, symbol });
  }
  pairs.sort((left, right) => left.symbol.localeCompare(right.symbol));
  return pairs;
}

function firstPositive(value: unknown): number | null {
  return Array.isArray(value) && value.length > 0 ? positiveNumber(value[0]) : null;
}

export async function fetchKrakenPrices(options: KrakenOptions): Promise<FiatPriceBook> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const base = options.baseUrl.replace(/\/+$/, "");
  const timeoutMs = options.timeoutMs ?? 8_000;

  const assetPairs = krakenResult(
    await fetchJson(fetchImpl, `${base}/AssetPairs`, { what: "AssetPairs", timeoutMs, signal: options.signal }),
    "AssetPairs",
  );
  const pairs = audPairs(assetPairs);
  if (pairs.length === 0) {
    throw new ChainError("price feed lists no AUD pairs", "prices_unavailable");
  }

  const tickerUrl = new URL(`${base}/Ticker`);
  tickerUrl.searchParams.set("pair", pairs.map((entry) => entry.pair).join(","));
  const tickers = krakenResult(
    await fetchJson(fetchImpl, tickerUrl, { what: "Ticker", timeoutMs, signal: options.signal }),
    "Ticker",
  );

  const asOf = now();
  const book: FiatPriceBook = new Map();
  for (const entry of pairs) {
    const raw =
      tickers[entry.pair] ??
      Object.entries(tickers).find(([key]) => key.toUpperCase() === entry.pair.toUpperCase())?.[1];
    const ticker = jsonObject(raw);
    if (!ticker) continue;

    const bid = firstPositive(ticker.b);
    const ask = firstPositive(ticker.a);
    if (bid === null || ask === null || ask < bid) continue;
    const last = firstPositive(ticker.c) ?? (bid + ask) / 2;

    book.set(entry.symbol.toLowerCase(), [
      { bid, ask, last, source: options.source ?? "kraken", asOf },
    ]);
  }

  if (book.size === 0) {
    throw new ChainError("price feed returned no usable AUD quotes", "prices_unavailable");
  }
  return book;
}
