/**
 * Read-only client for the Ordiscan Ordinals / Bitcoin Electrs JSON-RPC gateway.
 *
 * The default endpoint is Tatum's public Bitcoin mainnet Electrs gateway. That
 * gateway needs no key today but allows about five requests per minute, so
 * callers should make as few calls as they can. Set `ORDISCAN_RPC_URL` for a
 * different endpoint.
 *
 * Only read methods are allowed. Broadcast, subscription and wallet methods are
 * never sent by this client.
 */

import type { JsonValue } from "./encoding.ts";
import { ChainError } from "./errors.ts";
import { ReadOnlyJsonClient } from "./read-only-json.ts";
import type { ReadOnlyJsonProfile } from "./read-only-json.ts";

export const DEFAULT_ORDISCAN_RPC_URL =
  "https://bitcoin-mainnet-electrs.gateway.tatum.io";
const DEFAULT_TIMEOUT_MS = 15_000;
const HEX64_PATTERN = /^[0-9a-f]{64}$/i;

export const ORDISCAN_RPC_READ_METHODS = [
  "blockchain.address.decode",
  "blockchain.address.get_balance",
  "blockchain.address.get_history",
  "blockchain.address.get_mempool",
  "blockchain.address.listunspent",
  "blockchain.block.get",
  "blockchain.block.header",
  "blockchain.block.headers",
  "blockchain.estimatefee",
  "blockchain.headers.subscribe",
  "blockchain.headers.tip",
  "blockchain.relayfee",
  "blockchain.scripthash.get_balance",
  "blockchain.scripthash.get_history",
  "blockchain.scripthash.get_mempool",
  "blockchain.scripthash.listunspent",
  "blockchain.transaction.get",
  "blockchain.transaction.get_merkle",
  "blockchain.transaction.id_from_pos",
  "mempool.count",
  "mempool.get_fee_histogram",
  "server.banner",
  "server.donation_address",
  "server.features",
  "server.ping",
  "server.version",
] as const;

export type OrdiscanRpcReadMethod = (typeof ORDISCAN_RPC_READ_METHODS)[number];

const ALLOWED_METHODS = new Set<string>(ORDISCAN_RPC_READ_METHODS);

const ORDISCAN_RPC_PROFILE = {
  service: "Ordiscan Electrs RPC",
  codes: {
    timeout: "ordiscan_rpc_timeout",
    unreachable: "ordiscan_rpc_unreachable",
    badResponse: "ordiscan_rpc_bad_response",
    unauthorized: "ordiscan_rpc_unauthorized",
    rateLimited: "ordiscan_rpc_rate_limited",
    notFound: "not_found",
    error: "ordiscan_rpc_error",
  },
  notFoundMessage: "the Ordiscan Electrs RPC has no such endpoint (HTTP 404)",
  failureMessage: (status: number) =>
    status === 429
      ? "the Ordiscan Electrs RPC rate limit is reached (HTTP 429); the public gateway allows about 5 requests per minute"
      : undefined,
} satisfies ReadOnlyJsonProfile;

export interface OrdiscanRpcClientOptions {
  /** Endpoint root; defaults to Tatum's public Bitcoin mainnet Electrs gateway. */
  baseUrl?: string;
  /** Injectable for tests; defaults to the global fetch. */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface OrdiscanRpcStatus {
  url: string;
  readOnly: true;
  methods: readonly OrdiscanRpcReadMethod[];
}

export interface OrdiscanTip {
  height: number;
  hex: string;
}

export class OrdiscanRpcClient {
  readonly baseUrl: string;
  private readonly reader: ReadOnlyJsonClient;

  constructor(options: OrdiscanRpcClientOptions = {}) {
    this.reader = new ReadOnlyJsonClient({
      ...ORDISCAN_RPC_PROFILE,
      baseUrl: options.baseUrl ?? DEFAULT_ORDISCAN_RPC_URL,
      fetchImpl: options.fetchImpl,
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    });
    this.baseUrl = this.reader.baseUrl;
  }

  status(): OrdiscanRpcStatus {
    return {
      url: this.baseUrl,
      readOnly: true,
      methods: ORDISCAN_RPC_READ_METHODS,
    };
  }

  /** Call one allowlisted read-only Electrs JSON-RPC method. */
  async call<T = JsonValue>(
    methodInput: unknown,
    paramsInput: unknown = [],
    signal?: AbortSignal,
  ): Promise<T> {
    const method = typeof methodInput === "string" ? methodInput.trim() : "";
    if (method.length === 0) {
      throw new ChainError("method is required", "bad_request");
    }
    if (!ALLOWED_METHODS.has(method)) {
      throw new ChainError(
        `Ordiscan RPC method is not allowed or is write-only: ${method}`,
        "bad_request",
      );
    }
    if (!Array.isArray(paramsInput)) {
      throw new ChainError("params must be a JSON array", "bad_request");
    }
    if (paramsInput.length > 10) {
      throw new ChainError("params must have 10 entries or fewer", "bad_request");
    }

    const body = await this.reader.request<unknown>("", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params: paramsInput,
      }),
      ...(signal === undefined ? {} : { signal }),
    });

    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      throw new ChainError(
        "Ordiscan Electrs RPC returned an unexpected JSON-RPC response",
        "ordiscan_rpc_bad_response",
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
      throw new ChainError(`Ordiscan Electrs RPC: ${message}`, "ordiscan_rpc_error");
    }
    if (!("result" in body)) {
      throw new ChainError("Ordiscan Electrs RPC returned no result", "ordiscan_rpc_bad_response");
    }
    return (body as { result: T }).result;
  }

  /** Current Bitcoin chain tip header and height (`blockchain.headers.subscribe`). */
  async tip(signal?: AbortSignal): Promise<OrdiscanTip> {
    const result = await this.call<unknown>("blockchain.headers.subscribe", [], signal);
    if (
      typeof result !== "object" ||
      result === null ||
      Array.isArray(result) ||
      !Number.isSafeInteger((result as { height?: unknown }).height) ||
      (result as { height: number }).height < 0 ||
      typeof (result as { hex?: unknown }).hex !== "string"
    ) {
      throw new ChainError(
        "Ordiscan Electrs RPC returned an invalid chain tip",
        "ordiscan_rpc_bad_response",
      );
    }
    return {
      height: (result as { height: number }).height,
      hex: (result as { hex: string }).hex,
    };
  }

  /** Current Bitcoin block height. */
  async height(signal?: AbortSignal): Promise<number> {
    return (await this.tip(signal)).height;
  }

  /** Full raw block by height or 64-character hash (`blockchain.block.get`). */
  async block(heightOrHash: string | number, signal?: AbortSignal): Promise<JsonValue> {
    return this.call<JsonValue>("blockchain.block.get", [blockTarget(heightOrHash)], signal);
  }

  /** Transaction by id; verbose false returns raw hex (`blockchain.transaction.get`). */
  async transaction(
    txidInput: unknown,
    verbose = true,
    signal?: AbortSignal,
  ): Promise<JsonValue> {
    const txid = transactionId(txidInput);
    if (typeof verbose !== "boolean") {
      throw new ChainError("verbose must be a boolean", "bad_request");
    }
    return this.call<JsonValue>("blockchain.transaction.get", [txid, verbose], signal);
  }

  /** Address transaction history (`blockchain.address.get_history`). */
  async addressHistory(address: string, signal?: AbortSignal): Promise<JsonValue> {
    return this.call<JsonValue>("blockchain.address.get_history", [addressText(address)], signal);
  }

  /** Address unspent outputs (`blockchain.address.listunspent`). */
  async addressUtxos(address: string, signal?: AbortSignal): Promise<JsonValue> {
    return this.call<JsonValue>("blockchain.address.listunspent", [addressText(address)], signal);
  }
}

export function createOrdiscanRpcClient(
  env: NodeJS.ProcessEnv = process.env,
  options: OrdiscanRpcClientOptions = {},
): OrdiscanRpcClient {
  const baseUrl = options.baseUrl ?? env.ORDISCAN_RPC_URL ?? DEFAULT_ORDISCAN_RPC_URL;
  return new OrdiscanRpcClient({ ...options, baseUrl });
}

function blockTarget(value: string | number): number | string {
  if (typeof value === "string" && HEX64_PATTERN.test(value)) return value.toLowerCase();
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

function transactionId(value: unknown): string {
  const txid = typeof value === "string" ? value.trim() : "";
  if (!HEX64_PATTERN.test(txid)) {
    throw new ChainError("txid must be a 64-character hexadecimal hash", "bad_request");
  }
  return txid.toLowerCase();
}

function addressText(value: unknown): string {
  const address = typeof value === "string" ? value.trim() : "";
  if (address.length < 14 || address.length > 128 || /\s/.test(address)) {
    throw new ChainError("address must be a Bitcoin address", "bad_request");
  }
  return address;
}
