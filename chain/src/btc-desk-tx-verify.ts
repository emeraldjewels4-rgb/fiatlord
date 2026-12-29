/**
 * Read-only transaction checks for manual payout confirmation and BTC refunds.
 *
 * The desk owns the matching rules. These adapters only read a NIGHTOWL
 * transaction from the node REST API or a Bitcoin transaction from Electrum
 * and return small fact objects. Any failed or malformed read is a lookup
 * failure, never a pass.
 */

import { ChainError } from "./errors.ts";
import { sameBitcoinAddress } from "./bitcoin-address.ts";
import { createElectrumClient } from "./electrs.ts";
import type { ElectrumClientOptions } from "./electrs.ts";
import { bitcoinRpcUrlsFrom } from "./btc-desk-watcher.ts";

const HEX64_PATTERN = /^[0-9a-f]{64}$/i;
const WHOLE_UNITS_PATTERN = /^(0|[1-9]\d*)$/;
const DEFAULT_PAYOUT_TIMEOUT_MS = 15_000;
const DEFAULT_REFUND_TIMEOUT_MS = 15_000;

export interface PayoutTxFacts {
  txid: string;
  inChain: boolean;
  confirmations: number;
  coin: string | null;
  from: string | null;
  to: string | null;
  amount: string | null;
  memo: string | null;
}

export interface PayoutTransactionLookup {
  /** Returns null when the node says the transaction does not exist. */
  getTransaction(txid: string): Promise<PayoutTxFacts | null>;
}

export interface BitcoinTxInputFact {
  txid: string;
  vout: number;
  address: string | null;
  sats: bigint | null;
}

export interface BitcoinTxOutputFact {
  address: string | null;
  sats: bigint;
}

export interface RefundTxFacts {
  txid: string;
  confirmations: number;
  inputs: BitcoinTxInputFact[];
  outputs: BitcoinTxOutputFact[];
}

export interface RefundTransactionLookup {
  /** Returns null when the Bitcoin backend says the transaction does not exist. */
  getTransaction(txid: string): Promise<RefundTxFacts | null>;
}

export interface RpcPayoutTransactionLookupOptions {
  rpcUrl: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface RefundElectrumClient {
  transaction(txid: string): Promise<unknown>;
}

export interface ElectrumRefundTransactionLookupOptions {
  env?: NodeJS.ProcessEnv;
  rpcUrls?: string[];
  clientOptions?: Omit<ElectrumClientOptions, "baseUrl">;
  timeoutMs?: number;
  createClient?: (url: string) => RefundElectrumClient;
}

export interface ExpectedPayoutTransaction {
  txid: string;
  to: string;
  units: bigint;
  memo: string;
}

export interface ExpectedRefundTransaction {
  txid: string;
  paymentTxid: string;
  paymentAddress: string;
  paymentSats: bigint;
  orderBtcAddress: string;
  /** When set, outputs may pay only this buyer address and order change. */
  buyerRefundAddress?: string | null;
  /** Maximum BTC network fee allowed for a refund. Defaults to 10,000 sats. */
  maxRefundFeeSats?: number | bigint;
}

export type TransactionCheckResult =
  | { ok: true; confirmations: number }
  | { ok: false; reason: string; message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function lookupError(message: string): ChainError {
  return new ChainError(message, "transaction_lookup_failed");
}

function trimBaseUrl(value: string): string {
  return value.trim().replace(/\/+$/, "");
}

function readOptionalString(
  record: Record<string, unknown>,
  key: string,
  label: string,
): string | null {
  const value = record[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw lookupError(`${label} is invalid`);
  return value;
}

function readRequiredString(
  record: Record<string, unknown>,
  key: string,
  label: string,
): string {
  const value = record[key];
  if (typeof value !== "string") throw lookupError(`${label} is invalid`);
  return value;
}

function parsePayoutResponse(body: unknown, requestedTxid: string): PayoutTxFacts {
  if (!isRecord(body)) throw lookupError("payout transaction response is invalid");
  const hash = body.hash;
  if (typeof hash !== "string" || hash.trim().toLowerCase() !== requestedTxid) {
    throw lookupError("payout transaction response hash does not match");
  }
  const inChain = body.inChain;
  if (typeof inChain !== "boolean") {
    throw lookupError("payout transaction response has no chain status");
  }
  let confirmations = 0;
  if (body.confirmations === undefined) {
    if (inChain) throw lookupError("payout transaction response has no confirmations");
  } else {
    if (
      typeof body.confirmations !== "number" ||
      !Number.isInteger(body.confirmations) ||
      body.confirmations < 0
    ) {
      throw lookupError("payout transaction response has bad confirmations");
    }
    confirmations = body.confirmations;
  }
  const tx = body.tx;
  if (!isRecord(tx)) throw lookupError("payout transaction response has no transaction");
  const to = readRequiredString(tx, "to", "payout transaction destination");
  const amount = readRequiredString(tx, "amount", "payout transaction amount");
  const memo = readOptionalString(tx, "memo", "payout transaction memo");
  const coin = readOptionalString(tx, "coin", "payout transaction asset");
  const from = readOptionalString(tx, "from", "payout transaction sender");
  return {
    txid: requestedTxid,
    inChain,
    confirmations,
    coin,
    from,
    to,
    amount,
    memo,
  };
}

export function createRpcPayoutTransactionLookup(
  options: RpcPayoutTransactionLookupOptions,
): PayoutTransactionLookup {
  const rawUrl = typeof options?.rpcUrl === "string" ? options.rpcUrl.trim() : "";
  if (rawUrl === "") {
    throw new ChainError("payout transaction lookup rpcUrl is required", "bad_config");
  }
  const baseUrl = trimBaseUrl(rawUrl);
  if (!/^https?:\/\//i.test(baseUrl)) {
    throw new ChainError(
      "payout transaction lookup rpcUrl must start with http:// or https://",
      "bad_config",
    );
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  if (typeof fetchImpl !== "function") {
    throw new ChainError("payout transaction lookup fetchImpl must be a function", "bad_config");
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_PAYOUT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new ChainError(
      "payout transaction lookup timeoutMs must be a positive whole number",
      "bad_config",
    );
  }

  return {
    async getTransaction(txid: string): Promise<PayoutTxFacts | null> {
      if (typeof txid !== "string" || !HEX64_PATTERN.test(txid.trim())) {
        throw lookupError("payout transaction id must be 64 hex characters");
      }
      const normalized = txid.trim().toLowerCase();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      if (typeof timer.unref === "function") timer.unref();
      let response: Response;
      try {
        response = await fetchImpl(`${baseUrl}/api/tx/${encodeURIComponent(normalized)}`, {
          headers: { accept: "application/json" },
          signal: controller.signal,
        });
      } catch (error) {
        if (controller.signal.aborted) {
          throw lookupError(`payout transaction lookup timed out after ${timeoutMs} ms`);
        }
        throw lookupError(
          `payout transaction lookup failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      } finally {
        clearTimeout(timer);
      }
      if (response.status === 404) return null;
      if (!response.ok) {
        throw lookupError(`payout transaction lookup failed with HTTP ${response.status}`);
      }
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        throw lookupError("payout transaction lookup response is not JSON");
      }
      return parsePayoutResponse(body, normalized);
    },
  };
}

function parseBitcoinSats(value: unknown): bigint {
  if (typeof value === "string") {
    const match = /^(0|[1-9]\d*)(?:\.(\d{1,8}))?$/.exec(value.trim());
    if (!match) throw lookupError("Bitcoin transaction amount is invalid");
    const whole = BigInt(match[1]!);
    const fraction = (match[2] ?? "").padEnd(8, "0");
    return whole * 100_000_000n + BigInt(fraction === "" ? "0" : fraction);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0) {
      throw lookupError("Bitcoin transaction amount is invalid");
    }
    const scaled = Math.round(value * 100_000_000);
    if (!Number.isSafeInteger(scaled) || scaled < 0) {
      throw lookupError("Bitcoin transaction amount is out of range");
    }
    return BigInt(scaled);
  }
  throw lookupError("Bitcoin transaction amount is missing");
}

function outputAddress(vout: Record<string, unknown>): string | null {
  const script = vout.scriptPubKey;
  if (isRecord(script)) {
    if (typeof script.address === "string" && script.address.trim() !== "") {
      return script.address.trim();
    }
    if (Array.isArray(script.addresses)) {
      const found = script.addresses.find(
        (entry): entry is string => typeof entry === "string" && entry.trim() !== "",
      );
      if (found !== undefined) return found.trim();
    }
  }
  if (typeof vout.address === "string" && vout.address.trim() !== "") {
    return vout.address.trim();
  }
  return null;
}

interface ParsedBitcoinTransaction {
  txid: string;
  confirmations: number;
  inputs: Array<{ txid: string; vout: number }>;
  outputs: BitcoinTxOutputFact[];
}

function parseBitcoinVerbose(body: unknown, requestedTxid: string): ParsedBitcoinTransaction {
  if (!isRecord(body)) throw lookupError("Bitcoin transaction response is invalid");
  const txidRaw = body.txid;
  if (typeof txidRaw !== "string" || !HEX64_PATTERN.test(txidRaw.trim())) {
    throw lookupError("Bitcoin transaction response has no valid id");
  }
  const txid = txidRaw.trim().toLowerCase();
  if (txid !== requestedTxid) {
    throw lookupError("Bitcoin transaction response id does not match");
  }
  const confirmations = body.confirmations;
  if (
    typeof confirmations !== "number" ||
    !Number.isInteger(confirmations) ||
    confirmations < 0
  ) {
    throw lookupError("Bitcoin transaction response has no valid confirmations");
  }
  if (!Array.isArray(body.vin) || !Array.isArray(body.vout)) {
    throw lookupError("Bitcoin transaction response has no input or output list");
  }
  const inputs: Array<{ txid: string; vout: number }> = [];
  for (const entry of body.vin) {
    if (!isRecord(entry)) throw lookupError("Bitcoin transaction input is invalid");
    if (typeof entry.txid !== "string" || !HEX64_PATTERN.test(entry.txid.trim())) {
      throw lookupError("Bitcoin transaction input has no valid previous id");
    }
    if (
      typeof entry.vout !== "number" ||
      !Number.isInteger(entry.vout) ||
      entry.vout < 0
    ) {
      throw lookupError("Bitcoin transaction input has no valid previous output index");
    }
    inputs.push({ txid: entry.txid.trim().toLowerCase(), vout: entry.vout });
  }
  const outputs: BitcoinTxOutputFact[] = [];
  for (const entry of body.vout) {
    if (!isRecord(entry)) throw lookupError("Bitcoin transaction output is invalid");
    outputs.push({
      address: outputAddress(entry),
      sats: parseBitcoinSats(entry.value),
    });
  }
  return { txid, confirmations, inputs, outputs };
}

function isNotFoundError(error: unknown): boolean {
  if (!(error instanceof ChainError)) return false;
  if (error.code === "not_found") return true;
  return error.code === "bitcoin_rpc_error" && /not found|no such|unknown transaction/i.test(error.message);
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(lookupError(`Bitcoin transaction lookup timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export function createElectrumRefundTransactionLookup(
  options: ElectrumRefundTransactionLookupOptions = {},
): RefundTransactionLookup {
  const env = options.env ?? process.env;
  const urls = bitcoinRpcUrlsFrom(env, options.rpcUrls);
  if (urls.length === 0) {
    throw new ChainError("at least one Bitcoin RPC URL is required", "bad_config");
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_REFUND_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new ChainError(
      "refund transaction lookup timeoutMs must be a positive whole number",
      "bad_config",
    );
  }
  const clients: RefundElectrumClient[] = urls.map((url) => {
    if (options.createClient !== undefined) {
      const client = options.createClient(url);
      if (typeof client?.transaction !== "function") {
        throw new ChainError("refund transaction lookup client must have a transaction method", "bad_config");
      }
      return client;
    }
    const client = createElectrumClient(env, {
      ...(options.clientOptions ?? {}),
      baseUrl: url,
    });
    return { transaction: (txid: string) => client.transaction(txid) };
  });

  const readVerbose = async (txid: string): Promise<unknown | null> => {
    let sawNotFound = false;
    let sawFailure = false;
    for (const client of clients) {
      try {
        return await withTimeout(client.transaction(txid), timeoutMs);
      } catch (error) {
        if (isNotFoundError(error)) sawNotFound = true;
        else sawFailure = true;
      }
    }
    if (sawNotFound && !sawFailure) return null;
    throw lookupError("Bitcoin refund transaction lookup failed");
  };

  return {
    async getTransaction(txid: string): Promise<RefundTxFacts | null> {
      if (typeof txid !== "string" || !HEX64_PATTERN.test(txid.trim())) {
        throw lookupError("Bitcoin transaction id must be 64 hex characters");
      }
      const normalized = txid.trim().toLowerCase();
      const raw = await readVerbose(normalized);
      if (raw === null) return null;
      const parsed = parseBitcoinVerbose(raw, normalized);
      if (parsed.confirmations < 1) {
        return {
          txid: parsed.txid,
          confirmations: parsed.confirmations,
          inputs: parsed.inputs.map((input) => ({
            txid: input.txid,
            vout: input.vout,
            address: null,
            sats: null,
          })),
          outputs: parsed.outputs,
        };
      }
      const previous = new Map<string, BitcoinTxOutputFact[]>();
      const inputs: BitcoinTxInputFact[] = [];
      for (const input of parsed.inputs) {
        let outputs = previous.get(input.txid);
        if (outputs === undefined) {
          const previousRaw = await readVerbose(input.txid);
          if (previousRaw === null) {
            throw lookupError("Bitcoin refund previous transaction was not found");
          }
          const previousParsed = parseBitcoinVerbose(previousRaw, input.txid);
          outputs = previousParsed.outputs;
          previous.set(input.txid, outputs);
        }
        const spent = outputs[input.vout];
        if (spent === undefined) {
          throw lookupError("Bitcoin refund input points to a missing output");
        }
        inputs.push({
          txid: input.txid,
          vout: input.vout,
          address: spent.address,
          sats: spent.sats,
        });
      }
      return {
        txid: parsed.txid,
        confirmations: parsed.confirmations,
        inputs,
        outputs: parsed.outputs,
      };
    },
  };
}

export function matchPayoutTransaction(
  facts: PayoutTxFacts,
  expected: ExpectedPayoutTransaction,
): TransactionCheckResult {
  if (facts.txid.toLowerCase() !== expected.txid.toLowerCase()) {
    return { ok: false, reason: "wrong_txid", message: "NIGHTOWL payout transaction hash does not match" };
  }
  if (facts.inChain !== true || !Number.isInteger(facts.confirmations) || facts.confirmations < 1) {
    return { ok: false, reason: "unconfirmed", message: "NIGHTOWL payout transaction is not confirmed yet" };
  }
  if (facts.coin !== null && facts.coin !== "") {
    return { ok: false, reason: "wrong_asset", message: "NIGHTOWL payout transaction is not native NIGHTOWL" };
  }
  if (facts.to !== expected.to) {
    return {
      ok: false,
      reason: "wrong_destination",
      message: "NIGHTOWL payout transaction destination does not match the order",
    };
  }
  if (typeof facts.amount !== "string" || !WHOLE_UNITS_PATTERN.test(facts.amount)) {
    return {
      ok: false,
      reason: "wrong_amount",
      message: "NIGHTOWL payout transaction amount does not match the order",
    };
  }
  if (BigInt(facts.amount) !== expected.units) {
    return {
      ok: false,
      reason: "wrong_amount",
      message: "NIGHTOWL payout transaction amount does not match the order",
    };
  }
  if (facts.memo !== expected.memo) {
    return {
      ok: false,
      reason: "wrong_memo",
      message: "NIGHTOWL payout transaction memo does not match the order",
    };
  }
  return { ok: true, confirmations: facts.confirmations };
}

export function matchRefundTransaction(
  facts: RefundTxFacts,
  expected: ExpectedRefundTransaction,
): TransactionCheckResult {
  if (facts.txid.toLowerCase() !== expected.txid.toLowerCase()) {
    return { ok: false, reason: "wrong_txid", message: "BTC refund transaction id does not match" };
  }
  if (!Number.isInteger(facts.confirmations) || facts.confirmations < 1) {
    return { ok: false, reason: "unconfirmed", message: "BTC refund transaction is not confirmed yet" };
  }
  const paymentTxids = new Set(
    expected.paymentTxid
      .split(",")
      .map((part) => part.trim().toLowerCase())
      .filter((part) => part !== ""),
  );
  if (paymentTxids.size === 0) {
    return {
      ok: false,
      reason: "wrong_payment_input",
      message: "BTC refund transaction has no recorded payment to match",
    };
  }
  const matchingInputs = facts.inputs.filter(
    (input) =>
      paymentTxids.has(input.txid.toLowerCase()) &&
      input.address === expected.paymentAddress &&
      input.sats !== null,
  );
  const spentTxids = new Set(matchingInputs.map((input) => input.txid.toLowerCase()));
  const spentSats = matchingInputs.reduce((sum, input) => sum + (input.sats ?? 0n), 0n);
  if (
    matchingInputs.length === 0 ||
    spentTxids.size !== paymentTxids.size ||
    spentSats !== expected.paymentSats
  ) {
    return {
      ok: false,
      reason: "wrong_payment_input",
      message: "BTC refund transaction does not spend this order's full payment",
    };
  }
  const buyerRefundAddress =
    typeof expected.buyerRefundAddress === "string"
      ? expected.buyerRefundAddress.trim()
      : "";
  if (buyerRefundAddress !== "") {
    if (sameBitcoinAddress(buyerRefundAddress, expected.orderBtcAddress)) {
      return {
        ok: false,
        reason: "wrong_refund_destination",
        message: "BTC refund address must differ from the order address",
      };
    }
    let buyerOutputSats = 0n;
    let disallowedOutput = false;
    for (const output of facts.outputs) {
      if (output.sats <= 0n) continue;
      const address = output.address;
      if (address === null || address === "") {
        disallowedOutput = true;
        continue;
      }
      if (sameBitcoinAddress(address, buyerRefundAddress)) {
        buyerOutputSats += output.sats;
        continue;
      }
      if (sameBitcoinAddress(address, expected.orderBtcAddress)) {
        continue;
      }
      disallowedOutput = true;
    }
    if (buyerOutputSats <= 0n) {
      return {
        ok: false,
        reason: "wrong_refund_destination",
        message: "BTC refund transaction does not pay the buyer refund address",
      };
    }
    if (disallowedOutput) {
      return {
        ok: false,
        reason: "wrong_refund_output",
        message: "BTC refund transaction pays an address other than the buyer or order change",
      };
    }
    const rawMaxFee = expected.maxRefundFeeSats ?? 10_000;
    const maxFee = typeof rawMaxFee === "bigint" ? rawMaxFee : BigInt(rawMaxFee);
    const minimumBuyerSats =
      expected.paymentSats > maxFee ? expected.paymentSats - maxFee : 1n;
    if (buyerOutputSats < minimumBuyerSats) {
      return {
        ok: false,
        reason: "wrong_refund_output",
        message: `BTC refund pays the buyer less than the payment minus the ${maxFee} sat fee limit`,
      };
    }
    return { ok: true, confirmations: facts.confirmations };
  }
  const hasExternalOutput = facts.outputs.some(
    (output) =>
      output.sats > 0n &&
      output.address !== null &&
      output.address !== "" &&
      !sameBitcoinAddress(output.address, expected.orderBtcAddress),
  );
  if (!hasExternalOutput) {
    return {
      ok: false,
      reason: "no_external_output",
      message: "BTC refund transaction has no output outside the order address",
    };
  }
  return { ok: true, confirmations: facts.confirmations };
}

export function isValidTransactionId(value: string): boolean {
  return HEX64_PATTERN.test(value.trim());
}
