/**
 * Turn an executable LI.FI quote into an EVM swap.
 *
 * The quote only carries `to`, `data` and `value`; everything a transaction
 * needs beyond that comes from the RPC: chain id, nonce, gas, fees, balance and
 * (for an ERC-20 input) allowance. The route is signed locally with a key file
 * and is **not broadcast unless `broadcast` is true**. An ERC-20 that has not
 * approved the router gets an exact-amount approval first, with a reset to zero
 * when a token (USDT-style) refuses to change a non-zero allowance.
 *
 * This module never logs the key, and it refuses a quote whose transaction,
 * chain, sender, token or amount does not match the request it came from.
 */

import { readFileSync, statSync } from "node:fs";
import {
  Interface,
  Transaction as EthersTransaction,
  Wallet,
  getAddress,
  isAddress,
  toBeHex,
} from "ethers";
import type { TransactionRequest } from "ethers";
import { ChainError, errorMessage } from "./errors.ts";
import { jsonObject } from "./fetch.ts";
import type { FetchLike } from "./fetch.ts";
import type { QuoteRequest } from "./quote-request.ts";
import type { SourceQuote } from "./quote-service.ts";
import type { FeesConfig } from "./config.ts";
import { assetFee } from "./fees.ts";

const NATIVE_ZERO = "0x0000000000000000000000000000000000000000";
const NATIVE_EEEE = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const DEFAULT_RPC_TIMEOUT_MS = 15_000;
const DEFAULT_WAIT_TIMEOUT_MS = 120_000;
const DEFAULT_POLL_MS = 1_500;
const GAS_BUFFER_DIVISOR = 5n;

const ERC20 = new Interface([
  "function balanceOf(address owner) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function transfer(address to, uint256 amount) returns (bool)",
]);

export interface SwapOptions {
  request: QuoteRequest;
  quote: SourceQuote;
  rpcUrl: string;
  /** 0x-prefixed 32-byte key. The CLI reads it from a file; never log it. */
  privateKey: string;
  /** false (default) signs only; true sends the raw transactions. */
  broadcast?: boolean;
  /** false refuses to send an ERC-20 approval; default true. */
  approve?: boolean;
  /** A quote older than this is not signed; default 120 s. */
  quoteMaxAgeMs?: number;
  /** How long to wait for a receipt after broadcasting, in ms. */
  waitTimeoutMs?: number;
  pollIntervalMs?: number;
  rpcTimeoutMs?: number;
  fetchImpl?: FetchLike;
  /** Recompute the fee from operator config instead of trusting the quote. */
  fees?: FeesConfig;
}

export interface PreparedTransaction {
  to: string;
  data: string;
  value: string;
  nonce: number;
  chainId: number;
  gasLimit: string;
  gasPrice?: string;
  maxFeePerGas?: string;
  maxPriorityFeePerGas?: string;
  rawTransaction: string;
  hash: string;
  receipt?: SwapReceipt;
}

export interface SwapReceipt {
  hash: string;
  status: "success" | "reverted" | "pending";
  blockNumber: number | null;
  gasUsed: string | null;
}

export interface SwapQuoteSummary {
  source: string;
  venue: string;
  from: string;
  to: string;
  /** The recipient encoded by the route */
  toAddress: string;
  amountIn: string;
  amountOut: string;
  amountOutMin: string;
  valueInAud: number | null;
  valueOutAud: number | null;
}

export interface SwapResult {
  ok: true;
  broadcast: boolean;
  chainId: number;
  from: string;
  /** The economic terms of the route that was signed */
  quote: SwapQuoteSummary;
  approvalRequired: boolean;
  approvals: PreparedTransaction[];
  /** The separate per-asset service-fee transfer, when the quote carries one. */
  fee?: PreparedTransaction;
  swap: PreparedTransaction | null;
  pending: boolean;
  note: string;
}

interface Fees {
  type: 0 | 2;
  gasPrice?: bigint;
  maxFeePerGas?: bigint;
  maxPriorityFeePerGas?: bigint;
}

interface PreparedInput {
  to: string;
  data: string;
  value: bigint;
  nonce: number;
  chainId: number;
  gasLimit: bigint;
  fees: Fees;
  wallet: Wallet;
}

class EvmRpc {
  private readonly url: string;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private nextId = 1;

  constructor(url: string, fetchImpl: FetchLike | undefined, timeoutMs: number) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new ChainError(`RPC URL ${JSON.stringify(url)} is not a URL`, "bad_flag");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new ChainError("RPC URL must be http(s)", "bad_flag");
    }
    this.url = parsed.toString();
    this.fetchImpl = fetchImpl ?? fetch;
    this.timeoutMs = timeoutMs;
  }

  async call<T>(method: string, params: unknown[]): Promise<T> {
    const id = this.nextId;
    this.nextId += 1;

    let response: Response;
    try {
      response = await this.fetchImpl(this.url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      throw new ChainError(`EVM RPC is unreachable: ${errorMessage(error)}`, "rpc_unavailable");
    }

    if (!response.ok) {
      throw new ChainError(`EVM RPC returned HTTP ${response.status} for ${method}`, "rpc_unavailable");
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch (error) {
      throw new ChainError(`EVM RPC answered ${method} without JSON: ${errorMessage(error)}`, "rpc_error");
    }

    const root = jsonObject(body);
    if (!root) {
      throw new ChainError(`EVM RPC answered ${method} with a non-object`, "rpc_error");
    }
    if (root.error !== undefined) {
      const detail = jsonObject(root.error);
      const message =
        (typeof detail?.message === "string" && detail.message) ||
        (typeof root.error === "string" && root.error) ||
        "unknown JSON-RPC error";
      throw new ChainError(`EVM RPC ${method} failed: ${message}`, "rpc_error");
    }
    return root.result as T;
  }
}

function normalizeAddress(value: unknown, label: string): string {
  if (typeof value !== "string" || !isAddress(value)) {
    throw new ChainError(`${label} is not an EVM address`, "swap_invalid_quote");
  }
  return getAddress(value);
}

function isNativeToken(address: string): boolean {
  const lower = address.toLowerCase();
  return lower === NATIVE_ZERO || lower === NATIVE_EEEE;
}

function hexQuantity(value: unknown, label: string): bigint {
  if (typeof value === "string" && /^0x[0-9a-fA-F]+$/.test(value)) return BigInt(value);
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  throw new ChainError(`EVM RPC returned an invalid ${label}`, "rpc_error");
}

function parseValue(value: unknown, label: string): bigint {
  if (value === undefined || value === null) return 0n;
  if (typeof value === "string") {
    const text = value.trim();
    if (/^0x[0-9a-fA-F]+$/.test(text) || /^\d+$/.test(text)) return BigInt(text);
  }
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  throw new ChainError(`${label} is not an integer quantity`, "swap_invalid_quote");
}

function parseCalldata(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^0x(?:[0-9a-fA-F]{2})+$/.test(value)
  ) {
    throw new ChainError("the route has no executable calldata", "swap_invalid_quote");
  }
  return value;
}

function numericChainId(value: number | string): number | null {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  return /^\d+$/.test(value) ? Number(value) : null;
}

/** Compare EVM addresses by value; compare any other chain's address exactly. */
function sameTokenAddress(left: string, right: string): boolean {
  if (isNativeToken(left) && isNativeToken(right)) return true;
  if (isAddress(left) && isAddress(right)) {
    return getAddress(left).toLowerCase() === getAddress(right).toLowerCase();
  }
  return left === right;
}

function looksLikePrivateKey(value: string): boolean {
  return /^(0[xX])?[0-9a-fA-F]{64}$/.test(value.trim());
}

/** Solana/Tron base58, Bitcoin/Cosmos bech32, or a long 0x-address (Aptos/Sui). */
function isLikelyNonEvmAddress(value: string): boolean {
  return (
    /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value) ||
    /^(bc1|[a-z]{2,10}1)[a-z0-9]{20,}$/.test(value) ||
    /^0x[0-9a-fA-F]{41,64}$/.test(value)
  );
}

function redactKeyLike(value: string): string {
  return value.replace(/(0[xX])?[0-9a-fA-F]{64}/g, "<redacted-key>");
}

function bufferedGas(estimate: bigint): bigint {
  if (estimate <= 0n) {
    throw new ChainError("EVM RPC estimated zero gas", "swap_gas_estimate_failed");
  }
  return estimate + estimate / GAS_BUFFER_DIVISOR;
}

function walletFromPrivateKey(privateKey: string): Wallet {
  const normalized = privateKey.trim().startsWith("0x")
    ? privateKey.trim()
    : `0x${privateKey.trim()}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(normalized)) {
    throw new ChainError("EVM private key must be 32 bytes of hex", "bad_key");
  }
  try {
    return new Wallet(normalized);
  } catch (error) {
    throw new ChainError(`EVM private key is invalid: ${errorMessage(error)}`, "bad_key");
  }
}

/** Read a key from a file: raw hex, or a JSON object with `privateKey`/`key`. */
export function readEvmKeyFile(path: string): Wallet {
  let text: string;
  if (looksLikePrivateKey(path)) {
    throw new ChainError(
      "cannot read EVM key file: a private key was given as the path, not a file (path redacted)",
      "bad_key",
    );
  }
  if (process.platform !== "win32") {
    let mode: number;
    try {
      mode = statSync(path).mode;
    } catch (error) {
      throw new ChainError(
        `cannot inspect EVM key file ${redactKeyLike(path)}: ${redactKeyLike(errorMessage(error))}`,
        "bad_key",
      );
    }
    if ((mode & 0o077) !== 0) {
      throw new ChainError(
        `EVM key file ${redactKeyLike(path)} is accessible by group or others; chmod 600 it`,
        "bad_key",
      );
    }
  }
  try {
    text = readFileSync(path, "utf8").trim();
  } catch (error) {
    throw new ChainError(
      `cannot read EVM key file ${redactKeyLike(path)}: ${redactKeyLike(errorMessage(error))}`,
      "bad_key",
    );
  }
  if (text.length === 0) {
    throw new ChainError(`EVM key file ${redactKeyLike(path)} is empty`, "bad_key");
  }

  let key = text;
  if (text.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new ChainError(`EVM key file is not valid JSON: ${errorMessage(error)}`, "bad_key");
    }
    const record = jsonObject(parsed);
    const raw = record?.privateKey ?? record?.key;
    if (typeof raw !== "string") {
      throw new ChainError("EVM key file has no privateKey field", "bad_key");
    }
    key = raw.trim();
  }
  return walletFromPrivateKey(key);
}

async function estimateGas(
  rpc: EvmRpc,
  from: string,
  to: string,
  data: string,
  value: bigint,
): Promise<bigint> {
  try {
    const result = await rpc.call<unknown>("eth_estimateGas", [
      { from, to, data, value: toBeHex(value) },
    ]);
    return hexQuantity(result, "gas estimate");
  } catch (error) {
    throw new ChainError(`cannot estimate gas: ${errorMessage(error)}`, "swap_gas_estimate_failed");
  }
}

async function readFees(rpc: EvmRpc): Promise<Fees> {
  let baseFee: bigint | null = null;
  try {
    const block = jsonObject(
      await rpc.call<unknown>("eth_getBlockByNumber", ["latest", false]),
    );
    if (block?.baseFeePerGas !== undefined && block.baseFeePerGas !== null) {
      baseFee = hexQuantity(block.baseFeePerGas, "base fee");
    }
  } catch {
    baseFee = null;
  }

  if (baseFee !== null) {
    let priority: bigint | null = null;
    try {
      priority = hexQuantity(
        await rpc.call<unknown>("eth_maxPriorityFeePerGas", []),
        "priority fee",
      );
    } catch {
      priority = null;
    }
    if (priority === null) priority = 1_000_000_000n;
    return {
      type: 2,
      maxPriorityFeePerGas: priority,
      maxFeePerGas: baseFee * 2n + priority,
    };
  }

  const gasPrice = hexQuantity(await rpc.call<unknown>("eth_gasPrice", []), "gas price");
  if (gasPrice <= 0n) {
    throw new ChainError("EVM RPC returned a zero gas price", "rpc_error");
  }
  return { type: 0, gasPrice };
}

async function readNonce(rpc: EvmRpc, from: string): Promise<number> {
  const value = hexQuantity(
    await rpc.call<unknown>("eth_getTransactionCount", [from, "pending"]),
    "nonce",
  );
  const nonce = Number(value);
  if (!Number.isSafeInteger(nonce)) {
    throw new ChainError("EVM RPC returned a nonce outside the safe range", "rpc_error");
  }
  return nonce;
}

async function readBalance(rpc: EvmRpc, from: string): Promise<bigint> {
  return hexQuantity(await rpc.call<unknown>("eth_getBalance", [from, "latest"]), "balance");
}

async function erc20Uint(
  rpc: EvmRpc,
  token: string,
  functionName: "balanceOf" | "allowance",
  args: unknown[],
): Promise<bigint> {
  let data: string;
  try {
    data = ERC20.encodeFunctionData(functionName, args);
  } catch (error) {
    throw new ChainError(`cannot encode ${functionName}: ${errorMessage(error)}`, "swap_invalid_quote");
  }

  const result = await rpc.call<unknown>("eth_call", [{ to: token, data }, "latest"]);
  if (typeof result !== "string" || !/^0x[0-9a-fA-F]+$/.test(result)) {
    throw new ChainError(`EVM RPC returned no ${functionName} result`, "rpc_error");
  }
  try {
    return BigInt(ERC20.decodeFunctionResult(functionName, result)[0]);
  } catch (error) {
    throw new ChainError(`cannot decode ${functionName}: ${errorMessage(error)}`, "rpc_error");
  }
}

async function signTransaction(input: PreparedInput): Promise<PreparedTransaction> {
  const transaction: TransactionRequest = {
    to: input.to,
    data: input.data,
    value: input.value,
    nonce: input.nonce,
    chainId: input.chainId,
    gasLimit: input.gasLimit,
    type: input.fees.type,
  };

  if (input.fees.type === 2) {
    transaction.maxFeePerGas = input.fees.maxFeePerGas;
    transaction.maxPriorityFeePerGas = input.fees.maxPriorityFeePerGas;
  } else {
    transaction.gasPrice = input.fees.gasPrice;
  }

  let raw: string;
  try {
    raw = await input.wallet.signTransaction(transaction);
  } catch (error) {
    throw new ChainError(`cannot sign the swap: ${errorMessage(error)}`, "swap_signing_failed");
  }

  const parsed = EthersTransaction.from(raw);
  if (!parsed.hash) {
    throw new ChainError("signed transaction has no hash", "swap_signing_failed");
  }

  return {
    to: input.to,
    data: input.data,
    value: input.value.toString(),
    nonce: input.nonce,
    chainId: input.chainId,
    gasLimit: input.gasLimit.toString(),
    ...(input.fees.type === 2
      ? {
          maxFeePerGas: input.fees.maxFeePerGas!.toString(),
          maxPriorityFeePerGas: input.fees.maxPriorityFeePerGas!.toString(),
        }
      : { gasPrice: input.fees.gasPrice!.toString() }),
    rawTransaction: raw,
    hash: parsed.hash,
  };
}

function receiptFrom(value: unknown, expectedHash: string): SwapReceipt {
  const receipt = jsonObject(value);
  if (!receipt) {
    throw new ChainError("EVM RPC returned a malformed receipt", "rpc_error");
  }
  const returnedHash = typeof receipt.transactionHash === "string" ? receipt.transactionHash : null;
  if (returnedHash === null || returnedHash.toLowerCase() !== expectedHash.toLowerCase()) {
    throw new ChainError(
      "EVM RPC returned a receipt for a different transaction",
      "rpc_error",
    );
  }
  const status = hexQuantity(receipt.status, "receipt status");
  if (status !== 0n && status !== 1n) {
    throw new ChainError("EVM RPC returned an unknown receipt status", "rpc_error");
  }
  const blockNumber =
    receipt.blockNumber === undefined || receipt.blockNumber === null
      ? null
      : Number(hexQuantity(receipt.blockNumber, "receipt block"));
  const gasUsed =
    receipt.gasUsed === undefined || receipt.gasUsed === null
      ? null
      : hexQuantity(receipt.gasUsed, "receipt gas").toString();
  return {
    hash: expectedHash,
    status: status === 1n ? "success" : "reverted",
    blockNumber: Number.isSafeInteger(blockNumber) ? blockNumber : null,
    gasUsed,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function sendAndWait(
  rpc: EvmRpc,
  rawTransaction: string,
  timeoutMs: number,
  pollIntervalMs: number,
): Promise<SwapReceipt> {
  const expectedHash = EthersTransaction.from(rawTransaction).hash;
  if (!expectedHash) {
    throw new ChainError("signed transaction has no hash", "swap_signing_failed");
  }

  const hash = await rpc.call<unknown>("eth_sendRawTransaction", [rawTransaction]);
  if (
    typeof hash !== "string" ||
    !/^0x[0-9a-fA-F]{64}$/.test(hash) ||
    hash.toLowerCase() !== expectedHash.toLowerCase()
  ) {
    throw new ChainError(
      "EVM RPC returned a different transaction hash than the signed transaction",
      "rpc_error",
    );
  }

  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const receipt = await rpc.call<unknown>("eth_getTransactionReceipt", [hash]);
    if (receipt !== null && receipt !== undefined) return receiptFrom(receipt, expectedHash);
    if (Date.now() >= deadline) {
      return { hash: expectedHash, status: "pending", blockNumber: null, gasUsed: null };
    }
    await sleep(pollIntervalMs);
  }
}

/**
 * Sign (and optionally send) a quote. Throws before broadcast on any mismatch;
 * a reverted broadcast is an error with its hash. A sent but unconfirmed
 * transaction is returned with `pending: true` rather than treated as failed.
 */
export async function executeSwap(options: SwapOptions): Promise<SwapResult> {
  const quote = options.quote;
  const request = options.request;

  if (!quote.executable) {
    throw new ChainError("this quote is a reference, not an executable route", "swap_unavailable");
  }
  if (!quote.transactionRequest) {
    throw new ChainError("the quote has no transaction to send", "swap_unavailable");
  }

  let amount: bigint;
  try {
    amount = BigInt(quote.amountIn);
  } catch {
    throw new ChainError("the quote's input amount is not an integer", "swap_invalid_quote");
  }
  if (amount !== request.amount) {
    throw new ChainError("the quote's input amount does not match the request", "swap_invalid_quote");
  }

  const serviceFee = options.fees
    ? assetFee(options.fees, request.from.symbol, request.from.decimals)
    : quote.serviceFee;
  let feeAmount = 0n;
  if (serviceFee) {
    if (serviceFee.asset.toLowerCase() !== request.from.symbol.toLowerCase()) {
      throw new ChainError(
        `the service fee is in ${serviceFee.asset}, not ${request.from.symbol}`,
        "swap_invalid_quote",
      );
    }
    try {
      feeAmount = BigInt(serviceFee.amount);
    } catch {
      throw new ChainError("the service fee is not an integer amount", "swap_invalid_quote");
    }
    if (feeAmount <= 0n) {
      throw new ChainError("the service fee must be positive", "swap_invalid_quote");
    }
    if (!isAddress(serviceFee.wallet)) {
      throw new ChainError(
        `the ${serviceFee.asset} fee wallet is not an EVM address`,
        "swap_invalid_quote",
      );
    }
  }

  const wallet = walletFromPrivateKey(options.privateKey);
  if (request.fromAddress) {
    const requestedFrom = normalizeAddress(request.fromAddress, "fromAddress");
    if (requestedFrom !== wallet.address) {
      throw new ChainError(
        `the quote was requested for ${requestedFrom}, not the key's ${wallet.address}`,
        "swap_invalid_quote",
      );
    }
  }

  const rpc = new EvmRpc(
    options.rpcUrl,
    options.fetchImpl,
    options.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS,
  );
  const chainId = Number(
    hexQuantity(await rpc.call<unknown>("eth_chainId", []), "chain id"),
  );
  if (!Number.isSafeInteger(chainId) || chainId <= 0) {
    throw new ChainError("EVM RPC returned an invalid chain id", "rpc_error");
  }

  const requestedChain = numericChainId(request.from.chain);
  if (requestedChain === null) {
    throw new ChainError(
      "swap needs a numeric fromChain id so the RPC chain can be checked",
      "swap_invalid_quote",
    );
  }
  const requestedToChain = numericChainId(request.to.chain);
  if (requestedToChain === null) {
    throw new ChainError(
      "swap needs a numeric toChain id so the destination can be checked",
      "swap_invalid_quote",
    );
  }
  if (requestedChain !== chainId) {
    throw new ChainError(
      `the quote is for chain ${requestedChain} but the RPC is chain ${chainId}`,
      "swap_wrong_chain",
    );
  }

  const maxAge = options.quoteMaxAgeMs ?? 120_000;
  const assertQuoteFresh = (): void => {
    if (typeof quote.expiresAt === "number" && quote.expiresAt <= Date.now()) {
      throw new ChainError(
        "the quote has expired; refresh it before swapping",
        "swap_quote_expired",
      );
    }
    const age = Date.now() - quote.asOf;
    if (!Number.isFinite(age) || age > maxAge) {
      throw new ChainError(
        `the quote is ${Math.round(age / 1_000)} s old; refresh it before swapping`,
        "swap_quote_expired",
      );
    }
  };
  assertQuoteFresh();

  const tx = quote.transactionRequest;
  const to = normalizeAddress(tx.to, "route target");
  if (to.toLowerCase() === NATIVE_ZERO || to.toLowerCase() === NATIVE_EEEE) {
    throw new ChainError("the route target is the zero address", "swap_invalid_quote");
  }
  const data = parseCalldata(tx.data);
  const value = parseValue(tx.value, "route value");
  // Never substitute the request for missing route metadata: that would make
  // the comparison below pass without proving what the route actually sells.
  const fromToken = normalizeAddress(quote.fromTokenAddress, "source token");
  if (quote.fromChainId === undefined || quote.fromChainId === null) {
    throw new ChainError(
      "the quote does not identify its source chain",
      "swap_invalid_quote",
    );
  }
  if (quote.fromChainId !== requestedChain) {
    throw new ChainError(
      `the route starts on chain ${quote.fromChainId}, not the requested chain ${requestedChain}`,
      "swap_invalid_quote",
    );
  }
  if (isAddress(request.from.token)) {
    if (!sameTokenAddress(fromToken, request.from.token)) {
      throw new ChainError(
        `the route sells ${fromToken}, not ${request.from.token}`,
        "swap_invalid_quote",
      );
    }
  } else {
    if (!quote.fromTokenSymbol) {
      throw new ChainError(
        "the quote does not identify its source token",
        "swap_invalid_quote",
      );
    }
    if (quote.fromTokenSymbol.toLowerCase() !== request.from.symbol.toLowerCase()) {
      throw new ChainError(
        `the route sells ${quote.fromTokenSymbol}, not ${request.from.symbol}`,
        "swap_invalid_quote",
      );
    }
  }
  if (quote.toChainId === undefined || quote.toChainId === null) {
    throw new ChainError(
      "the quote does not identify its destination chain",
      "swap_invalid_quote",
    );
  }
  if (quote.toChainId !== requestedToChain) {
    throw new ChainError(
      `the route ends on chain ${quote.toChainId}, not the requested chain ${requestedToChain}`,
      "swap_invalid_quote",
    );
  }
  if (!quote.toTokenAddress) {
    throw new ChainError(
      "the quote does not identify its destination token",
      "swap_invalid_quote",
    );
  }
  if (isAddress(request.to.token)) {
    if (!sameTokenAddress(quote.toTokenAddress, request.to.token)) {
      throw new ChainError(
        `the route buys ${quote.toTokenAddress}, not ${request.to.token}`,
        "swap_invalid_quote",
      );
    }
  } else if (isLikelyNonEvmAddress(request.to.token)) {
    // An address-shaped non-EVM token must match exactly; a symbol that happens
    // to agree must never substitute for a different token address.
    if (request.to.token !== quote.toTokenAddress) {
      throw new ChainError(
        `the route buys ${quote.toTokenAddress}, not ${request.to.token}`,
        "swap_invalid_quote",
      );
    }
  } else {
    if (!quote.toTokenSymbol) {
      throw new ChainError(
        "the quote does not identify its destination token",
        "swap_invalid_quote",
      );
    }
    if (quote.toTokenSymbol.toLowerCase() !== request.to.symbol.toLowerCase()) {
      throw new ChainError(
        `the route buys ${quote.toTokenSymbol}, not ${request.to.symbol}`,
        "swap_invalid_quote",
      );
    }
  }

  if (!quote.toAddress) {
    throw new ChainError("the quote does not identify its recipient", "swap_invalid_quote");
  }
  const expectedToAddress = request.toAddress || wallet.address;
  if (!sameTokenAddress(quote.toAddress, expectedToAddress)) {
    throw new ChainError(
      `the route sends output to ${quote.toAddress}, not ${expectedToAddress}`,
      "swap_invalid_quote",
    );
  }
  const native = isNativeToken(fromToken);
  if (native && value !== amount) {
    throw new ChainError(
      `the native input value ${value} does not match the amount ${amount}`,
      "swap_invalid_quote",
    );
  }

  let approvalAddress: string | null = null;
  if (!native) {
    approvalAddress = normalizeAddress(quote.approvalAddress, "approval address");
    if (isNativeToken(approvalAddress)) {
      throw new ChainError("the route's approval address is not a token", "swap_invalid_quote");
    }
    const tokenBalance = await erc20Uint(rpc, fromToken, "balanceOf", [wallet.address]);
    if (tokenBalance < amount + feeAmount) {
      throw new ChainError(
        `insufficient ${request.from.symbol}: need ${amount + feeAmount}, wallet has ${tokenBalance}`,
        "swap_insufficient_funds",
      );
    }
  }

  const fees = await readFees(rpc);
  const feePerGas = fees.maxFeePerGas ?? fees.gasPrice;
  if (feePerGas === undefined || feePerGas <= 0n) {
    throw new ChainError("EVM RPC returned no usable fee", "rpc_error");
  }

  const nonce = await readNonce(rpc, wallet.address);
  const balance = await readBalance(rpc, wallet.address);
  const approvalAmounts: bigint[] = [];
  if (!native && approvalAddress) {
    const allowance = await erc20Uint(rpc, fromToken, "allowance", [
      wallet.address,
      approvalAddress,
    ]);
    if (allowance < amount) {
      if (options.approve === false) {
        throw new ChainError(
          `the source token needs an approval for ${approvalAddress}; rerun without --no-approve`,
          "swap_approval_required",
        );
      }
      // USDT-style tokens refuse a non-zero -> non-zero change.
      if (allowance > 0n) approvalAmounts.push(0n);
      approvalAmounts.push(amount);
    }
  }

  let feeData: string | null = null;
  let feeGas = 0n;
  let feeBudget = 0n;
  if (feeAmount > 0n && serviceFee) {
    if (native) {
      feeGas = 21_000n;
    } else {
      feeData = ERC20.encodeFunctionData("transfer", [serviceFee.wallet, feeAmount]);
      feeGas = bufferedGas(
        await estimateGas(rpc, wallet.address, fromToken, feeData, 0n),
      );
    }
    feeBudget = feeGas * feePerGas + (native ? feeAmount : 0n);
  }

  const summary: SwapQuoteSummary = {
    source: quote.source,
    venue: quote.venue,
    from: quote.fromTokenSymbol ?? request.from.symbol,
    to: quote.toTokenSymbol ?? request.to.symbol,
    toAddress: quote.toAddress,
    amountIn: quote.amountIn,
    amountOut: quote.amountOut,
    amountOutMin: quote.amountOutMin,
    valueInAud: quote.valueInAud,
    valueOutAud: quote.valueOutAud,
  };

  const approvals: PreparedTransaction[] = [];
  let nextNonce = nonce;
  let approvalBudget = 0n;
  for (const approvalAmount of approvalAmounts) {
    const approvalData = ERC20.encodeFunctionData("approve", [
      approvalAddress!,
      approvalAmount,
    ]);
    const gas = bufferedGas(
      await estimateGas(rpc, wallet.address, fromToken, approvalData, 0n),
    );
    approvalBudget += gas * feePerGas;
    approvals.push(
      await signTransaction({
        to: fromToken,
        data: approvalData,
        value: 0n,
        nonce: nextNonce,
        chainId,
        gasLimit: gas,
        fees,
        wallet,
      }),
    );
    nextNonce += 1;
  }

  if (balance < approvalBudget + feeBudget) {
    throw new ChainError(
      `insufficient native balance for the approval and fee gas: need ${approvalBudget + feeBudget}, wallet has ${balance}`,
      "swap_insufficient_funds",
    );
  }

  if (approvals.length > 0 && !options.broadcast) {
    return {
      ok: true,
      broadcast: false,
      chainId,
      from: wallet.address,
      quote: summary,
      approvalRequired: true,
      approvals,
      ...(feeAmount > 0n ? { fee: await signFeeTransaction() } : {}),
      swap: null,
      pending: false,
      note:
        "approval required; the approval is signed but not sent. Rerun with --broadcast to approve and swap.",
    };
  }

  const feeTransaction = feeAmount > 0n ? await signFeeTransaction() : null;

  async function signFeeTransaction(): Promise<PreparedTransaction> {
    if (!serviceFee) throw new ChainError("the service fee has no wallet", "swap_invalid_quote");
    const data = feeData ?? "0x";
    const transaction = await signTransaction({
      to: native ? serviceFee.wallet : fromToken,
      data,
      value: native ? feeAmount : 0n,
      nonce: nextNonce,
      chainId,
      gasLimit: feeGas,
      fees,
      wallet,
    });
    nextNonce += 1;
    return transaction;
  }

  if (options.broadcast) {
    for (const approval of approvals) {
      approval.receipt = await sendAndWait(
        rpc,
        approval.rawTransaction,
        options.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS,
        options.pollIntervalMs ?? DEFAULT_POLL_MS,
      );
      if (approval.receipt.status === "reverted") {
        throw new ChainError(
          `approval transaction reverted (hash ${approval.receipt.hash})`,
          "swap_failed",
        );
      }
      if (approval.receipt.status === "pending") {
        return {
          ok: true,
          broadcast: true,
          chainId,
          from: wallet.address,
          quote: summary,
          approvalRequired: true,
          approvals,
          ...(feeTransaction ? { fee: feeTransaction } : {}),
          swap: null,
          pending: true,
          note: "approval sent but not confirmed before the timeout; the swap was not sent.",
        };
      }
    }
  }

  if (options.broadcast && feeTransaction) {
    feeTransaction.receipt = await sendAndWait(
      rpc,
      feeTransaction.rawTransaction,
      options.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS,
      options.pollIntervalMs ?? DEFAULT_POLL_MS,
    );
    if (feeTransaction.receipt.status === "reverted") {
      throw new ChainError(
        `service-fee transaction reverted (hash ${feeTransaction.receipt.hash})`,
        "swap_failed",
      );
    }
    if (feeTransaction.receipt.status === "pending") {
      return {
        ok: true,
        broadcast: true,
        chainId,
        from: wallet.address,
        quote: summary,
        approvalRequired: approvals.length > 0,
        approvals,
        fee: feeTransaction,
        swap: null,
        pending: true,
        note: "service-fee transfer sent but not confirmed before the timeout; the swap was not sent.",
      };
    }
  }

  // An approval can take long enough for the quote to expire; the swap must be
  // signed against a still-current route, not the one that paid for approval.
  assertQuoteFresh();
  const swapGas = bufferedGas(await estimateGas(rpc, wallet.address, to, data, value));
  const latestBalance = await readBalance(rpc, wallet.address);
  const swapBudget = value + swapGas * feePerGas;
  if (latestBalance < swapBudget + feeBudget) {
    throw new ChainError(
      `insufficient native balance for the swap and fee: need ${swapBudget + feeBudget}, wallet has ${latestBalance}`,
      "swap_insufficient_funds",
    );
  }

  // Gas estimation and balance reads can themselves outlast a short quote.
  assertQuoteFresh();
  const swap = await signTransaction({
    to,
    data,
    value,
    nonce: nextNonce,
    chainId,
    gasLimit: swapGas,
    fees,
    wallet,
  });

  if (!options.broadcast) {
    return {
      ok: true,
      broadcast: false,
      chainId,
      from: wallet.address,
      quote: summary,
      approvalRequired: false,
      approvals,
      ...(feeTransaction ? { fee: feeTransaction } : {}),
      swap,
      pending: false,
      note: "signed only; pass --broadcast to send it.",
    };
  }

  swap.receipt = await sendAndWait(
    rpc,
    swap.rawTransaction,
    options.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS,
    options.pollIntervalMs ?? DEFAULT_POLL_MS,
  );
  if (swap.receipt.status === "reverted") {
    throw new ChainError(
      `swap transaction reverted (hash ${swap.receipt.hash})`,
      "swap_failed",
    );
  }

  return {
    ok: true,
    broadcast: true,
    chainId,
    from: wallet.address,
    quote: summary,
    approvalRequired: approvals.length > 0,
    approvals,
    ...(feeTransaction ? { fee: feeTransaction } : {}),
    swap,
    pending: swap.receipt.status === "pending",
    note:
      swap.receipt.status === "success"
        ? "swap confirmed."
        : "swap sent but not confirmed before the timeout; check the hash.",
  };
}
