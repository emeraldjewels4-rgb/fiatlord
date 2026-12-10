/**
 * Read-only client for a Dogecoin Core JSON-RPC endpoint.
 *
 * Dogecoin is a separate network. This client does not run a node, hold a key,
 * sign or submit transactions, mine, or touch this chain's consensus. It reads
 * public chain and mempool data only.
 *
 * The default endpoint is Tatum's public Dogecoin mainnet gateway. That gateway
 * needs no key today but allows about five requests per minute, so each command
 * makes as few calls as it can. Set `DOGECOIN_RPC_URL` for your own node.
 */

import type { JsonValue } from "./encoding.ts";
import { ChainError } from "./errors.ts";
import { ReadOnlyJsonClient } from "./read-only-json.ts";
import type { ReadOnlyJsonProfile } from "./read-only-json.ts";

export const DEFAULT_DOGECOIN_URL = "https://dogecoin-mainnet.gateway.tatum.io";
const DEFAULT_TIMEOUT_MS = 15_000;
const HEX32_PATTERN = /^[0-9a-f]{64}$/i;

const DOGECOIN_PROFILE = {
  service: "Dogecoin RPC",
  codes: {
    timeout: "dogecoin_timeout",
    unreachable: "dogecoin_unreachable",
    badResponse: "dogecoin_bad_response",
    unauthorized: "dogecoin_unauthorized",
    rateLimited: "dogecoin_rate_limited",
    notFound: "not_found",
    error: "dogecoin_error",
  },
  notFoundMessage: "the Dogecoin RPC has no such endpoint (HTTP 404)",
  failureMessage: (status) =>
    status === 429
      ? "the Dogecoin RPC rate limit is reached (HTTP 429); the public gateway allows about 5 requests per minute"
      : undefined,
} satisfies ReadOnlyJsonProfile;

export interface DogecoinClientOptions {
  /** Endpoint root, default https://dogecoin-mainnet.gateway.tatum.io */
  baseUrl?: string;
  /** Injectable for tests; defaults to the global fetch */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export class DogecoinClient {
  readonly baseUrl: string;
  private readonly reader: ReadOnlyJsonClient;

  constructor(options: DogecoinClientOptions = {}) {
    this.reader = new ReadOnlyJsonClient({
      ...DOGECOIN_PROFILE,
      baseUrl: options.baseUrl ?? DEFAULT_DOGECOIN_URL,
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
      throw new ChainError("Dogecoin RPC returned an invalid block count", "dogecoin_bad_response");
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
        throw new ChainError(
          "Dogecoin RPC returned an invalid block hash",
          "dogecoin_bad_response",
        );
      }
      hash = resolved.toLowerCase();
    } else {
      hash = target;
    }

    const block = await this.call<JsonValue>("getblock", [hash, 1], signal);
    if (typeof block !== "object" || block === null) {
      throw new ChainError("Dogecoin RPC returned an invalid block", "dogecoin_bad_response");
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
        "Dogecoin RPC returned an unexpected JSON-RPC response",
        "dogecoin_bad_response",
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
      throw new ChainError(`Dogecoin RPC: ${message}`, "dogecoin_error");
    }

    if (!("result" in body)) {
      throw new ChainError("Dogecoin RPC returned no result", "dogecoin_bad_response");
    }
    return (body as { result: T }).result;
  }
}

export function createDogecoinClient(
  env: NodeJS.ProcessEnv = process.env,
  options: DogecoinClientOptions = {},
): DogecoinClient {
  const baseUrl = options.baseUrl ?? env.DOGECOIN_RPC_URL ?? DEFAULT_DOGECOIN_URL;
  return new DogecoinClient({ ...options, baseUrl });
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
