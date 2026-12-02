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

export const DEFAULT_MONERO_URL = "http://127.0.0.1:18081";
const DEFAULT_TIMEOUT_MS = 15_000;
const HEX32_PATTERN = /^[0-9a-f]{64}$/i;

export interface MoneroDaemonClientOptions {
  /** daemon root or JSON-RPC URL, e.g. http://127.0.0.1:18081 */
  baseUrl?: string;
  /** injectable for tests; defaults to the global fetch */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export class MoneroDaemonClient {
  readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: MoneroDaemonClientOptions = {}) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl ?? DEFAULT_MONERO_URL);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /** Daemon height, sync state, network, difficulty and peer counts. */
  async info(): Promise<JsonValue> {
    return this.jsonRpc<JsonValue>("get_info");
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

  private async jsonRpc<T>(method: string, params?: Record<string, unknown>): Promise<T> {
    const body = await this.post("/json_rpc", {
      jsonrpc: "2.0",
      id: "0",
      method,
      ...(params === undefined ? {} : { params }),
    });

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

  private async post(path: string, body: unknown): Promise<unknown> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const name = (error as Error).name;
      if (name === "TimeoutError" || name === "AbortError") {
        throw new ChainError(`monerod did not answer within ${this.timeoutMs} ms`, "monero_timeout");
      }
      throw new ChainError(
        `cannot reach monerod at ${this.baseUrl}: ${(error as Error).message}`,
        "monero_unreachable",
      );
    }

    const text = await response.text();
    if (!response.ok) {
      throw new ChainError(describeFailure(response.status, text), statusCode(response.status));
    }

    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new ChainError("monerod returned a non-JSON response", "monero_bad_response");
    }
  }
}

export function createMoneroDaemonClient(
  env: NodeJS.ProcessEnv = process.env,
  options: MoneroDaemonClientOptions = {},
): MoneroDaemonClient {
  const baseUrl = options.baseUrl ?? env.MONERO_RPC_URL ?? DEFAULT_MONERO_URL;
  return new MoneroDaemonClient({ ...options, baseUrl });
}

function normalizeBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ChainError(
      `Monero RPC URL must be an absolute http(s) URL, got ${JSON.stringify(value)}`,
      "bad_flag",
    );
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ChainError(
      `Monero RPC URL must use http or https, got ${JSON.stringify(value)}`,
      "bad_flag",
    );
  }
  if (url.search !== "" || url.hash !== "") {
    throw new ChainError("Monero RPC URL must not include a query or fragment", "bad_flag");
  }
  if (url.username !== "" || url.password !== "") {
    throw new ChainError("Monero RPC URL must not include credentials", "bad_flag");
  }
  url.pathname = url.pathname.replace(/\/json_rpc\/?$/i, "").replace(/\/+$/, "");
  return url.toString().replace(/\/+$/, "");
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

function describeFailure(status: number, body: string): string {
  if (status === 401 || status === 403) return `monerod rejected the request (HTTP ${status})`;
  if (status === 404) return "monerod has no such RPC endpoint (HTTP 404)";
  if (status === 429) return "monerod rate limit reached (HTTP 429)";
  if (status === 503) return "monerod is not ready (HTTP 503)";
  const detail = body.trim().slice(0, 200);
  return detail.length > 0
    ? `monerod request failed with HTTP ${status}: ${detail}`
    : `monerod request failed with HTTP ${status}`;
}

function statusCode(status: number): string {
  if (status === 401 || status === 403) return "monero_unauthorized";
  if (status === 404) return "not_found";
  if (status === 429) return "monero_rate_limited";
  return "monero_error";
}
