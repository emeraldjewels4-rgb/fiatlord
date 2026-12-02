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
const MARKET_PATTERN = /^[a-z0-9]{1,16}_[a-z0-9]{1,16}$/;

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

  /** All available markets keyed by `btc_aud`-style pair. */
  async markets(): Promise<JsonValue> {
    return this.get<JsonValue>("/markets");
  }

  /** Currency metadata keyed by currency code. */
  async currencies(): Promise<JsonValue> {
    return this.get<JsonValue>("/currencies");
  }

  /** 24-hour ticker for one market. */
  async ticker(market: string): Promise<JsonValue> {
    return this.get<JsonValue>(`/ticker?market=${encodeURIComponent(requireMarket(market))}`);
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

function requireLimit(value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > 1_000) {
    throw new ChainError("Bisq trade limit must be an integer from 1 to 1000", "bad_request");
  }
  return value;
}
