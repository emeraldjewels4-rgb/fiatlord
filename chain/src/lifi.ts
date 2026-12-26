/**
 * LI.FI aggregator quotes.
 *
 * LI.FI routes a swap across the DEXes and bridges it supports (64 EVM chains
 * at the time of writing) and returns an executable quote: `toAmount` is what
 * the route expects to deliver and `toAmountMin` is what it guarantees after
 * slippage. The API is public; an API key only raises the rate limit.
 *
 * Native Bitcoin is not an EVM chain and is not in LI.FI's chain list, so a
 * BTC quote comes from the fiat book instead. This client is only
 * the on-chain venue.
 */

import { raceWithSignal } from "./abort.ts";
import { ChainError, errorMessage } from "./errors.ts";
import { jsonObject } from "./fetch.ts";
import {
  DEFAULT_READ_ONLY_MAX_RESPONSE_BYTES,
  readCappedText,
} from "./read-only-json.ts";
import type { Logger } from "./log.ts";
import type { QuoteMetrics } from "./quote-metrics.ts";
import type { FetchLike } from "./fetch.ts";

export interface TokenRef {
  address: string;
  chainId: number;
  symbol: string;
  decimals: number;
  priceUSD: number | null;
}

/** A basis-point service fee requested from the aggregator in the source asset. */
export interface AggregatorFee {
  asset: string;
  amount: bigint;
  wallet: string;
  bps: number;
}

export interface AggregatorRequest {
  fromChain: number | string;
  toChain: number | string;
  /** Numeric chain ids resolved by the caller, when available. */
  fromChainId?: number;
  toChainId?: number;
  fromToken: string;
  toToken: string;
  /** Display symbols, when the caller has them. */
  fromSymbol?: string;
  toSymbol?: string;
  fromDecimals?: number;
  toDecimals?: number;
  /** smallest units of the source token */
  fromAmount: bigint;
  fromAddress: string;
  toAddress?: string;
  slippage?: number;
  /** Settle this basis-point fee atomically from the source amount. */
  fee?: AggregatorFee;
}

export interface AggregatorQuote {
  source: string;
  id: string;
  tool: string;
  fromChainId: number;
  toChainId: number;
  fromToken: TokenRef;
  toToken: TokenRef;
  fromAmount: bigint;
  toAmount: bigint;
  toAmountMin: bigint;
  feeUsd: number;
  durationSec: number;
  /** The spender a source ERC-20 must approve, when the provider names one. */
  approvalAddress: string | null;
  /** The route's output recipient, when the provider names one. */
  toAddress?: string | null;
  transactionRequest: Record<string, unknown> | null;
  /** The fee the provider confirmed as included in the route, if requested. */
  serviceFee?: AggregatorFee;
}

export interface AggregatorFanout {
  quotes: AggregatorQuote[];
  failures: string[];
}

export interface Aggregator {
  readonly source: string;
  quote(
    request: AggregatorRequest,
    options?: { signal?: AbortSignal },
  ): Promise<AggregatorQuote>;
  /** Query every upstream and return all routes; used by fan-out providers. */
  quoteAll?(
    request: AggregatorRequest,
    options?: { signal?: AbortSignal },
  ): Promise<AggregatorFanout>;
}

export interface LifiOptions {
  baseUrl?: string;
  apiKey?: string | null;
  /** Registered LI.FI integrator id; required to settle distribution fees. */
  integrator?: string | null;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  /** Short cache for identical quotes; 0 disables it. */
  cacheTtlMs?: number;
  now?: () => number;
  log?: Logger;
  metrics?: QuoteMetrics;
}

const DEFAULT_BASE_URL = "https://li.quest/v1";
const DEFAULT_TIMEOUT_MS = 8_000;
const DEFAULT_CACHE_TTL_MS = 2_000;

function integer(value: unknown): bigint | null {
  const text = typeof value === "string" ? value.trim() : "";
  if (!/^\d+$/.test(text)) return null;
  try {
    return BigInt(text);
  } catch {
    return null;
  }
}

function tokenRef(value: unknown): TokenRef | null {
  const token = jsonObject(value);
  if (!token) return null;

  const address = typeof token.address === "string" ? token.address : null;
  const symbol = typeof token.symbol === "string" ? token.symbol : null;
  const decimals = Number(token.decimals);
  const chainId = Number(token.chainId);
  if (
    !address ||
    !/^0x[0-9a-fA-F]{40}$/.test(address) ||
    !symbol ||
    !Number.isInteger(decimals) ||
    decimals < 0 ||
    decimals > 36 ||
    !Number.isInteger(chainId) ||
    chainId <= 0
  ) {
    return null;
  }

  const rawPrice = token.priceUSD;
  const price = rawPrice === undefined || rawPrice === null ? null : Number(rawPrice);
  return {
    address,
    chainId,
    symbol,
    decimals,
    priceUSD: price !== null && Number.isFinite(price) && price > 0 ? price : null,
  };
}

/**
 * A transaction is only sendable when it names a non-zero contract and carries
 * non-empty, byte-aligned calldata. An empty object is not a route, and calling
 * it executable would invite a wallet to sign nothing.
 */
export function isSendableTransaction(value: Record<string, unknown> | null): boolean {
  if (!value) return false;
  const to = value.to;
  const data = value.data;
  const rawValue = value.value;
  if (
    typeof to !== "string" ||
    !/^0x[0-9a-fA-F]{40}$/.test(to) ||
    to.toLowerCase() === "0x0000000000000000000000000000000000000000"
  ) {
    return false;
  }
  if (typeof data !== "string" || !/^0x[0-9a-fA-F]+$/.test(data) || data.length % 2 !== 0) {
    return false;
  }
  if (
    rawValue !== undefined &&
    (typeof rawValue !== "string" || !/^(0x[0-9a-fA-F]+|\d+)$/.test(rawValue))
  ) {
    return false;
  }
  return true;
}

function transactionRequest(value: unknown): Record<string, unknown> | null {
  const record = jsonObject(value);
  return record && isSendableTransaction(record) ? record : null;
}

function sameTokenAddress(a: string, b: string): boolean {
  const left = a.toLowerCase();
  const right = b.toLowerCase();
  const native = new Set(["0x0000000000000000000000000000000000000000", "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"]);
  return left === right || (native.has(left) && native.has(right));
}

/**
 * LI.FI takes distribution fees as a decimal fraction of the source amount.
 * Basis points map exactly: 10 bps is 0.001. Verify that the requested amount
 * is the floored bps share before sending it, so a malformed request cannot
 * claim one rate while asking the provider for another amount.
 */
function feePercentage(fee: AggregatorFee, fromAmount: bigint): string {
  if (!Number.isInteger(fee.bps) || fee.bps <= 0 || fee.bps > 9_999) {
    throw new ChainError("the service fee must be between 1 and 9999 bps", "lifi_fee_invalid");
  }
  if (!/^0x[0-9a-fA-F]{40}$/.test(fee.wallet)) {
    throw new ChainError("the service-fee receiver is not an EVM address", "lifi_fee_invalid");
  }
  if (fromAmount <= 0n) {
    throw new ChainError("the source amount must be positive", "lifi_fee_invalid");
  }
  const expected = (fromAmount * BigInt(fee.bps)) / 10_000n;
  if (fee.amount !== expected) {
    throw new ChainError(
      `the service fee amount ${fee.amount} does not match ${fee.bps} bps of ${fromAmount}`,
      "lifi_fee_invalid",
    );
  }
  const fraction = fee.bps.toString().padStart(4, "0").replace(/0+$/, "");
  return `0.${fraction}`;
}

function distributionFee(
  value: unknown,
  fromToken: TokenRef,
  requested: AggregatorFee,
): AggregatorFee {
  const costs = Array.isArray(value) ? value.map(jsonObject) : [];
  const distributions = costs.filter((cost) => cost?.name === "Distributions");
  if (distributions.length === 0) {
    throw new ChainError(
      "LI.FI did not include the requested service fee in the route",
      "lifi_fee_missing",
    );
  }
  if (distributions.length !== 1) {
    throw new ChainError(
      "LI.FI returned an ambiguous service-fee distribution",
      "lifi_fee_mismatch",
    );
  }
  const distribution = distributions[0]!;
  const token = jsonObject(distribution.token);
  const split = jsonObject(distribution.feeSplit);
  const recipients = Array.isArray(split?.recipients)
    ? split.recipients.map(jsonObject)
    : [];
  const recipient = recipients.find(
    (entry) =>
      entry?.type === "DISTRIBUTION" &&
      typeof entry.walletAddress === "string" &&
      sameTokenAddress(entry.walletAddress, requested.wallet),
  );
  const total = integer(distribution.amount);
  const amount = integer(recipient?.fee);
  if (
    distribution.included !== true ||
    !token ||
    Number(token.chainId) !== fromToken.chainId ||
    typeof token.address !== "string" ||
    !sameTokenAddress(token.address, fromToken.address) ||
    total === null ||
    total !== requested.amount ||
    amount === null ||
    amount !== requested.amount ||
    requested.asset.toLowerCase() !== fromToken.symbol.toLowerCase()
  ) {
    throw new ChainError(
      "LI.FI returned a different service fee than requested",
      "lifi_fee_mismatch",
    );
  }
  return requested;
}

function feeUsd(estimate: Record<string, unknown> | null): number {
  let total = 0;
  for (const key of ["feeCosts", "gasCosts"]) {
    const list = estimate?.[key];
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const record = jsonObject(item);
      const usd = record ? Number(record.amountUSD) : Number.NaN;
      if (Number.isFinite(usd) && usd > 0) total += usd;
    }
  }
  return total;
}

export class LifiClient implements Aggregator {
  readonly source = "lifi";
  private readonly baseUrl: string;
  private readonly apiKey: string | null;
  private readonly integrator: string | null;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly cacheTtlMs: number;
  private readonly now: () => number;
  private readonly log: Logger | null;
  private readonly metrics: QuoteMetrics | null;
  private readonly cache = new Map<string, { at: number; quote: AggregatorQuote }>();
  private readonly inflight = new Map<
    string,
    { promise: Promise<AggregatorQuote>; controller: AbortController; waiters: number }
  >();

  constructor(options: LifiOptions = {}) {
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.apiKey = options.apiKey ?? null;
    this.integrator = options.integrator?.trim() || null;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? null;
    this.metrics = options.metrics ?? null;
  }

  async quote(
    request: AggregatorRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<AggregatorQuote> {
    options.signal?.throwIfAborted();
    if (request.fee && !this.integrator) {
      throw new ChainError(
        "LI.FI needs a registered integrator id to settle the service fee; set LIFI_INTEGRATOR",
        "lifi_integrator_missing",
      );
    }
    const key = this.cacheKey(request);
    const at = this.now();
    this.pruneCache(at);
    const cached = this.cache.get(key);
    if (cached && at - cached.at >= 0 && at - cached.at < this.cacheTtlMs) {
      this.metrics?.record("lifi_cache_hit");
      this.log?.debug("lifi cache", { hit: true });
      return cached.quote;
    }
    if (cached) this.cache.delete(key);

    const existing = this.inflight.get(key);
    if (existing) {
      this.metrics?.record("lifi_cache_miss");
      this.metrics?.record("lifi_single_flight");
      this.log?.debug("lifi cache", { hit: false, singleFlight: true });
      existing.waiters += 1;
      try {
        return await raceWithSignal(existing.promise, options.signal);
      } finally {
        existing.waiters -= 1;
        if (existing.waiters === 0 && this.inflight.get(key) === existing) {
          existing.controller.abort();
        }
      }
    }

    this.metrics?.record("lifi_cache_miss");
    this.log?.debug("lifi cache", { hit: false });
    const controller = new AbortController();
    const pending = this.fetchQuote(request, controller.signal)
      .then((quote) => {
        this.metrics?.record("lifi_success");
        if (this.cacheTtlMs > 0) this.cache.set(key, { at: this.now(), quote });
        return quote;
      })
      .catch((error: unknown) => {
        this.metrics?.record("lifi_failure");
        throw error;
      })
      .finally(() => {
        if (this.inflight.get(key)?.promise === pending) this.inflight.delete(key);
      });
    const entry = { promise: pending, controller, waiters: 1 };
    this.inflight.set(key, entry);
    try {
      return await raceWithSignal(pending, options.signal);
    } finally {
      entry.waiters -= 1;
      if (entry.waiters === 0 && this.inflight.get(key) === entry) controller.abort();
    }
  }

  private pruneCache(at: number): void {
    if (this.cache.size === 0) return;
    for (const [key, entry] of this.cache) {
      if (at - entry.at >= this.cacheTtlMs) this.cache.delete(key);
    }
    // A long-lived desk can see many distinct routes between TTL sweeps; keep
    // the map bounded even when every entry is still young.
    while (this.cache.size > 256) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }

  private cacheKey(request: AggregatorRequest): string {
    return JSON.stringify([
      String(request.fromChain),
      String(request.toChain),
      request.fromToken,
      request.toToken,
      request.fromAmount.toString(),
      request.fromAddress,
      request.toAddress ?? "",
      request.slippage ?? null,
      request.fee?.wallet ?? "",
      request.fee?.amount.toString() ?? "",
      request.fee?.bps ?? "",
    ]);
  }

  private async fetchQuote(
    request: AggregatorRequest,
    signal?: AbortSignal,
  ): Promise<AggregatorQuote> {
    const url = new URL(`${this.baseUrl}/quote`);
    url.searchParams.set("fromChain", String(request.fromChain));
    url.searchParams.set("toChain", String(request.toChain));
    url.searchParams.set("fromToken", request.fromToken);
    url.searchParams.set("toToken", request.toToken);
    url.searchParams.set("fromAmount", request.fromAmount.toString());
    url.searchParams.set("fromAddress", request.fromAddress);
    if (request.toAddress) url.searchParams.set("toAddress", request.toAddress);
    if (request.slippage !== undefined) url.searchParams.set("slippage", String(request.slippage));
    if (this.integrator) url.searchParams.set("integrator", this.integrator);
    if (request.fee) {
      url.searchParams.set("distributionFees[0][receiver]", request.fee.wallet);
      url.searchParams.set(
        "distributionFees[0][percentage]",
        feePercentage(request.fee, request.fromAmount),
      );
    }

    const headers: Record<string, string> = { accept: "application/json" };
    if (this.apiKey) headers["x-lifi-api-key"] = this.apiKey;

    const timeout = AbortSignal.timeout(this.timeoutMs);
    const requestSignal = signal ? AbortSignal.any([timeout, signal]) : timeout;
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        headers,
        signal: requestSignal,
      });
    } catch (error) {
      throw new ChainError(`LI.FI is unreachable: ${errorMessage(error)}`, "lifi_unavailable");
    }

    if (!response.ok) {
      // Do not echo an upstream body: it can contain request details or HTML,
      // and the caller only needs the stable status and error code.
      throw new ChainError(
        `LI.FI returned HTTP ${response.status}`,
        "lifi_unavailable",
      );
    }

    const text = await readCappedText(response, DEFAULT_READ_ONLY_MAX_RESPONSE_BYTES, () =>
      new ChainError(
        `LI.FI response exceeded ${DEFAULT_READ_ONLY_MAX_RESPONSE_BYTES} bytes`,
        "lifi_invalid_response",
      ),
    );
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch (error) {
      throw new ChainError(`LI.FI answered without JSON: ${errorMessage(error)}`, "lifi_invalid_response");
    }

    const root = jsonObject(body);
    const estimate = jsonObject(root?.estimate);
    const action = jsonObject(root?.action);
    const fromToken = tokenRef(action?.fromToken);
    const toToken = tokenRef(action?.toToken);
    const toAmount = integer(estimate?.toAmount);
    const toAmountMin = integer(estimate?.toAmountMin);

    if (!root || !estimate || !action || !fromToken || !toToken || toAmount === null) {
      throw new ChainError("LI.FI quote is missing its amount or token fields", "lifi_invalid_response");
    }
    // Without the aggregator's own minimum there is no guaranteed output; do
    // not turn "absent" into "zero slippage" by copying toAmount.
    if (toAmountMin === null) {
      throw new ChainError("LI.FI quote is missing its guaranteed minimum (toAmountMin)", "lifi_invalid_response");
    }
    if (toAmount <= 0n || toAmountMin <= 0n || toAmountMin > toAmount) {
      throw new ChainError("LI.FI quote carried an unusable output amount", "lifi_invalid_response");
    }

    const serviceFee = request.fee
      ? distributionFee(estimate.feeCosts, fromToken, request.fee)
      : undefined;
    const duration = Number(estimate.executionDuration);
    const request_ = transactionRequest(root.transactionRequest);
    const rawApproval = estimate.approvalAddress;
    const approval =
      typeof rawApproval === "string" && /^0x[0-9a-fA-F]{40}$/.test(rawApproval)
        ? rawApproval
        : null;
    const toAddress =
      typeof action.toAddress === "string" && /^0x[0-9a-fA-F]{40}$/.test(action.toAddress)
        ? action.toAddress
        : null;

    return {
      source: this.source,
      id: typeof root.id === "string" ? root.id : "",
      tool: typeof root.tool === "string" ? root.tool : "lifi",
      fromChainId: fromToken.chainId,
      toChainId: toToken.chainId,
      fromToken,
      toToken,
      fromAmount: request.fromAmount,
      toAmount,
      toAmountMin,
      feeUsd: feeUsd(estimate),
      durationSec: Number.isFinite(duration) && duration > 0 ? duration : 0,
      approvalAddress: approval,
      toAddress,
      transactionRequest: request_,
      ...(serviceFee ? { serviceFee } : {}),
    };
  }
}
