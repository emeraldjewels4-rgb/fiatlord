/**
 * Read-only client for Blink's public GraphQL API.
 *
 * Blink is a custodial Bitcoin/Lightning wallet. This client only sends
 * queries: account metadata, wallet balances, transaction history and public
 * prices. It deliberately has no invoice, send, convert, or account-mutation
 * operations, and the API key never appears in a URL or an error message.
 *
 * Authenticated requests use the `X-API-KEY` header. A key with only the READ
 * scope is enough for every authenticated query here. The price query is
 * public and does not send the key.
 */

import type { JsonValue } from "./encoding.ts";
import { ChainError } from "./errors.ts";

export const DEFAULT_BLINK_URL = "https://api.blink.sv/graphql";
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_TRANSACTION_LIMIT = 20;
const CURRENCY_PATTERN = /^[A-Za-z]{3,5}$/;

const ACCOUNT_QUERY = `query BlinkAccount {
  me {
    id
    username
    defaultAccount {
      id
      defaultWalletId
      displayCurrency
      wallets {
        __typename
        id
        walletCurrency
        balance
        pendingIncomingBalance
      }
    }
  }
}`;

const TRANSACTIONS_QUERY = `query BlinkTransactions($first: Int!, $after: String) {
  me {
    defaultAccount {
      transactions(first: $first, after: $after) {
        edges {
          cursor
          node {
            id
            createdAt
            direction
            status
            settlementAmount
            settlementCurrency
            settlementDisplayAmount
            settlementDisplayCurrency
            settlementFee
            settlementDisplayFee
            memo
            initiationVia { __typename }
            settlementVia { __typename }
          }
        }
        pageInfo {
          hasNextPage
          endCursor
        }
      }
    }
  }
}`;

const AUTHORIZATION_QUERY = `query BlinkAuthorization {
  authorization { scopes }
}`;

const PRICE_QUERY = `query BlinkPrice($currency: DisplayCurrency!) {
  realtimePrice(currency: $currency) {
    timestamp
    denominatorCurrency
    denominatorCurrencyDetails {
      id
      name
      symbol
      fractionDigits
    }
    btcSatPrice {
      base
      offset
    }
    usdCentPrice {
      base
      offset
    }
  }
}`;

export interface BlinkClientOptions {
  /** GraphQL endpoint, e.g. https://api.blink.sv/graphql */
  baseUrl?: string;
  /** optional READ-scoped key; required by account, transactions and auth */
  apiKey?: string;
  /** injectable for tests; defaults to the global fetch */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

interface GraphQLError {
  message?: unknown;
}

export class BlinkClient {
  readonly baseUrl: string;
  private readonly apiKey: string | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: BlinkClientOptions = {}) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl ?? DEFAULT_BLINK_URL);
    this.apiKey = options.apiKey?.trim() || undefined;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /** Account identity, default wallet and wallet balances. */
  async account(): Promise<JsonValue> {
    return this.query(ACCOUNT_QUERY, {}, true);
  }

  /** Recent transactions across the account's wallets, optionally after a cursor. */
  async transactions(limit = DEFAULT_TRANSACTION_LIMIT, cursor?: string): Promise<JsonValue> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new ChainError("Blink transaction limit must be an integer from 1 to 100", "bad_request");
    }
    const after = cursor?.trim();
    if (after !== undefined && after.length === 0) {
      throw new ChainError("Blink transaction cursor must not be empty", "bad_request");
    }
    return this.query(
      TRANSACTIONS_QUERY,
      after === undefined ? { first: limit } : { first: limit, after },
      true,
    );
  }

  /** Scopes granted to the configured API key. */
  async authorization(): Promise<JsonValue> {
    return this.query(AUTHORIZATION_QUERY, {}, true);
  }

  /** Public BTC price in a display currency, normally USD. */
  async price(currency = "USD"): Promise<JsonValue> {
    const value = currency.trim().toUpperCase();
    if (!CURRENCY_PATTERN.test(value)) {
      throw new ChainError(
        `Blink display currency must be a 3-5 letter code, got ${JSON.stringify(currency)}`,
        "bad_request",
      );
    }
    return this.query(PRICE_QUERY, { currency: value }, false);
  }

  private async query(
    query: string,
    variables: Record<string, unknown>,
    authenticated: boolean,
  ): Promise<JsonValue> {
    if (authenticated && this.apiKey === undefined) {
      throw new ChainError(
        "Blink account queries need an API key with the READ scope in BLINK_API_KEY",
        "blink_key_missing",
      );
    }

    let response: Response;
    try {
      response = await this.fetchImpl(this.baseUrl, {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          ...(authenticated && this.apiKey ? { "x-api-key": this.apiKey } : {}),
        },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const name = (error as Error).name;
      if (name === "TimeoutError" || name === "AbortError") {
        throw new ChainError(`Blink did not answer within ${this.timeoutMs} ms`, "blink_timeout");
      }
      throw new ChainError(
        `cannot reach Blink at ${this.baseUrl}: ${(error as Error).message}`,
        "blink_unreachable",
      );
    }

    const text = await response.text();
    if (!response.ok) {
      throw new ChainError(describeFailure(response.status), statusCode(response.status));
    }

    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new ChainError("Blink returned a non-JSON response", "blink_bad_response");
    }
    if (typeof body !== "object" || body === null) {
      throw new ChainError("Blink returned an unexpected response", "blink_bad_response");
    }

    const errors = (body as { errors?: unknown }).errors;
    if (Array.isArray(errors) && errors.length > 0) {
      const messages = errors
        .map((error: GraphQLError) =>
          typeof error?.message === "string" ? error.message : "request failed",
        )
        .join("; ");
      const unauthorized =
        /unauthori[sz]ed|not authorized|unauthenticated|forbidden|api.?key|permission/i.test(
          messages,
        );
      throw new ChainError(
        `Blink: ${messages}`,
        unauthorized ? "blink_unauthorized" : "blink_error",
      );
    }

    const data = (body as { data?: unknown }).data;
    if (data === undefined) {
      throw new ChainError("Blink returned no data", "blink_bad_response");
    }
    return data as JsonValue;
  }
}

export function createBlinkClient(
  env: NodeJS.ProcessEnv = process.env,
  options: BlinkClientOptions = {},
): BlinkClient {
  const baseUrl = options.baseUrl ?? env.BLINK_API_URL ?? DEFAULT_BLINK_URL;
  const apiKey = options.apiKey ?? env.BLINK_API_KEY;
  return new BlinkClient({ ...options, baseUrl, apiKey });
}

function normalizeBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ChainError(
      `Blink URL must be an absolute http(s) URL, got ${JSON.stringify(value)}`,
      "bad_flag",
    );
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ChainError(`Blink URL must use http or https, got ${JSON.stringify(value)}`, "bad_flag");
  }
  if (url.search !== "" || url.hash !== "") {
    throw new ChainError("Blink URL must not include a query or fragment", "bad_flag");
  }
  if (url.username !== "" || url.password !== "") {
    throw new ChainError("Blink URL must not include credentials", "bad_flag");
  }
  url.pathname = url.pathname.replace(/\/+$/, "");
  return url.toString().replace(/\/+$/, "");
}

function describeFailure(status: number): string {
  if (status === 401 || status === 403) return `Blink rejected the API key (HTTP ${status})`;
  if (status === 404) return "Blink has no GraphQL endpoint at that URL (HTTP 404)";
  if (status === 429) return "Blink rate limit reached (HTTP 429)";
  return `Blink request failed with HTTP ${status}`;
}

function statusCode(status: number): string {
  if (status === 401 || status === 403) return "blink_unauthorized";
  if (status === 404) return "not_found";
  if (status === 429) return "blink_rate_limited";
  return "blink_error";
}
