/**
 * Bitcoin mainnet, read-only, over the Electrum protocol.
 *
 * The Tatum mainnet Electrs gateway is JSON-RPC over POST, not Esplora REST:
 * its root answers 405 to a GET, and `server.version` reports `electrs/0.12.1`.
 * So this client speaks Electrum methods (`blockchain.headers.subscribe`,
 * `blockchain.transaction.get`, ...) and never assumes a REST shape.
 *
 * Nothing here signs, broadcasts or watches a Bitcoin wallet: these are
 * lookups, used by the CLI, and the node never calls them. Bitcoin data is not
 * part of this chain's ledger and cannot influence its consensus.
 *
 * The gateway allows five requests a minute without a key, so a command makes
 * one request and a 429 is reported, never retried. Set TATUM_API_KEY (sent as
 * x-api-key) or BITCOIN_API_KEY to raise the limit. BITCOIN_RPC_URL points the
 * client at another Electrum server, including a local electrs.
 *
 * Electrum indexes by scripthash - sha256(scriptPubKey), byte-reversed, hex -
 * not by address, so the balance/utxo/history calls take a scripthash. Turning
 * an address into one means decoding bech32/base58 and building the script for
 * each address type; this client does not pretend to do that.
 */

import { bytesToHex, doubleSha256Hex, hexToBytes } from "./crypto.ts";
import type { JsonValue } from "./encoding.ts";
import { ChainError } from "./errors.ts";

export const DEFAULT_BITCOIN_RPC_URL = "https://bitcoin-mainnet-electrs.gateway.tatum.io";
const DEFAULT_TIMEOUT_MS = 15_000;
const HEX32_PATTERN = /^[0-9a-f]{64}$/i;
const HEADER_HEX_LENGTH = 160;

export interface ElectrsClientOptions {
  baseUrl?: string;
  /** sent as x-api-key, which is what Tatum's gateway expects */
  apiKey?: string;
  /** injectable for tests; defaults to the global fetch */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface BitcoinTip {
  height: number;
  header: string;
  /** display hash: double-SHA256 of the header, byte-reversed */
  hash: string;
}

export interface FeeEstimate {
  blocks: number;
  /** BTC per 1000 virtual bytes, as Electrum reports it */
  btcPerKB: number;
  satPerVByte: number;
}

export class ElectrsClient {
  private readonly baseUrl: string;
  private readonly apiKey: string | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private nextId = 1;

  constructor(options: ElectrsClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? DEFAULT_BITCOIN_RPC_URL).replace(/\/+$/, "");
    this.apiKey = options.apiKey;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /** One Electrum request. Returns the JSON-RPC `result`. */
  async call<T = JsonValue>(method: string, params: unknown[] = []): Promise<T> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json",
    };
    if (this.apiKey) headers["x-api-key"] = this.apiKey;

    let response: Response;
    try {
      response = await this.fetchImpl(this.baseUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: this.nextId++, method, params }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const name = (error as Error).name;
      if (name === "TimeoutError" || name === "AbortError") {
        throw new ChainError(
          `Bitcoin RPC did not answer within ${this.timeoutMs} ms`,
          "bitcoin_timeout",
        );
      }
      throw new ChainError(`cannot reach Bitcoin RPC: ${(error as Error).message}`, "bitcoin_unreachable");
    }

    const text = await response.text();
    if (!response.ok) {
      throw new ChainError(describeFailure(response.status, text), statusCode(response.status));
    }

    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new ChainError("Bitcoin RPC returned a non-JSON response", "bitcoin_bad_response");
    }
    if (typeof body !== "object" || body === null) {
      throw new ChainError("Bitcoin RPC returned an unexpected response", "bitcoin_bad_response");
    }

    const error = (body as { error?: unknown }).error;
    if (error !== undefined && error !== null) {
      throw new ChainError(describeRpcError(method, error), "bitcoin_rpc_error");
    }
    return (body as { result: T }).result;
  }

  async serverVersion(): Promise<JsonValue> {
    return this.call("server.version", ["loveriver-entangle", "1.4"]);
  }

  /** Tip height, raw 80-byte header and its display hash, in one request. */
  async tip(): Promise<BitcoinTip> {
    const result = await this.call<{ height?: unknown; hex?: unknown }>(
      "blockchain.headers.subscribe",
    );

    const height = result?.height;
    const header = result?.hex;
    if (!Number.isInteger(height) || (height as number) < 0) {
      throw new ChainError("Bitcoin RPC returned no tip height", "bitcoin_bad_response");
    }
    if (typeof header !== "string" || !/^[0-9a-f]+$/i.test(header)) {
      throw new ChainError("Bitcoin RPC returned no tip header", "bitcoin_bad_response");
    }

    return {
      height: height as number,
      header,
      hash: blockHashFromHeader(header),
    };
  }

  /** Raw 80-byte header of a block, hex. */
  async blockHeader(height: number): Promise<string> {
    if (!Number.isInteger(height) || height < 0) {
      throw new ChainError(
        `bitcoin block height must be a non-negative integer, got ${String(height)}`,
        "bad_request",
      );
    }
    const header = await this.call<unknown>("blockchain.block.header", [height]);
    if (typeof header !== "string" || !/^[0-9a-f]+$/i.test(header)) {
      throw new ChainError(`Bitcoin RPC returned no header for block ${height}`, "bitcoin_bad_response");
    }
    return header;
  }

  /** A transaction, verbose JSON by default or raw hex when `verbose` is false. */
  async transaction(txid: string, verbose = true): Promise<JsonValue> {
    const id = requireTxid(txid);
    return this.call<JsonValue>("blockchain.transaction.get", [id, verbose]);
  }

  /** Fee estimate converted to the sat/vB unit Bitcoin wallets show. */
  async fees(targetBlocks = 2): Promise<FeeEstimate> {
    if (!Number.isInteger(targetBlocks) || targetBlocks < 1) {
      throw new ChainError(
        `confirmation target must be a positive integer, got ${String(targetBlocks)}`,
        "bad_request",
      );
    }
    const result = await this.call<unknown>("blockchain.estimatefee", [targetBlocks]);
    if (typeof result !== "number" || !Number.isFinite(result) || result <= 0) {
      throw new ChainError(
        `Bitcoin RPC has no fee estimate for ${targetBlocks} block(s)`,
        "bitcoin_no_estimate",
      );
    }
    return {
      blocks: targetBlocks,
      btcPerKB: result,
      satPerVByte: Math.round((result * 100_000_000) / 1000 * 100) / 100,
    };
  }

  async feeHistogram(): Promise<JsonValue> {
    return this.call("mempool.get_fee_histogram");
  }

  async scripthashBalance(scripthash: string): Promise<JsonValue> {
    return this.call("blockchain.scripthash.get_balance", [requireScripthash(scripthash)]);
  }

  async scripthashUtxos(scripthash: string): Promise<JsonValue> {
    return this.call("blockchain.scripthash.listunspent", [requireScripthash(scripthash)]);
  }

  async scripthashHistory(scripthash: string): Promise<JsonValue> {
    return this.call("blockchain.scripthash.get_history", [requireScripthash(scripthash)]);
  }
}

/**
 * Build the client from the environment. A key is optional because the gateway
 * answers without one, just at five requests a minute.
 */
export function createElectrsClient(
  env: NodeJS.ProcessEnv = process.env,
  options: Omit<ElectrsClientOptions, "apiKey" | "baseUrl"> & {
    apiKey?: string;
    baseUrl?: string;
  } = {},
): ElectrsClient {
  const baseUrl = options.baseUrl ?? env.BITCOIN_RPC_URL ?? DEFAULT_BITCOIN_RPC_URL;
  const apiKey = options.apiKey ?? env.BITCOIN_API_KEY ?? env.TATUM_API_KEY;
  return new ElectrsClient({ ...options, baseUrl, apiKey });
}

/** Display hash of a serialised Bitcoin header: double SHA-256, byte-reversed. */
export function blockHashFromHeader(headerHex: string): string {
  if (headerHex.length !== HEADER_HEX_LENGTH) {
    throw new ChainError(
      `bitcoin header must be ${HEADER_HEX_LENGTH} hex characters, got ${headerHex.length}`,
      "bad_request",
    );
  }
  const digest = hexToBytes(doubleSha256Hex(hexToBytes(headerHex)));
  return bytesToHex(digest.reverse());
}

function requireScripthash(value: string | undefined): string {
  if (!value || !HEX32_PATTERN.test(value.trim())) {
    throw new ChainError(
      "an Electrum scripthash is required: sha256(scriptPubKey), byte-reversed, 64 hex characters",
      "bad_request",
    );
  }
  return value.trim();
}

function requireTxid(value: string | undefined): string {
  if (!value || !HEX32_PATTERN.test(value.trim())) {
    throw new ChainError(
      `bitcoin transaction id must be 64 hex characters, got ${JSON.stringify(value)}`,
      "bad_request",
    );
  }
  return value.trim();
}

function describeRpcError(method: string, error: unknown): string {
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  const message = typeof error === "object" && error !== null ? (error as { message?: unknown }).message : undefined;

  if (code === -32601) return `Bitcoin RPC does not support ${method}`;
  if (typeof message === "string") {
    return `Bitcoin RPC: ${message}${typeof code === "number" ? ` (code ${code})` : ""}`;
  }
  return `Bitcoin RPC rejected ${method}`;
}

function describeFailure(status: number, body: string): string {
  if (status === 401 || status === 403) {
    return `Bitcoin RPC rejected the request (HTTP ${status}). Set TATUM_API_KEY or BITCOIN_API_KEY if this endpoint needs a key.`;
  }
  if (status === 404) return "Bitcoin RPC has no record of that (HTTP 404)";
  if (status === 429) {
    return "Bitcoin RPC rate limit reached (HTTP 429). This gateway allows 5 requests a minute without a key; set TATUM_API_KEY or BITCOIN_API_KEY to raise it.";
  }

  const detail = body.trim().slice(0, 200);
  return detail.length > 0
    ? `Bitcoin RPC request failed with HTTP ${status}: ${detail}`
    : `Bitcoin RPC request failed with HTTP ${status}`;
}

function statusCode(status: number): string {
  if (status === 401 || status === 403) return "bitcoin_unauthorized";
  if (status === 404) return "not_found";
  if (status === 429) return "bitcoin_rate_limited";
  return "bitcoin_error";
}
