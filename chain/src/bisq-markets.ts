/**
 * Read-only client for the public Bisq Markets REST API.
 *
 * Bisq itself is a Java P2P desktop application; its daemon API is gRPC and
 * requires a running daemon and API password. The public markets endpoint is
 * the practical read-only integration for a Node CLI: market metadata, ticker,
 * depth, open offers, completed trades and HLOC history.
 *
 * Nothing here places or takes an offer, signs a trade, or touches a wallet.
 * The node itself never loads this module.
 */

import type { JsonValue } from "./encoding.ts";
import { ChainError } from "./errors.ts";
import { ReadOnlyJsonClient } from "./read-only-json.ts";
import type { ReadOnlyJsonProfile } from "./read-only-json.ts";

export const DEFAULT_BISQ_MARKETS_URL = "https://markets.bisq.network/api";
export const DEFAULT_BISQ_OVERVIEW_LIMIT = 50;
export const MAX_BISQ_OVERVIEW_LIMIT = 500;
const MARKET_PATTERN = /^[a-z0-9]{1,16}_[a-z0-9]{1,16}$/;
const CURRENCY_PATTERN = /^[A-Za-z0-9]{2,16}$/;

export type BisqCurrencyType = "fiat" | "crypto" | "all";

export interface BisqCurrencyRef {
  symbol: string;
  name: string;
  type: string;
  precision: number;
}

export interface BisqMarketSummary {
  market: string;
  name: string;
  base: BisqCurrencyRef;
  quote: BisqCurrencyRef;
  last: number | null;
  bid: number | null;
  ask: number | null;
  high: number | null;
  low: number | null;
  baseVolume: number | null;
  quoteVolume: number | null;
  spreadBps: number | null;
  twoSided: boolean;
}

export interface BisqOverviewOptions {
  /** Quote currency code, e.g. USD. */
  currency?: string;
  /** Defaults to fiat; use all to include crypto-quoted markets. */
  type?: BisqCurrencyType;
  limit?: number;
}

const BISQ_PROFILE = {
  service: "Bisq Markets",
  codes: {
    timeout: "bisq_timeout",
    unreachable: "bisq_unreachable",
    badResponse: "bisq_bad_response",
    unauthorized: "bisq_unauthorized",
    rateLimited: "bisq_rate_limited",
    notFound: "not_found",
    error: "bisq_error",
  },
  notFoundMessage: "Bisq Markets has no record of that (HTTP 404)",
} satisfies ReadOnlyJsonProfile;

export interface BisqMarketsClientOptions {
  /** API root, e.g. https://markets.bisq.network/api */
  baseUrl?: string;
  /** injectable for tests; defaults to the global fetch */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export class BisqMarketsClient {
  readonly baseUrl: string;
  private readonly reader: ReadOnlyJsonClient;

  constructor(options: BisqMarketsClientOptions = {}) {
    this.reader = new ReadOnlyJsonClient({
      ...BISQ_PROFILE,
      baseUrl: options.baseUrl ?? DEFAULT_BISQ_MARKETS_URL,
      fetchImpl: options.fetchImpl,
      timeoutMs: options.timeoutMs,
    });
    this.baseUrl = this.reader.baseUrl;
  }

  /** Markets for a base currency, keyed by `btc_aud`-style pair. */
  async markets(baseCurrency = "BTC"): Promise<JsonValue> {
    const base = requireCurrency(baseCurrency, "base currency");
    return this.get<JsonValue>(`/markets?basecurrency=${encodeURIComponent(base)}`);
  }

  /** Currency metadata; the live API needs an explicit type. */
  async currencies(type: BisqCurrencyType = "all"): Promise<JsonValue> {
    return this.get<JsonValue>(`/currencies?type=${requireCurrencyType(type)}`);
  }

  /** 24-hour ticker for one market. */
  async ticker(market: string): Promise<JsonValue> {
    return this.get<JsonValue>(`/ticker?market=${encodeURIComponent(requireMarket(market))}`);
  }

  /** 24-hour tickers for every market, keyed by pair. */
  async tickers(): Promise<JsonValue> {
    return this.get<JsonValue>("/ticker");
  }

  /** Join markets, currency metadata and tickers into one cross-currency snapshot. */
  async overview(options: BisqOverviewOptions = {}): Promise<BisqMarketSummary[]> {
    const type = requireCurrencyType(options.type ?? "fiat");
    if (options.currency !== undefined) requireCurrency(options.currency, "quote currency");
    if (options.limit !== undefined) requireOverviewLimit(options.limit);
    const [markets, currencies, tickers] = await Promise.all([
      this.markets(),
      this.currencies(type),
      this.tickers(),
    ]);
    return summarizeBisqMarkets(markets, tickers, currencies, options);
  }

  /** Open-offer price levels for one market. */
  async depth(market: string): Promise<JsonValue> {
    return this.get<JsonValue>(`/depth?market=${encodeURIComponent(requireMarket(market))}`);
  }

  /** Open offers with amounts, prices, direction and payment method. */
  async offers(market: string): Promise<JsonValue> {
    return this.get<JsonValue>(`/offers?market=${encodeURIComponent(requireMarket(market))}`);
  }

  /** Completed trades, newest first. */
  async trades(market: string, limit?: number): Promise<JsonValue> {
    const query = new URLSearchParams({ market: requireMarket(market) });
    if (limit !== undefined) query.set("limit", String(requireLimit(limit)));
    return this.get<JsonValue>(`/trades?${query.toString()}`);
  }

  /** Hi/low/open/close history for one market. */
  async hloc(market: string): Promise<JsonValue> {
    return this.get<JsonValue>(`/hloc?market=${encodeURIComponent(requireMarket(market))}`);
  }

  /** Global Bisq transaction statistics. */
  async stats(): Promise<JsonValue> {
    return this.get<JsonValue>("/stats");
  }

  private async get<T>(path: string): Promise<T> {
    return this.reader.get<T>(path);
  }
}

export function createBisqMarketsClient(
  env: NodeJS.ProcessEnv = process.env,
  options: BisqMarketsClientOptions = {},
): BisqMarketsClient {
  const baseUrl = options.baseUrl ?? env.BISQ_MARKETS_URL ?? DEFAULT_BISQ_MARKETS_URL;
  return new BisqMarketsClient({ ...options, baseUrl });
}

/** Normalize `BTC_AUD` or `btc_aud` to the API's lowercase pair form. */
export function bisqMarket(value: string): string {
  return requireMarket(value);
}

function requireMarket(value: string): string {
  const market = value.trim().toLowerCase();
  if (!MARKET_PATTERN.test(market)) {
    throw new ChainError(
      `Bisq market must look like btc_aud, got ${JSON.stringify(value)}`,
      "bad_request",
    );
  }
  return market;
}

function requireCurrency(value: string, label: string): string {
  const currency = value.trim().toUpperCase();
  if (!CURRENCY_PATTERN.test(currency)) {
    throw new ChainError(
      `Bisq ${label} must be 2 to 16 letters or digits, got ${JSON.stringify(value)}`,
      "bad_request",
    );
  }
  return currency;
}

function requireCurrencyType(type: string): BisqCurrencyType {
  if (type !== "fiat" && type !== "crypto" && type !== "all") {
    throw new ChainError(
      `Bisq currency type must be fiat, crypto or all, got ${JSON.stringify(type)}`,
      "bad_request",
    );
  }
  return type;
}

function requireLimit(value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > 1_000) {
    throw new ChainError("Bisq trade limit must be an integer from 1 to 1000", "bad_request");
  }
  return value;
}

function requireOverviewLimit(value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > MAX_BISQ_OVERVIEW_LIMIT) {
    throw new ChainError(
      `Bisq overview limit must be an integer from 1 to ${MAX_BISQ_OVERVIEW_LIMIT}`,
      "bad_request",
    );
  }
  return value;
}

/**
 * Join the three public Bisq responses without inventing a side. A market
 * without both a bid and an ask is still listed, but its spread is null and
 * `twoSided` is false. Numbers are parsed from Bisq's decimal strings for
 * display, not for signing or settlement.
 */
export function summarizeBisqMarkets(
  marketsValue: JsonValue,
  tickersValue: JsonValue,
  currenciesValue: JsonValue,
  options: BisqOverviewOptions = {},
): BisqMarketSummary[] {
  const markets = requireObject(marketsValue, "market list");
  const tickers = requireObject(tickersValue, "ticker list");
  const currencies = requireObject(currenciesValue, "currency list");
  const type = requireCurrencyType(options.type ?? "fiat");
  const currency = options.currency === undefined
    ? null
    : requireCurrency(options.currency, "quote currency");
  const limit = requireOverviewLimit(options.limit ?? DEFAULT_BISQ_OVERVIEW_LIMIT);
  const rows: BisqMarketSummary[] = [];

  for (const [key, rawMarket] of Object.entries(markets)) {
    const market = optionalObject(rawMarket);
    if (!market) continue;
    const pair = optionalString(market.pair) ?? key;
    if (!MARKET_PATTERN.test(pair)) continue;
    const quote = currencyRef(market, currencies, "r");
    if (type !== "all" && quote.type !== type) continue;
    if (currency !== null && quote.symbol.toUpperCase() !== currency) continue;

    const ticker = optionalObject(tickers[pair]) ?? {};
    const bid = decimal(ticker.buy);
    const ask = decimal(ticker.sell);
    const twoSided = bid !== null && ask !== null && bid > 0 && ask >= bid;
    const mid = twoSided ? (bid + ask) / 2 : 0;
    rows.push({
      market: pair,
      name: optionalString(market.name) ?? `${pair.replace("_", "/")}`,
      base: currencyRef(market, currencies, "l"),
      quote,
      last: decimal(ticker.last),
      bid,
      ask,
      high: decimal(ticker.high),
      low: decimal(ticker.low),
      baseVolume: decimal(ticker.volume_left),
      quoteVolume: decimal(ticker.volume_right),
      spreadBps: twoSided && mid > 0 ? Math.round(((ask - bid) / mid) * 10_000) : null,
      twoSided,
    });
  }

  rows.sort((left, right) => {
    const volume = (right.quoteVolume ?? -1) - (left.quoteVolume ?? -1);
    return volume !== 0 ? volume : left.market.localeCompare(right.market);
  });
  return rows.slice(0, limit);
}

function currencyRef(
  market: Record<string, unknown>,
  currencies: Record<string, unknown>,
  side: "l" | "r",
): BisqCurrencyRef {
  const symbol = optionalString(market[`${side}symbol`]) ?? "?";
  const metadata = optionalObject(currencies[symbol.toUpperCase()]) ?? {};
  return {
    symbol,
    name: optionalString(market[`${side}name`]) ?? optionalString(metadata.name) ?? symbol,
    type:
      optionalString(market[`${side}type`]) ??
      optionalString(metadata._type) ??
      optionalString(metadata.type) ??
      "unknown",
    precision:
      optionalNumber(market[`${side}precision`]) ??
      optionalNumber(metadata.precision) ??
      0,
  };
}

function requireObject(value: JsonValue, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ChainError(`Bisq Markets returned an invalid ${label}`, "bisq_bad_response");
  }
  return value as Record<string, unknown>;
}

function optionalObject(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function optionalNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function decimal(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string" && typeof value !== "number") return null;
  const parsed = typeof value === "number" ? value : Number(value.trim());
  return Number.isFinite(parsed) ? parsed : null;
}
