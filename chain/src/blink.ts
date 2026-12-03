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
import { ReadOnlyHttpError, ReadOnlyJsonClient } from "./read-only-json.ts";
import type { ReadOnlyJsonProfile } from "./read-only-json.ts";

export const DEFAULT_BLINK_URL = "https://api.blink.sv/graphql";
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_PAGE_RETRIES = 2;
const RETRY_BASE_MS = 250;
const RETRY_MAX_MS = 2_000;
const DEFAULT_TRANSACTION_LIMIT = 20;
export const DEFAULT_BLINK_AUTO_PAGE_LIMIT = 20;
export const MAX_BLINK_AUTO_PAGE_LIMIT = 100;
const CURRENCY_PATTERN = /^[A-Za-z]{3,5}$/;

const BLINK_PROFILE = {
  service: "Blink",
  codes: {
    timeout: "blink_timeout",
    unreachable: "blink_unreachable",
    badResponse: "blink_bad_response",
    unauthorized: "blink_unauthorized",
    rateLimited: "blink_rate_limited",
    notFound: "not_found",
    error: "blink_error",
  },
  notFoundMessage: "Blink has no GraphQL endpoint at that URL (HTTP 404)",
  failureMessage: (status) =>
    status === 401 || status === 403
      ? `Blink rejected the API key (HTTP ${status})`
      : undefined,
} satisfies ReadOnlyJsonProfile;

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
  /** Injectable delay for retry tests; defaults to setTimeout. */
  retrySleep?: (ms: number) => Promise<void>;
}

interface GraphQLError {
  message?: unknown;
}

export interface BlinkTransactionHistory {
  edges: JsonValue[];
  pageInfo: { hasNextPage: false; endCursor: string | null };
  pages: number;
}

export class BlinkClient {
  readonly baseUrl: string;
  private readonly apiKey: string | undefined;
  private readonly reader: ReadOnlyJsonClient;
  private readonly retrySleep: (ms: number) => Promise<void>;

  constructor(options: BlinkClientOptions = {}) {
    this.reader = new ReadOnlyJsonClient({
      ...BLINK_PROFILE,
      baseUrl: options.baseUrl ?? DEFAULT_BLINK_URL,
      fetchImpl: options.fetchImpl,
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    });
    this.baseUrl = this.reader.baseUrl;
    this.apiKey = options.apiKey?.trim() || undefined;
    this.retrySleep = options.retrySleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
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

  /**
   * Follow pageInfo.endCursor until hasNextPage is false. The page cap is a
   * safety bound, not a silent truncation: reaching it with more pages left is
   * an error.
   */
  async transactionsAll(
    limit = DEFAULT_TRANSACTION_LIMIT,
    maxPages = DEFAULT_BLINK_AUTO_PAGE_LIMIT,
    cursor?: string,
  ): Promise<BlinkTransactionHistory> {
    if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > MAX_BLINK_AUTO_PAGE_LIMIT) {
      throw new ChainError(
        `Blink auto-page limit must be an integer from 1 to ${MAX_BLINK_AUTO_PAGE_LIMIT}`,
        "bad_request",
      );
    }
    let after = cursor?.trim();
    if (after !== undefined && after.length === 0) {
      throw new ChainError("Blink transaction cursor must not be empty", "bad_request");
    }

    const edges: JsonValue[] = [];
    for (let pages = 1; pages <= maxPages; pages += 1) {
      const page = parseTransactionPage(await this.transactionsPage(limit, after));
      edges.push(...page.edges);

      if (!page.pageInfo.hasNextPage) {
        return {
          edges,
          pageInfo: { hasNextPage: false, endCursor: page.pageInfo.endCursor },
          pages,
        };
      }
      const next = page.pageInfo.endCursor;
      if (next === null || next.length === 0) {
        throw new ChainError(
          "Blink reported another page without an endCursor",
          "blink_bad_response",
        );
      }
      if (next === after) {
        throw new ChainError(
          "Blink transaction cursor did not advance",
          "blink_bad_response",
        );
      }
      after = next;
    }
    throw new ChainError(
      `Blink transaction paging stopped after ${maxPages} page(s); more pages remain`,
      "blink_page_limit",
    );
  }

  /** Scopes granted to the configured API key. */
  async authorization(): Promise<JsonValue> {
    return this.query(AUTHORIZATION_QUERY, {}, true);
  }

  /** Public BTC price in a display currency, normally USD. */
  async price(currency = "USD", signal?: AbortSignal): Promise<JsonValue> {
    const value = currency.trim().toUpperCase();
    if (!CURRENCY_PATTERN.test(value)) {
      throw new ChainError(
        `Blink display currency must be a 3-5 letter code, got ${JSON.stringify(currency)}`,
        "bad_request",
      );
    }
    return this.query(PRICE_QUERY, { currency: value }, false, signal);
  }

  private async transactionsPage(limit: number, cursor: string | undefined): Promise<JsonValue> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.transactions(limit, cursor);
      } catch (error) {
        if (attempt >= MAX_PAGE_RETRIES || !isRetryableBlinkError(error)) throw error;
        if (error.retryAfterMs !== undefined && error.retryAfterMs > RETRY_MAX_MS) throw error;
        const backoff = RETRY_BASE_MS * 2 ** attempt;
        await this.retrySleep(error.retryAfterMs ?? Math.min(RETRY_MAX_MS, backoff));
      }
    }
  }

  private async query(
    query: string,
    variables: Record<string, unknown>,
    authenticated: boolean,
    signal?: AbortSignal,
  ): Promise<JsonValue> {
    if (authenticated && this.apiKey === undefined) {
      throw new ChainError(
        "Blink account queries need an API key with the READ scope in BLINK_API_KEY",
        "blink_key_missing",
      );
    }

    const body = await this.reader.request<unknown>("", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(authenticated && this.apiKey ? { "x-api-key": this.apiKey } : {}),
      },
      body: JSON.stringify({ query, variables }),
      signal,
    });
    if (typeof body !== "object" || body === null) {
      throw new ChainError("Blink returned an unexpected response", "blink_bad_response");
    }

    const errors = (body as { errors?: unknown }).errors;
    if (Array.isArray(errors) && errors.length > 0) {
      const rawMessages = errors
        .map((error: GraphQLError) =>
          typeof error?.message === "string" ? error.message : "request failed",
        )
        .join("; ");
      const messages =
        this.apiKey === undefined
          ? rawMessages
          : rawMessages.replaceAll(this.apiKey, "[redacted]");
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

function isRetryableBlinkError(error: unknown): error is ReadOnlyHttpError {
  return (
    error instanceof ReadOnlyHttpError &&
    (error.status === 429 || (error.status >= 500 && error.status <= 599))
  );
}

function parseTransactionPage(value: JsonValue): {
  edges: JsonValue[];
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
} {
  const root = requireObject(value, "transaction page");
  const me = requireObject(root.me, "transaction account");
  const account = requireObject(me.defaultAccount, "default account");
  const transactions = requireObject(account.transactions, "transaction list");
  if (!Array.isArray(transactions.edges)) {
    throw new ChainError("Blink returned no transaction edges", "blink_bad_response");
  }
  const pageInfo = requireObject(transactions.pageInfo, "transaction page info");
  if (typeof pageInfo.hasNextPage !== "boolean") {
    throw new ChainError("Blink returned no hasNextPage flag", "blink_bad_response");
  }
  return {
    edges: transactions.edges,
    pageInfo: {
      hasNextPage: pageInfo.hasNextPage,
      endCursor: typeof pageInfo.endCursor === "string" ? pageInfo.endCursor : null,
    },
  };
}

function requireObject(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ChainError(`Blink returned an invalid ${label}`, "blink_bad_response");
  }
  return value as Record<string, unknown>;
}

export function createBlinkClient(
  env: NodeJS.ProcessEnv = process.env,
  options: BlinkClientOptions = {},
): BlinkClient {
  const baseUrl = options.baseUrl ?? env.BLINK_API_URL ?? DEFAULT_BLINK_URL;
  const apiKey = options.apiKey ?? env.BLINK_API_KEY;
  return new BlinkClient({ ...options, baseUrl, apiKey });
}
