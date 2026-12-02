/**
 * Read-only client for an `ord` server's JSON API.
 *
 * ord is a separate Rust indexer for Bitcoin ordinals and runes. This client
 * does not build or update that index, talk to bitcoind, inscribe, etch, mint,
 * sign or broadcast anything. It only reads the JSON endpoints exposed by a
 * running `ord server`.
 *
 * `ord server` binds `0.0.0.0:80` by default. A local process is reachable at
 * `http://127.0.0.1:80`; pass a different port or a reverse-proxy URL with
 * `ORD_SERVER_URL`.
 */

import type { JsonValue } from "./encoding.ts";
import { ChainError } from "./errors.ts";

export const DEFAULT_ORD_URL = "http://127.0.0.1:80";
const DEFAULT_TIMEOUT_MS = 10_000;
const HEX32_PATTERN = /^[0-9a-f]{64}$/i;
const INSCRIPTION_ID_PATTERN = /^[0-9a-f]{64}i(?:0|[1-9]\d*)$/i;
const OUTPOINT_PATTERN = /^([0-9a-f]{64}):(0|[1-9]\d*)$/i;

export interface OrdClientOptions {
  /** ord server root, e.g. http://127.0.0.1:80 */
  baseUrl?: string;
  /** injectable for tests; defaults to the global fetch */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export class OrdClient {
  readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: OrdClientOptions = {}) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl ?? DEFAULT_ORD_URL);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /** Server installation and index status. */
  async status(): Promise<JsonValue> {
    return this.get<JsonValue>("/status");
  }

  /** Latest indexed block height. */
  async blockCount(): Promise<number> {
    const body = await this.get<unknown>("/blockcount");
    if (!Number.isInteger(body) || (body as number) < 0) {
      throw new ChainError("ord returned an invalid block count", "ord_bad_response");
    }
    return body as number;
  }

  /** The latest 100 blocks and their featured inscriptions. */
  async blocks(): Promise<JsonValue> {
    return this.get<JsonValue>("/blocks");
  }

  /** A block by height or display hash. */
  async block(hashOrHeight: string | number): Promise<JsonValue> {
    return this.get<JsonValue>(`/block/${blockId(hashOrHeight)}`);
  }

  /** A transaction, including any inscriptions and Runestone data ord indexed. */
  async transaction(txid: string): Promise<JsonValue> {
    return this.get<JsonValue>(`/tx/${requireTxid(txid)}`);
  }

  /** Decoded transaction fields, including Runestone data, from `/decode`. */
  async decode(txid: string): Promise<JsonValue> {
    return this.get<JsonValue>(`/decode/${requireTxid(txid)}`);
  }

  /** Assets held by an address. Requires ord's `--index-addresses`. */
  async address(address: string): Promise<JsonValue> {
    const value = requireSubject(address, "Bitcoin address");
    return this.get<JsonValue>(`/address/${encodeURIComponent(value)}`);
  }

  /** One rune by spaced name or rune ID. Requires ord's `--index-runes`. */
  async rune(rune: string): Promise<JsonValue> {
    const value = requireSubject(rune, "rune");
    return this.get<JsonValue>(`/rune/${encodeURIComponent(value)}`);
  }

  /** The latest 100 runes, or one page of 100. Requires `--index-runes`. */
  async runes(page?: number): Promise<JsonValue> {
    if (page === undefined) return this.get<JsonValue>("/runes");
    if (!Number.isSafeInteger(page) || page < 0) {
      throw new ChainError(`ord rune page must be a non-negative integer, got ${page}`, "bad_request");
    }
    return this.get<JsonValue>(`/runes/${page}`);
  }

  /** One inscription by ID (`<txid>i<n>`). */
  async inscription(id: string): Promise<JsonValue> {
    const value = id.trim();
    if (!INSCRIPTION_ID_PATTERN.test(value)) {
      throw new ChainError(
        `inscription id must look like <64-hex-txid>i<number>, got ${JSON.stringify(id)}`,
        "bad_request",
      );
    }
    return this.get<JsonValue>(`/inscription/${value.toLowerCase()}`);
  }

  /** One output by outpoint (`<txid>:<vout>`). */
  async output(outpoint: string): Promise<JsonValue> {
    const value = outpoint.trim();
    const match = OUTPOINT_PATTERN.exec(value);
    if (!match) {
      throw new ChainError(
        `outpoint must look like <64-hex-txid>:<vout>, got ${JSON.stringify(outpoint)}`,
        "bad_request",
      );
    }
    const vout = Number(match[2]);
    if (!Number.isSafeInteger(vout) || vout > 0xffffffff) {
      throw new ChainError(`outpoint vout must be a uint32, got ${JSON.stringify(outpoint)}`, "bad_request");
    }
    return this.get<JsonValue>(`/output/${match[1]!.toLowerCase()}:${vout}`);
  }

  private async get<T>(path: string): Promise<T> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const name = (error as Error).name;
      if (name === "TimeoutError" || name === "AbortError") {
        throw new ChainError(`ord did not answer within ${this.timeoutMs} ms`, "ord_timeout");
      }
      throw new ChainError(
        `cannot reach ord at ${this.baseUrl}: ${(error as Error).message}`,
        "ord_unreachable",
      );
    }

    const text = await response.text();
    if (!response.ok) {
      throw new ChainError(describeFailure(response.status, text), statusCode(response.status));
    }

    try {
      return JSON.parse(text) as T;
    } catch {
      throw new ChainError("ord returned a non-JSON response", "ord_bad_response");
    }
  }
}

export function createOrdClient(
  env: NodeJS.ProcessEnv = process.env,
  options: OrdClientOptions = {},
): OrdClient {
  const baseUrl = options.baseUrl ?? env.ORD_SERVER_URL ?? DEFAULT_ORD_URL;
  return new OrdClient({ ...options, baseUrl });
}

function normalizeBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ChainError(
      `ord URL must be an absolute http(s) URL, got ${JSON.stringify(value)}`,
      "bad_flag",
    );
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ChainError(`ord URL must use http or https, got ${JSON.stringify(value)}`, "bad_flag");
  }
  if (url.search !== "" || url.hash !== "") {
    throw new ChainError("ord URL must not include a query or fragment", "bad_flag");
  }
  if (url.username !== "" || url.password !== "") {
    throw new ChainError("ord URL must not include credentials", "bad_flag");
  }
  url.pathname = url.pathname.replace(/\/+$/, "");
  return url.toString().replace(/\/+$/, "");
}

function blockId(value: string | number): string {
  // Check the hash first: a 64-character hash can consist only of digits and
  // must not be mistaken for a height.
  if (typeof value === "string" && HEX32_PATTERN.test(value)) return value.toLowerCase();
  if (typeof value === "number" || /^\d+$/.test(value)) {
    const height = Number(value);
    if (!Number.isSafeInteger(height) || height < 0 || height > 0xffffffff) {
      throw new ChainError(
        `block height must be a non-negative integer, got ${JSON.stringify(value)}`,
        "bad_request",
      );
    }
    return String(height);
  }
  throw new ChainError(
    `block must be a height or a 64-character hash, got ${JSON.stringify(value)}`,
    "bad_request",
  );
}

function requireTxid(value: string): string {
  const txid = value.trim();
  if (!HEX32_PATTERN.test(txid)) {
    throw new ChainError(
      `Bitcoin transaction id must be 64 hex characters, got ${JSON.stringify(value)}`,
      "bad_request",
    );
  }
  return txid.toLowerCase();
}

function requireSubject(value: string, label: string): string {
  const subject = value.trim();
  if (subject.length === 0 || subject.length > 128 || /[\s/?#]/.test(subject)) {
    throw new ChainError(`${label} must be one path-safe value, got ${JSON.stringify(value)}`, "bad_request");
  }
  return subject;
}

function describeFailure(status: number, body: string): string {
  if (status === 401 || status === 403) return `ord rejected the request (HTTP ${status})`;
  if (status === 404) return "ord has no record of that (HTTP 404)";
  if (status === 429) return "ord rate limit reached (HTTP 429)";
  if (status === 503) {
    const detail = body.trim().slice(0, 200);
    return detail.length > 0
      ? `ord is not ready (HTTP 503): ${detail}`
      : "ord is not ready (HTTP 503)";
  }
  const detail = body.trim().slice(0, 200);
  return detail.length > 0
    ? `ord request failed with HTTP ${status}: ${detail}`
    : `ord request failed with HTTP ${status}`;
}

function statusCode(status: number): string {
  if (status === 401 || status === 403) return "ord_unauthorized";
  if (status === 404) return "not_found";
  if (status === 429) return "ord_rate_limited";
  return "ord_error";
}
