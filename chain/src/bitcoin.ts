/**
 * Read-only client for a Bitcoin Core JSON-RPC endpoint.
 *
 * Bitcoin is a separate network. This client does not run bitcoind, hold a key,
 * sign or submit transactions, mine, or touch this chain's consensus. It reads
 * public chain and mempool data only.
 *
 * The default endpoint is Tatum's Bitcoin mainnet gateway. Set
 * `BITCOIN_RPC_URL` for your own node or another network, and
 * `BITCOIN_RPC_API_KEY` when the gateway asks for a key. The key is sent as
 * `x-api-key`.
 */

import type { JsonValue } from "./encoding.ts";
import { ChainError } from "./errors.ts";
import { ReadOnlyJsonClient } from "./read-only-json.ts";
import type { ReadOnlyJsonProfile } from "./read-only-json.ts";

export const DEFAULT_BITCOIN_URL = "https://bitcoin-mainnet.gateway.tatum.io";
const DEFAULT_TIMEOUT_MS = 15_000;
const HEX32_PATTERN = /^[0-9a-f]{64}$/i;

const BITCOIN_PROFILE = {
  service: "Bitcoin RPC",
  codes: {
    timeout: "bitcoin_timeout",
    unreachable: "bitcoin_unreachable",
    badResponse: "bitcoin_bad_response",
    unauthorized: "bitcoin_unauthorized",
    rateLimited: "bitcoin_rate_limited",
    notFound: "not_found",
    error: "bitcoin_error",
  },
  notFoundMessage: "the Bitcoin RPC has no such endpoint (HTTP 404)",
  unauthorizedHint: "; set BITCOIN_RPC_API_KEY",
  failureMessage: (status) =>
    status === 429
      ? "the Bitcoin RPC rate limit is reached (HTTP 429); retry later or set BITCOIN_RPC_URL to your own node"
      : undefined,
} satisfies ReadOnlyJsonProfile;

export interface BitcoinClientOptions {
  /** Endpoint root, default https://bitcoin-mainnet.gateway.tatum.io */
  baseUrl?: string;
  /** Sent as x-api-key when set */
  apiKey?: string;
  /** Injectable for tests; defaults to the global fetch */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export class BitcoinClient {
  readonly baseUrl: string;
  private readonly reader: ReadOnlyJsonClient;

  constructor(options: BitcoinClientOptions = {}) {
    const apiKey = options.apiKey?.trim();
    this.reader = new ReadOnlyJsonClient({
      ...BITCOIN_PROFILE,
      baseUrl: options.baseUrl ?? DEFAULT_BITCOIN_URL,
      ...(apiKey ? { headers: { "x-api-key": apiKey } } : {}),
      fetchImpl: options.fetchImpl,
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    });
    this.baseUrl = this.reader.baseUrl;
  }

  /** Chain, height, best block, difficulty and sync state (`getblockchaininfo`). */
  async info(signal?: AbortSignal): Promise<JsonValue> {
    return this.call<JsonValue>("getblockchaininfo", undefined, signal);
  }

  /** Number of blocks in the longest chain (`getblockcount`). */
  async height(signal?: AbortSignal): Promise<number> {
    const count = await this.call<unknown>("getblockcount", undefined, signal);
    if (!Number.isSafeInteger(count) || (count as number) < 0) {
      throw new ChainError("Bitcoin RPC returned an invalid block count", "bitcoin_bad_response");
    }
    return count as number;
  }

  /**
   * A block by height or 64-hex hash, with its transaction ids.
   * A height costs two calls: `getblockhash`, then `getblock`.
   */
  async block(heightOrHash: string | number, signal?: AbortSignal): Promise<JsonValue> {
    const target = blockTarget(heightOrHash);
    let hash: string;
    if (typeof target === "number") {
      const resolved = await this.call<unknown>("getblockhash", [target], signal);
      if (typeof resolved !== "string" || !HEX32_PATTERN.test(resolved)) {
        throw new ChainError("Bitcoin RPC returned an invalid block hash", "bitcoin_bad_response");
      }
      hash = resolved.toLowerCase();
    } else {
      hash = target;
    }

    const block = await this.call<JsonValue>("getblock", [hash, 1], signal);
    if (typeof block !== "object" || block === null) {
      throw new ChainError("Bitcoin RPC returned an invalid block", "bitcoin_bad_response");
    }
    return block;
  }

  /** Mempool size, bytes and fee floor (`getmempoolinfo`). */
  async mempool(signal?: AbortSignal): Promise<JsonValue> {
    return this.call<JsonValue>("getmempoolinfo", undefined, signal);
  }

  private async call<T>(method: string, params?: unknown[], signal?: AbortSignal): Promise<T> {
    const body = await this.reader.request<unknown>("", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        ...(params === undefined ? {} : { params }),
      }),
      ...(signal === undefined ? {} : { signal }),
    });

    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      throw new ChainError(
        "Bitcoin RPC returned an unexpected JSON-RPC response",
        "bitcoin_bad_response",
      );
    }

    const error = (body as { error?: unknown }).error;
    if (error !== undefined && error !== null) {
      const message =
        typeof error === "object" && "message" in error
          ? String((error as { message?: unknown }).message)
          : typeof error === "string"
            ? error
            : "request failed";
      throw new ChainError(`Bitcoin RPC: ${message}`, "bitcoin_error");
    }

    if (!("result" in body)) {
      throw new ChainError("Bitcoin RPC returned no result", "bitcoin_bad_response");
    }
    return (body as { result: T }).result;
  }
}

export function createBitcoinClient(
  env: NodeJS.ProcessEnv = process.env,
  options: BitcoinClientOptions = {},
): BitcoinClient {
  const baseUrl = options.baseUrl ?? env.BITCOIN_RPC_URL ?? DEFAULT_BITCOIN_URL;
  const apiKey = options.apiKey ?? env.BITCOIN_RPC_API_KEY;
  return new BitcoinClient({
    ...options,
    baseUrl,
    ...(apiKey === undefined ? {} : { apiKey }),
  });
}

function blockTarget(value: string | number): number | string {
  if (typeof value === "string" && HEX32_PATTERN.test(value)) return value.toLowerCase();
  if (typeof value === "number" || /^\d+$/.test(value)) {
    const height = Number(value);
    if (!Number.isSafeInteger(height) || height < 0) {
      throw new ChainError(
        `block height must be a non-negative integer, got ${JSON.stringify(value)}`,
        "bad_request",
      );
    }
    return height;
  }
  throw new ChainError(
    `block must be a height or a 64-character hash, got ${JSON.stringify(value)}`,
    "bad_request",
  );
}
