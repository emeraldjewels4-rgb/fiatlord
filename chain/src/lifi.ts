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

import { ChainError, errorMessage } from "./errors.ts";
import { jsonObject } from "./fetch.ts";
import type { FetchLike } from "./fetch.ts";

export interface TokenRef {
  address: string;
  chainId: number;
  symbol: string;
  decimals: number;
  priceUSD: number | null;
}

export interface AggregatorRequest {
  fromChain: number | string;
  toChain: number | string;
  fromToken: string;
  toToken: string;
  /** smallest units of the source token */
  fromAmount: bigint;
  fromAddress: string;
  toAddress?: string;
  slippage?: number;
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
  /** The spender a source ERC-20 must approve, when LI.FI names one. */
  approvalAddress: string | null;
  /** The route's output recipient, when LI.FI names one */
  toAddress?: string | null;
  transactionRequest: Record<string, unknown> | null;
}

export interface Aggregator {
  readonly source: string;
  quote(request: AggregatorRequest): Promise<AggregatorQuote>;
}

export interface LifiOptions {
  baseUrl?: string;
  apiKey?: string | null;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}

const DEFAULT_BASE_URL = "https://li.quest/v1";
const DEFAULT_TIMEOUT_MS = 8_000;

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
  if (!address || !symbol || !Number.isInteger(decimals) || !Number.isInteger(chainId)) {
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
 * A transaction is only sendable when it names a contract and carries calldata.
 * An empty object is not a route, and calling it executable would invite a
 * wallet to sign nothing.
 */
function transactionRequest(value: unknown): Record<string, unknown> | null {
  const record = jsonObject(value);
  if (!record) return null;
  const to = record.to;
  const data = record.data;
  if (typeof to !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(to)) return null;
  if (typeof data !== "string" || !/^0x[0-9a-fA-F]*$/.test(data)) return null;
  return record;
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
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;

  constructor(options: LifiOptions = {}) {
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.apiKey = options.apiKey ?? null;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async quote(request: AggregatorRequest): Promise<AggregatorQuote> {
    const url = new URL(`${this.baseUrl}/quote`);
    url.searchParams.set("fromChain", String(request.fromChain));
    url.searchParams.set("toChain", String(request.toChain));
    url.searchParams.set("fromToken", request.fromToken);
    url.searchParams.set("toToken", request.toToken);
    url.searchParams.set("fromAmount", request.fromAmount.toString());
    url.searchParams.set("fromAddress", request.fromAddress);
    if (request.toAddress) url.searchParams.set("toAddress", request.toAddress);
    if (request.slippage !== undefined) url.searchParams.set("slippage", String(request.slippage));

    const headers: Record<string, string> = { accept: "application/json" };
    if (this.apiKey) headers["x-lifi-api-key"] = this.apiKey;

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        headers,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      throw new ChainError(`LI.FI is unreachable: ${errorMessage(error)}`, "lifi_unavailable");
    }

    if (!response.ok) {
      let detail = "";
      try {
        detail = (await response.text()).slice(0, 200).replace(/\s+/g, " ").trim();
      } catch {
        // the status alone is still a useful refusal
      }
      throw new ChainError(
        `LI.FI returned HTTP ${response.status}${detail ? `: ${detail}` : ""}`,
        "lifi_unavailable",
      );
    }

    let body: unknown;
    try {
      body = await response.json();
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

    const duration = Number(estimate.executionDuration);
    const request_ = transactionRequest(root.transactionRequest);
    const rawApproval = estimate.approvalAddress;
    const approval =
      typeof rawApproval === "string" && /^0x[0-9a-fA-F]{40}$/.test(rawApproval)
        ? rawApproval
        : null;
    const toAddress =
      typeof action.toAddress === "string" && action.toAddress.length > 0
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
    };
  }
}
