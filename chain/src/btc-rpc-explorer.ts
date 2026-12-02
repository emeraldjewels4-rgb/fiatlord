/**
 * Read-only client for a self-hosted btc-rpc-explorer.
 *
 * btc-rpc-explorer is a separate Node application that serves a JSON API at
 * `<base>/api/*` on top of Bitcoin Core RPC. This client only calls that API;
 * it does not run the explorer, talk to bitcoind, or index Bitcoin data. The
 * node itself never loads this module.
 *
 * The explorer's default bind is 127.0.0.1:3002. A non-root base path is
 * supported because btc-rpc-explorer's BTCEXP_BASEURL mounts both the UI and
 * its API under the same prefix. A protected instance can use HTTP Basic auth;
 * the optional credentials come from the environment and are never put in the
 * URL or logged. Authenticated requests also suppress upstream error bodies, so
 * a hostile instance cannot echo the Authorization header into an error.
 */

import type { JsonValue } from "./encoding.ts";
import { ChainError } from "./errors.ts";
import { ReadOnlyJsonClient } from "./read-only-json.ts";
import type { ReadOnlyJsonProfile } from "./read-only-json.ts";

export const DEFAULT_BTC_RPC_EXPLORER_URL = "http://127.0.0.1:3002";
const DEFAULT_BASIC_AUTH_USERNAME = "btc-rpc-explorer";
const HEX32_PATTERN = /^[0-9a-f]{64}$/i;

const EXPLORER_PROFILE = {
  service: "btc-rpc-explorer",
  codes: {
    timeout: "explorer_timeout",
    unreachable: "explorer_unreachable",
    badResponse: "explorer_bad_response",
    unauthorized: "explorer_unauthorized",
    rateLimited: "explorer_rate_limited",
    notFound: "not_found",
    error: "explorer_error",
  },
  notFoundMessage: "btc-rpc-explorer has no record of that (HTTP 404)",
  unauthorizedHint:
    "; check BITCOIN_EXPLORER_USERNAME and BITCOIN_EXPLORER_PASSWORD if the instance is protected",
  credentialsHint: "use BITCOIN_EXPLORER_USERNAME and BITCOIN_EXPLORER_PASSWORD instead",
} satisfies ReadOnlyJsonProfile;

export interface BtcRpcExplorerClientOptions {
  /** UI root, e.g. http://127.0.0.1:3002 or https://example/explorer/ */
  baseUrl?: string;
  /** Optional HTTP Basic username; defaults to "btc-rpc-explorer" when only a password is set. */
  username?: string;
  /** Optional HTTP Basic password; omit both credentials for an unprotected instance. */
  password?: string;
  /** injectable for tests; defaults to the global fetch */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface BtcRpcExplorerTip {
  height: number;
  hash: string;
}

export class BtcRpcExplorerClient {
  readonly baseUrl: string;
  private readonly reader: ReadOnlyJsonClient;

  constructor(options: BtcRpcExplorerClientOptions = {}) {
    const authorization = basicAuthorization(options.username, options.password);
    this.reader = new ReadOnlyJsonClient({
      ...EXPLORER_PROFILE,
      baseUrl: options.baseUrl ?? DEFAULT_BTC_RPC_EXPLORER_URL,
      fetchImpl: options.fetchImpl,
      timeoutMs: options.timeoutMs,
      headers: authorization ? { authorization } : undefined,
      includeResponseBody: authorization === null,
    });
    this.baseUrl = this.reader.baseUrl;
  }

  /** Tip height and hash from `/api/blocks/tip`. */
  async tip(): Promise<BtcRpcExplorerTip> {
    const body = await this.get<{ height?: unknown; hash?: unknown }>("/api/blocks/tip");
    const height = body.height;
    const hash = body.hash;
    if (!Number.isInteger(height) || (height as number) < 0) {
      throw new ChainError("btc-rpc-explorer returned no tip height", "explorer_bad_response");
    }
    if (typeof hash !== "string" || !HEX32_PATTERN.test(hash)) {
      throw new ChainError("btc-rpc-explorer returned no tip hash", "explorer_bad_response");
    }
    return { height: height as number, hash: hash.toLowerCase() };
  }

  /** A block by height or display hash. */
  async block(hashOrHeight: string | number): Promise<JsonValue> {
    return this.get<JsonValue>(`/api/block/${blockId(hashOrHeight)}`);
  }

  /** A block header by height or display hash. */
  async blockHeader(hashOrHeight: string | number): Promise<JsonValue> {
    return this.get<JsonValue>(`/api/block/header/${blockId(hashOrHeight)}`);
  }

  /** A transaction with the explorer's input and fee annotations. */
  async transaction(txid: string): Promise<JsonValue> {
    return this.get<JsonValue>(`/api/tx/${requireTxid(txid)}`);
  }

  /** Address details, including the explorer's Electrum scripthash. */
  async address(address: string): Promise<JsonValue> {
    const value = address.trim();
    if (value.length === 0 || value.length > 128 || /[\s/?#]/.test(value)) {
      throw new ChainError(
        `Bitcoin address must be a single address, got ${JSON.stringify(address)}`,
        "bad_request",
      );
    }
    return this.get<JsonValue>(`/api/address/${encodeURIComponent(value)}`);
  }

  /** Mempool fee estimates from `/api/mempool/fees`. */
  async fees(): Promise<JsonValue> {
    return this.get<JsonValue>("/api/mempool/fees");
  }

  private async get<T>(path: string): Promise<T> {
    const body = await this.reader.get<unknown>(path);
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      throw new ChainError(
        "btc-rpc-explorer returned an unexpected response",
        "explorer_bad_response",
      );
    }
    if ((body as { success?: unknown }).success === false) {
      const error = (body as { error?: unknown }).error;
      throw new ChainError(
        `btc-rpc-explorer: ${typeof error === "string" ? error : "request failed"}`,
        "explorer_error",
      );
    }
    return body as T;
  }
}

export function createBtcRpcExplorerClient(
  env: NodeJS.ProcessEnv = process.env,
  options: BtcRpcExplorerClientOptions = {},
): BtcRpcExplorerClient {
  const baseUrl = options.baseUrl ?? env.BITCOIN_EXPLORER_URL ?? DEFAULT_BTC_RPC_EXPLORER_URL;
  const username = options.username ?? env.BITCOIN_EXPLORER_USERNAME;
  const password = options.password ?? env.BITCOIN_EXPLORER_PASSWORD;
  return new BtcRpcExplorerClient({ ...options, baseUrl, username, password });
}

function basicAuthorization(username?: string, password?: string): string | null {
  const user = username?.trim() ?? "";
  const pass = password ?? "";
  if (user === "" && pass === "") return null;
  if (pass === "") {
    throw new ChainError(
      "BITCOIN_EXPLORER_PASSWORD is required when BITCOIN_EXPLORER_USERNAME is set",
      "bad_flag",
    );
  }
  if (user.includes(":")) {
    throw new ChainError("BITCOIN_EXPLORER_USERNAME must not contain a colon", "bad_flag");
  }
  const name = user === "" ? DEFAULT_BASIC_AUTH_USERNAME : user;
  return `Basic ${Buffer.from(`${name}:${pass}`).toString("base64")}`;
}

function blockId(value: string | number): string {
  // Check the 64-character hash first: a hash may consist only of decimal
  // digits even though it is not a height.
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
  if (!HEX32_PATTERN.test(value.trim())) {
    throw new ChainError(
      `Bitcoin transaction id must be 64 hex characters, got ${JSON.stringify(value)}`,
      "bad_request",
    );
  }
  return value.trim().toLowerCase();
}
