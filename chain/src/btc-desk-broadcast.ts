/**
 * Broadcast lookup for a pending BTC desk payout attempt.
 *
 * A retry must not send NIGHTOWL twice. The lookup either finds the exact
 * attempt memo or proves that every block from the attempt start height to
 * the current head was scanned. Any gap, broken link or failed request gives
 * no proof and the desk fails closed.
 */

import { ChainError } from "./errors.ts";

const PAYOUT_ATTEMPT_MEMO_PREFIX = "nightowl-btc-desk-payout:";
const HEX64_PATTERN = /^[0-9a-f]{64}$/i;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_BLOCK_BATCH_SIZE = 32;

export type PayoutBroadcastScanResult =
  | { found: true; txid: string }
  | { found: false; fromHeight: number; toHeight: number; headHash: string };

export interface PayoutBroadcastLookup {
  headHeight(): Promise<number>;
  scan(attemptId: string, fromHeight: number): Promise<PayoutBroadcastScanResult>;
}

export interface RpcPayoutBroadcastLookupOptions {
  rpcUrl: string;
  blockBatchSize?: number;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function lookupError(message: string): ChainError {
  return new ChainError(message, "payout_lookup_failed");
}

function trimBaseUrl(value: string): string {
  return value.trim().replace(/\/+$/, "");
}

function nonceError(): ChainError {
  return new ChainError("payout lookup needs a non-empty attempt id", "bad_config");
}

function txMatchesMemo(entry: unknown, memo: string): string | null {
  if (!isRecord(entry)) return null;
  const tx = entry.tx;
  if (!isRecord(tx) || tx.memo !== memo) return null;
  const hash = typeof entry.hash === "string" ? entry.hash.trim() : "";
  if (!HEX64_PATTERN.test(hash)) {
    throw lookupError("payout lookup found a transaction with an invalid id");
  }
  return hash.toLowerCase();
}

async function getJson(
  baseUrl: string,
  path: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof timer.unref === "function") timer.unref();
  let response: Response;
  try {
    response = await fetchImpl(`${baseUrl}${path}`, {
      headers: { accept: "application/json" },
      signal: controller.signal,
    });
  } catch (error) {
    if (controller.signal.aborted) {
      throw lookupError(`payout lookup timed out after ${timeoutMs} ms`);
    }
    throw lookupError(
      `payout lookup failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    throw lookupError(`payout lookup failed with HTTP ${response.status}`);
  }
  try {
    return await response.json();
  } catch {
    throw lookupError("payout lookup response is not JSON");
  }
}

/**
 * Read-only lookup against the local chain node REST API.
 *
 * `scan` reads every block from `fromHeight` through the current head and the
 * mempool. A clear result is returned only after heights are contiguous,
 * parent hashes link and the last block hash matches the status head hash.
 */
export function createRpcPayoutBroadcastLookup(
  options: RpcPayoutBroadcastLookupOptions,
): PayoutBroadcastLookup {
  const rawUrl = typeof options?.rpcUrl === "string" ? options.rpcUrl.trim() : "";
  if (rawUrl === "") {
    throw new ChainError("payout lookup rpcUrl is required", "bad_config");
  }
  const baseUrl = trimBaseUrl(rawUrl);
  if (!/^https?:\/\//i.test(baseUrl)) {
    throw new ChainError("payout lookup rpcUrl must start with http:// or https://", "bad_config");
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  if (typeof fetchImpl !== "function") {
    throw new ChainError("payout lookup fetchImpl must be a function", "bad_config");
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new ChainError("payout lookup timeoutMs must be a positive whole number", "bad_config");
  }
  const blockBatchSize = options.blockBatchSize ?? DEFAULT_BLOCK_BATCH_SIZE;
  if (!Number.isSafeInteger(blockBatchSize) || blockBatchSize <= 0) {
    throw new ChainError(
      "payout lookup blockBatchSize must be a positive whole number",
      "bad_config",
    );
  }

  const readStatus = async (): Promise<{ height: number; headHash: string }> => {
    const body = await getJson(baseUrl, "/api/status", fetchImpl, timeoutMs);
    if (!isRecord(body)) throw lookupError("payout lookup status response is invalid");
    const height = body.height;
    const headHash = body.bestHash;
    if (typeof height !== "number" || !Number.isSafeInteger(height) || height < 0) {
      throw lookupError("payout lookup status has no valid height");
    }
    if (typeof headHash !== "string" || !HEX64_PATTERN.test(headHash)) {
      throw lookupError("payout lookup status has no valid head hash");
    }
    return { height, headHash: headHash.toLowerCase() };
  };

  const readMempool = async (memo: string): Promise<string | null> => {
    const body = await getJson(baseUrl, "/api/mempool", fetchImpl, timeoutMs);
    if (!isRecord(body) || !Array.isArray(body.transactions)) {
      throw lookupError("payout lookup mempool response is invalid");
    }
    for (const entry of body.transactions) {
      const txid = txMatchesMemo(entry, memo);
      if (txid !== null) return txid;
    }
    return null;
  };

  const readBlock = async (
    height: number,
  ): Promise<{ hash: string; prevHash: string; transactions: unknown[] }> => {
    const body = await getJson(baseUrl, `/api/block/${height}`, fetchImpl, timeoutMs);
    if (!isRecord(body)) throw lookupError(`payout lookup block ${height} is invalid`);
    if (body.height !== height) {
      throw lookupError(`payout lookup block ${height} has the wrong height`);
    }
    if (typeof body.hash !== "string" || !HEX64_PATTERN.test(body.hash)) {
      throw lookupError(`payout lookup block ${height} has no valid hash`);
    }
    if (typeof body.prevHash !== "string" || !HEX64_PATTERN.test(body.prevHash)) {
      throw lookupError(`payout lookup block ${height} has no valid parent hash`);
    }
    if (!Array.isArray(body.transactions)) {
      throw lookupError(`payout lookup block ${height} has no transaction list`);
    }
    return {
      hash: body.hash.toLowerCase(),
      prevHash: body.prevHash.toLowerCase(),
      transactions: body.transactions,
    };
  };

  return {
    async headHeight(): Promise<number> {
      const status = await readStatus();
      return status.height;
    },

    async scan(attemptId: string, fromHeight: number): Promise<PayoutBroadcastScanResult> {
      if (typeof attemptId !== "string" || attemptId.trim() === "") throw nonceError();
      if (!Number.isSafeInteger(fromHeight) || fromHeight < 0) {
        throw new ChainError("payout lookup fromHeight must be a non-negative whole number", "bad_config");
      }
      const memo = `${PAYOUT_ATTEMPT_MEMO_PREFIX}${attemptId.trim()}`;
      const status = await readStatus();
      if (fromHeight > status.height) {
        throw lookupError(
          `payout lookup start height ${fromHeight} is ahead of the node head ${status.height}`,
        );
      }

      const mempoolTxid = await readMempool(memo);
      if (mempoolTxid !== null) return { found: true, txid: mempoolTxid };

      let previousHash: string | null = null;
      let lastHash = "";
      for (let start = fromHeight; start <= status.height; start += blockBatchSize) {
        const end = Math.min(status.height, start + blockBatchSize - 1);
        const heights: number[] = [];
        for (let height = start; height <= end; height += 1) heights.push(height);
        const blocks = await Promise.all(heights.map((height) => readBlock(height)));
        for (const block of blocks) {
          if (previousHash !== null && block.prevHash !== previousHash) {
            throw lookupError("payout lookup block parent hash does not link");
          }
          previousHash = block.hash;
          lastHash = block.hash;
          for (const entry of block.transactions) {
            const txid = txMatchesMemo(entry, memo);
            if (txid !== null) return { found: true, txid };
          }
        }
      }

      if (lastHash === "" || lastHash !== status.headHash) {
        throw lookupError("payout lookup did not reach the node head hash");
      }
      return {
        found: false,
        fromHeight,
        toHeight: status.height,
        headHash: status.headHash,
      };
    },
  };
}
