/**
 * Read-only client for a Monero daemon's JSON-RPC interface.
 *
 * Monero is a separate network. This client does not run monerod, touch a
 * wallet, sign or submit transactions, mine, or affect this chain's consensus.
 * It reads the daemon's public chain and peer information only.
 *
 * monerod's unrestricted RPC defaults to `127.0.0.1:18081`; restricted RPC
 * commonly uses `18089`. The client accepts either root or a `/json_rpc` URL.
 */

import type { JsonValue } from "./encoding.ts";
import { ChainError } from "./errors.ts";
import { ReadOnlyJsonClient } from "./read-only-json.ts";
import type { ReadOnlyJsonProfile } from "./read-only-json.ts";

export const DEFAULT_MONERO_URL = "http://127.0.0.1:18081";
const DEFAULT_TIMEOUT_MS = 15_000;
const HEX32_PATTERN = /^[0-9a-f]{64}$/i;

const MONERO_PROFILE = {
  service: "monerod",
  codes: {
    timeout: "monero_timeout",
    unreachable: "monero_unreachable",
    badResponse: "monero_bad_response",
    unauthorized: "monero_unauthorized",
    rateLimited: "monero_rate_limited",
    notFound: "not_found",
    error: "monero_error",
  },
  notFoundMessage: "monerod has no such RPC endpoint (HTTP 404)",
  failureMessage: (status) =>
    status === 503 ? "monerod is not ready (HTTP 503)" : undefined,
} satisfies ReadOnlyJsonProfile;

export interface MoneroDaemonClientOptions {
  /** daemon root or JSON-RPC URL, e.g. http://127.0.0.1:18081 */
  baseUrl?: string;
  /** injectable for tests; defaults to the global fetch */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export class MoneroDaemonClient {
  readonly baseUrl: string;
  private readonly reader: ReadOnlyJsonClient;

  constructor(options: MoneroDaemonClientOptions = {}) {
    const baseUrl = (options.baseUrl ?? DEFAULT_MONERO_URL).replace(/\/json_rpc\/?$/i, "");
    this.reader = new ReadOnlyJsonClient({
      ...MONERO_PROFILE,
      baseUrl,
      fetchImpl: options.fetchImpl,
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    });
    this.baseUrl = this.reader.baseUrl;
  }

  /** Daemon height, sync state, network, difficulty and peer counts. */
  async info(signal?: AbortSignal): Promise<JsonValue> {
    return this.jsonRpc<JsonValue>("get_info", undefined, signal);
  }

  /** Number of blocks in the longest chain known to the daemon. */
  async blockCount(): Promise<number> {
    const result = await this.jsonRpc<{ count?: unknown }>("get_block_count");
    if (!Number.isSafeInteger(result.count) || (result.count as number) < 0) {
      throw new ChainError("monerod returned an invalid block count", "monero_bad_response");
    }
    return result.count as number;
  }

  /** A block header by height. */
  async header(height: number): Promise<JsonValue> {
    return this.jsonRpc<JsonValue>("get_block_header_by_height", {
      height: requireHeight(height),
    });
  }

  /** A full block by height or 64-hex hash. */
  async block(heightOrHash: string | number): Promise<JsonValue> {
    const target = blockTarget(heightOrHash);
    return this.jsonRpc<JsonValue>(
      "get_block",
      typeof target === "number" ? { height: target } : { hash: target },
    );
  }

  /** Per-byte fee estimate for the current chain state. */
  async fees(): Promise<JsonValue> {
    return this.jsonRpc<JsonValue>("get_fee_estimate");
  }

  /** Mempool size and fee statistics. */
  async mempool(): Promise<JsonValue> {
    return this.other<JsonValue>("/get_transaction_pool_stats");
  }

  /** Known white-list and gray-list peers. */
  async peers(): Promise<JsonValue> {
    return this.other<JsonValue>("/get_peer_list");
  }

  private async jsonRpc<T>(
    method: string,
    params?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<T> {
    const body = await this.post("/json_rpc", {
      jsonrpc: "2.0",
      id: "0",
      method,
      ...(params === undefined ? {} : { params }),
    }, signal);

    if (typeof body !== "object" || body === null) {
      throw new ChainError("monerod returned an unexpected JSON-RPC response", "monero_bad_response");
    }

    const error = (body as { error?: unknown }).error;
    if (typeof error === "object" && error !== null) {
      const message = (error as { message?: unknown }).message;
      throw new ChainError(
        `monerod: ${typeof message === "string" ? message : "request failed"}`,
        "monero_error",
      );
    }

    const result = (body as { result?: unknown }).result;
    if (typeof result !== "object" || result === null) {
      throw new ChainError("monerod returned no result", "monero_bad_response");
    }
    requireOk(result as { status?: unknown });
    return result as T;
  }

  private async other<T>(path: string): Promise<T> {
    const body = await this.post(path, {});
    if (typeof body !== "object" || body === null) {
      throw new ChainError("monerod returned an unexpected response", "monero_bad_response");
    }
    requireOk(body as { status?: unknown });
    return body as T;
  }

  private async post(path: string, body: unknown, signal?: AbortSignal): Promise<unknown> {
    return this.reader.request<unknown>(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });
  }
}

export function createMoneroDaemonClient(
  env: NodeJS.ProcessEnv = process.env,
  options: MoneroDaemonClientOptions = {},
): MoneroDaemonClient {
  const baseUrl = options.baseUrl ?? env.MONERO_RPC_URL ?? DEFAULT_MONERO_URL;
  return new MoneroDaemonClient({ ...options, baseUrl });
}

function requireHeight(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new ChainError(`block height must be a non-negative integer, got ${value}`, "bad_request");
  }
  return value;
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

function requireOk(body: { status?: unknown }): void {
  if (typeof body.status === "string" && body.status !== "OK") {
    throw new ChainError(`monerod: ${body.status}`, "monero_error");
  }
}
