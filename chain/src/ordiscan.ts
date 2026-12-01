/**
 * Ordiscan: read-only Bitcoin Ordinals data, for the command line.
 *
 * This is deliberately not part of the node. Ordinals live on Bitcoin and have
 * nothing to do with this chain's ledger, so nothing here is validated,
 * stored, relayed or paid for. The CLI asks Ordiscan a question, prints the
 * answer, and stops - the same shape as `curl`, but with the key handling,
 * error mapping and JSON envelope in one place.
 *
 * API contract (verified against github.com/ordiscan/ordiscan-sdk):
 *   base      https://api.ordiscan.com
 *   version   /v1
 *   auth      Authorization: Bearer <key>
 *   envelope  {"data": ...}
 *
 * A key is required and is read from ORDISCAN_API_KEY. The free tier allows
 * 1,000 requests a month at 100 a minute, so one command should be one request:
 * nothing here polls, retries in a loop or caches.
 */

import type { JsonValue } from "./encoding.ts";
import { ChainError } from "./errors.ts";

export const DEFAULT_ORDISCAN_BASE = "https://api.ordiscan.com";
const DEFAULT_TIMEOUT_MS = 15_000;
const API_VERSION = "v1";

export interface OrdiscanClientOptions {
  apiKey: string;
  baseUrl?: string;
  /** injectable for tests; defaults to the global fetch */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export class OrdiscanClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: OrdiscanClientOptions) {
    if (!options.apiKey) {
      throw new ChainError("Ordiscan needs an API key", "ordiscan_key_missing");
    }
    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl ?? DEFAULT_ORDISCAN_BASE).replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /** One inscription by id (`<txid>i<n>`) or inscription number. */
  async inscription(identifier: string): Promise<JsonValue> {
    return this.get(`/inscription/${encodeURIComponent(requireSubject(identifier, "inscription id"))}`);
  }

  /** Inscriptions currently held by a Bitcoin address, one page at a time. */
  async addressInscriptions(address: string, page?: number): Promise<JsonValue> {
    const target = encodeURIComponent(requireSubject(address, "Bitcoin address"));
    const query = page === undefined ? "" : `?page=${page}`;
    return this.get(`/address/${target}/inscriptions${query}`);
  }

  /** Rune balances of a Bitcoin address. */
  async addressRunes(address: string): Promise<JsonValue> {
    return this.get(`/address/${encodeURIComponent(requireSubject(address, "Bitcoin address"))}/runes`);
  }

  /** One rune by its spaced name, e.g. UNCOMMON•GOODS. */
  async rune(name: string): Promise<JsonValue> {
    return this.get(`/rune/${encodeURIComponent(requireSubject(name, "rune name"))}`);
  }

  /** One Bitcoin transaction with the Ordinals data Ordiscan indexes for it. */
  async transaction(txid: string): Promise<JsonValue> {
    return this.get(`/tx/${encodeURIComponent(requireSubject(txid, "transaction id"))}`);
  }

  private async get(path: string): Promise<JsonValue> {
    const url = `${this.baseUrl}/${API_VERSION}${path}`;

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        headers: {
          authorization: `Bearer ${this.apiKey}`,
          accept: "application/json",
        },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const name = (error as Error).name;
      if (name === "TimeoutError" || name === "AbortError") {
        throw new ChainError(
          `Ordiscan did not answer within ${this.timeoutMs} ms`,
          "ordiscan_timeout",
        );
      }
      throw new ChainError(`cannot reach Ordiscan: ${(error as Error).message}`, "ordiscan_unreachable");
    }

    const text = await response.text();
    let body: unknown = null;
    if (text.trim().length > 0) {
      try {
        body = JSON.parse(text);
      } catch {
        body = null;
      }
    }

    if (!response.ok) {
      throw new ChainError(describeFailure(response.status, body), statusCode(response.status));
    }
    if (body === null) {
      throw new ChainError("Ordiscan returned a non-JSON response", "ordiscan_bad_response");
    }

    const data = (body as { data?: unknown }).data;
    return (data === undefined ? body : data) as JsonValue;
  }
}

/**
 * Build the client from the environment. The key is a secret: it is read here
 * and never printed, logged or written anywhere.
 */
export function createOrdiscanClient(
  env: NodeJS.ProcessEnv = process.env,
  options: Omit<OrdiscanClientOptions, "apiKey"> & { apiKey?: string } = {},
): OrdiscanClient {
  const apiKey = options.apiKey ?? env.ORDISCAN_API_KEY;
  if (!apiKey) {
    throw new ChainError(
      "ORDISCAN_API_KEY is not set. Create a key at https://ordiscan.com/docs/api and export it, for example:\n  export ORDISCAN_API_KEY=...",
      "ordiscan_key_missing",
    );
  }
  return new OrdiscanClient({
    ...options,
    apiKey,
    baseUrl: options.baseUrl ?? env.ORDISCAN_API_BASE,
  });
}

function requireSubject(value: string | undefined, label: string): string {
  if (!value || value.trim().length === 0) {
    throw new ChainError(`an ${label} is required`, "missing_argument");
  }
  return value.trim();
}

function describeFailure(status: number, body: unknown): string {
  if (status === 401 || status === 403) return `Ordiscan rejected the API key (HTTP ${status})`;
  if (status === 404) return "Ordiscan has no record of that";
  if (status === 429) return "Ordiscan rate limit reached (HTTP 429); the free tier allows 100 requests a minute";

  if (typeof body === "object" && body !== null && "error" in body) {
    const error = (body as { error?: unknown }).error;
    if (typeof error === "string") return `Ordiscan: ${error}`;
    if (typeof error === "object" && error !== null && "message" in error) {
      const message = (error as { message?: unknown }).message;
      if (typeof message === "string") return `Ordiscan: ${message}`;
    }
  }
  return `Ordiscan request failed with HTTP ${status}`;
}

function statusCode(status: number): string {
  if (status === 401 || status === 403) return "ordiscan_unauthorized";
  if (status === 404) return "not_found";
  if (status === 429) return "ordiscan_rate_limited";
  return "ordiscan_error";
}
