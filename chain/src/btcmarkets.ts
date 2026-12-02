/**
 * BTC Markets' public AUD ticker.
 *
 * BTC Markets is an Australian venue with a wider AUD altcoin list than the
 * other two feeds, including AVAX. Its v3 API exposes the active market list
 * and a bulk ticker endpoint, so one refresh is two requests: list the AUD
 * markets, then ask for exactly those tickers. A market without both a bid and
 * an ask is dropped rather than filled in from its last trade.
 */

import { ChainError } from "./errors.ts";
import type { FiatPriceBook } from "./fiat.ts";
import { fetchJson, jsonObject, positiveNumber } from "./fetch.ts";
import type { FetchLike } from "./fetch.ts";

export interface BtcMarketsOptions {
  /** API root, e.g. https://api.btcmarkets.net */
  baseUrl: string;
  /** Label written into the merged book; defaults to btcmarkets */
  source?: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  now?: () => number;
  signal?: AbortSignal;
}

interface AudMarket {
  marketId: string;
  base: string;
}

function audMarkets(body: unknown): AudMarket[] {
  if (!Array.isArray(body)) {
    throw new ChainError("price feed markets response is not an array", "prices_unavailable");
  }

  const markets: AudMarket[] = [];
  for (const raw of body) {
    const market = jsonObject(raw);
    if (!market || market.quoteAssetName !== "AUD") continue;
    // An offline market may still carry a last trade; it is not a live quote.
    if (typeof market.status === "string" && market.status.toLowerCase() === "offline") continue;
    const marketId = typeof market.marketId === "string" ? market.marketId.trim() : "";
    if (marketId.length === 0) continue;
    const base =
      typeof market.baseAssetName === "string" && market.baseAssetName.trim().length > 0
        ? market.baseAssetName.trim()
        : marketId.split("-")[0] ?? "";
    if (base.length === 0) continue;
    markets.push({ marketId, base });
  }
  markets.sort((left, right) => left.marketId.localeCompare(right.marketId));
  return markets;
}

export async function fetchBtcMarketsPrices(options: BtcMarketsOptions): Promise<FiatPriceBook> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const base = options.baseUrl.replace(/\/+$/, "");
  const timeoutMs = options.timeoutMs ?? 8_000;

  const markets = audMarkets(
    await fetchJson(fetchImpl, `${base}/v3/markets`, { what: "markets", timeoutMs, signal: options.signal }),
  );
  if (markets.length === 0) {
    throw new ChainError("price feed lists no AUD markets", "prices_unavailable");
  }

  const tickerChunks: string[][] = [];
  for (let index = 0; index < markets.length; index += 80) {
    tickerChunks.push(markets.slice(index, index + 80).map((market) => market.marketId));
  }
  const bodies = await Promise.all(
    tickerChunks.map((marketIds) => {
      const tickerUrl = new URL(`${base}/v3/markets/tickers`);
      tickerUrl.searchParams.set("marketId", marketIds.join(","));
      return fetchJson(fetchImpl, tickerUrl, { what: "tickers", timeoutMs, signal: options.signal });
    }),
  );
  const body: unknown[] = [];
  for (const result of bodies) {
    if (!Array.isArray(result)) {
      throw new ChainError("price feed tickers response is not an array", "prices_unavailable");
    }
    body.push(...result);
  }

  const baseByMarket = new Map(
    markets.map((market) => [market.marketId.toUpperCase(), market.base.toLowerCase()]),
  );
  const fetchedAt = now();
  const book: FiatPriceBook = new Map();

  for (const raw of body) {
    const ticker = jsonObject(raw);
    if (!ticker) continue;
    const marketId = typeof ticker.marketId === "string" ? ticker.marketId.trim() : "";
    if (marketId.length === 0) continue;
    const code = baseByMarket.get(marketId.toUpperCase());
    if (!code) continue;

    const bid = positiveNumber(ticker.bestBid);
    const ask = positiveNumber(ticker.bestAsk);
    if (bid === null || ask === null || ask < bid) continue;
    const last = positiveNumber(ticker.lastPrice) ?? (bid + ask) / 2;
    // Prefer the venue's tick timestamp when it is usable: an old timestamp
    // should age out even if this process just fetched the response.
    const tickedAt = typeof ticker.timestamp === "string" ? Date.parse(ticker.timestamp) : NaN;
    const asOf = Number.isFinite(tickedAt) && tickedAt > 0 && tickedAt <= fetchedAt + 5_000
      ? tickedAt
      : fetchedAt;

    const prices = book.get(code) ?? [];
    prices.push({ bid, ask, last, source: options.source ?? "btcmarkets", asOf });
    book.set(code, prices);
  }

  if (book.size === 0) {
    throw new ChainError("price feed returned no usable AUD quotes", "prices_unavailable");
  }
  return book;
}
