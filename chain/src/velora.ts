/**
 * Velora (formerly ParaSwap) Market API quote path.
 *
 * This is the independent same-chain fallback for executable EVM routes.
 * LI.FI remains the first provider and the only cross-chain one; a LI.FI
 * outage must not silently remove same-chain execution. Velora quotes the
 * same chain separately. Its price route is not LI.FI-shaped, so the response
 * is normalized into the same AggregatorQuote contract and still passes
 * QuoteService's route-safety checks.
 *
 * The adapter uses the fused GET /swap endpoint: it returns both the
 * priceRoute and the ready-to-broadcast txParams in one call, and does not
 * require the wallet to have an allowance or balance. That is the right
 * trade-off for a fallback; it gives up RFQ liquidity and some rate limit.
 *
 * The Market API is same-chain only. A cross-chain request is refused here so
 * the fallback tries the next provider instead of pretending to bridge;
 * cross-chain execution still requires LI.FI.
 */

import { ChainError, errorMessage } from "./errors.ts";
import { jsonObject, positiveNumber } from "./fetch.ts";
import {
  DEFAULT_READ_ONLY_MAX_RESPONSE_BYTES,
  readCappedText,
} from "./read-only-json.ts";
import type { FetchLike } from "./fetch.ts";
import type { Logger } from "./log.ts";
import { NATIVE_TOKEN_ADDRESS, chainIdOf, isEvmAddress } from "./quote-request.ts";
import type { QuoteMetrics } from "./quote-metrics.ts";
import { isSendableTransaction } from "./lifi.ts";
import type { Aggregator, AggregatorQuote, AggregatorRequest, TokenRef } from "./lifi.ts";

const DEFAULT_BASE_URL = "https://api.velora.xyz";
const DEFAULT_TIMEOUT_MS = 8_000;
const DEFAULT_SLIPPAGE = 0.005;
/** Velora's mixed-case placeholder for native ETH; the zero address is rejected. */
const VELORA_NATIVE_TOKEN = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
/** Contract methods that support a distinct output receiver. */
const SWAP_AND_TRANSFER_METHODS = "simpleSwap,multiSwap,megaSwap";

export interface VeloraOptions {
  baseUrl?: string;
  /** Optional project label sent as Velora's `partner` parameter. */
  partner?: string | null;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  log?: Logger;
  metrics?: QuoteMetrics;
}

function integer(value: unknown): bigint | null {
  const text = typeof value === "string" ? value.trim() : "";
  if (!/^\d+$/.test(text)) return null;
  try {
    return BigInt(text);
  } catch {
    return null;
  }
}

function address(value: unknown): string | null {
  return typeof value === "string" && isEvmAddress(value) ? value : null;
}

function symbolFor(token: string, symbol: string | undefined): string {
  return symbol?.trim() || (isEvmAddress(token) ? "TOKEN" : token.trim());
}

function isNativeToken(token: string): boolean {
  const normalized = token.toLowerCase();
  return normalized === NATIVE_TOKEN_ADDRESS || normalized === VELORA_NATIVE_TOKEN.toLowerCase();
}

function toVeloraToken(token: string): string {
  return isNativeToken(token) ? VELORA_NATIVE_TOKEN : token;
}

function fromVeloraToken(routeToken: string, requestedToken: string): string {
  return isNativeToken(routeToken) && isNativeToken(requestedToken) ? requestedToken : routeToken;
}

function slippageBps(requested: number | undefined): number {
  return Math.round((requested ?? DEFAULT_SLIPPAGE) * 10_000);
}

export class VeloraClient implements Aggregator {
  readonly source = "velora";
  private readonly baseUrl: string;
  private readonly partner: string | null;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly log: Logger | null;
  private readonly metrics: QuoteMetrics | null;

  constructor(options: VeloraOptions = {}) {
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.partner = options.partner?.trim() || null;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.log = options.log ?? null;
    this.metrics = options.metrics ?? null;
  }

  async quote(
    request: AggregatorRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<AggregatorQuote> {
    options.signal?.throwIfAborted();
    this.metrics?.record("velora_request");
    try {
      const quote = await this.fetchQuote(request, options.signal);
      this.metrics?.record("velora_success");
      return quote;
    } catch (error) {
      this.metrics?.record("velora_failure");
      throw error;
    }
  }

  private async fetchQuote(
    request: AggregatorRequest,
    signal?: AbortSignal,
  ): Promise<AggregatorQuote> {
    if (request.fee) {
      throw new ChainError(
        "Velora cannot settle a service fee in the source asset atomically",
        "fee_unsupported",
      );
    }
    const fromChain = request.fromChainId ?? chainIdOf(request.fromChain);
    const toChain = request.toChainId ?? chainIdOf(request.toChain);
    if (fromChain === null || toChain === null) {
      throw new ChainError("Velora requires numeric chain ids", "velora_unsupported");
    }
    if (fromChain !== toChain) {
      throw new ChainError(
        "Velora Market API only quotes same-chain swaps; cross-chain execution requires LI.FI",
        "velora_unsupported",
      );
    }
    if (request.fromDecimals === undefined || request.toDecimals === undefined) {
      throw new ChainError("Velora requires the source and destination decimals", "velora_unsupported");
    }

    const recipient = request.toAddress ?? request.fromAddress;
    const bps = slippageBps(request.slippage);
    const swapUrl = new URL(`${this.baseUrl}/swap`);
    swapUrl.searchParams.set("srcToken", toVeloraToken(request.fromToken));
    swapUrl.searchParams.set("srcDecimals", String(request.fromDecimals));
    swapUrl.searchParams.set("destToken", toVeloraToken(request.toToken));
    swapUrl.searchParams.set("destDecimals", String(request.toDecimals));
    swapUrl.searchParams.set("amount", request.fromAmount.toString());
    swapUrl.searchParams.set("side", "SELL");
    swapUrl.searchParams.set("network", String(fromChain));
    swapUrl.searchParams.set("userAddress", request.fromAddress);
    swapUrl.searchParams.set("slippage", String(bps));
    swapUrl.searchParams.set("version", "6.2");
    if (this.partner) swapUrl.searchParams.set("partner", this.partner);
    if (request.toAddress && request.toAddress.toLowerCase() !== request.fromAddress.toLowerCase()) {
      // Swap & Transfer needs a method that carries a beneficiary.
      swapUrl.searchParams.set("receiver", request.toAddress);
      swapUrl.searchParams.set("includeContractMethods", SWAP_AND_TRANSFER_METHODS);
    }

    const body = await this.fetchJson(swapUrl, "swap", signal);
    const root = jsonObject(body);
    const priceRoute = jsonObject(root?.priceRoute);
    if (!priceRoute) {
      throw new ChainError("Velora swap response is missing priceRoute", "velora_invalid_response");
    }

    const network = Number(priceRoute.network);
    const srcToken = address(priceRoute.srcToken);
    const destToken = address(priceRoute.destToken);
    const srcAmount = integer(priceRoute.srcAmount);
    const destAmount = integer(priceRoute.destAmount);
    const srcDecimals = Number(priceRoute.srcDecimals);
    const destDecimals = Number(priceRoute.destDecimals);

    if (
      !Number.isInteger(network) ||
      network !== fromChain ||
      !srcToken ||
      !destToken ||
      srcAmount === null ||
      destAmount === null ||
      !Number.isInteger(srcDecimals) ||
      !Number.isInteger(destDecimals) ||
      srcAmount <= 0n ||
      destAmount <= 0n
    ) {
      throw new ChainError("Velora price route is missing usable token, chain or amount fields", "velora_invalid_response");
    }
    if (srcAmount !== request.fromAmount) {
      throw new ChainError("Velora price route spends a different amount", "velora_invalid_response");
    }
    if (priceRoute.maxImpactReached === true) {
      throw new ChainError("Velora price impact exceeds its route limit", "velora_unavailable");
    }

    const toAmountMin = (destAmount * BigInt(10_000 - bps)) / 10_000n;
    if (toAmountMin <= 0n) {
      throw new ChainError("Velora quote has no positive guaranteed minimum", "velora_invalid_response");
    }

    const transaction = jsonObject(root?.txParams);
    const sendableTransaction = transaction && isSendableTransaction(transaction) ? transaction : null;
    const fromToken: TokenRef = {
      address: fromVeloraToken(srcToken, request.fromToken),
      chainId: fromChain,
      symbol: symbolFor(request.fromToken, request.fromSymbol),
      decimals: srcDecimals,
      priceUSD: null,
    };
    const toToken: TokenRef = {
      address: fromVeloraToken(destToken, request.toToken),
      chainId: toChain,
      symbol: symbolFor(request.toToken, request.toSymbol),
      decimals: destDecimals,
      priceUSD: null,
    };

    const approval = address(priceRoute.tokenTransferProxy);
    const blockNumber = Number(priceRoute.blockNumber);
    const gasCostUsd = positiveNumber(priceRoute.gasCostUSD);
    this.log?.debug("velora quote", {
      network,
      blockNumber: Number.isFinite(blockNumber) ? blockNumber : null,
      executable: sendableTransaction !== null,
    });

    return {
      source: this.source,
      id: `velora-${Number.isFinite(blockNumber) ? blockNumber : network}-${srcAmount}-${destAmount}`,
      tool: "velora",
      fromChainId: fromChain,
      toChainId: toChain,
      fromToken,
      toToken,
      fromAmount: request.fromAmount,
      toAmount: destAmount,
      toAmountMin,
      feeUsd: gasCostUsd ?? 0,
      durationSec: 0,
      approvalAddress: approval,
      toAddress: recipient,
      transactionRequest: sendableTransaction,
    };
  }

  private async fetchJson(
    url: URL,
    label: string,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const requestSignal = signal ? AbortSignal.any([timeout, signal]) : timeout;
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        headers: { accept: "application/json" },
        signal: requestSignal,
      });
    } catch (error) {
      throw new ChainError(`Velora ${label} is unreachable: ${errorMessage(error)}`, "velora_unavailable");
    }
    if (!response.ok) {
      // Do not echo an upstream body: it may contain request details.
      throw new ChainError(`Velora ${label} returned HTTP ${response.status}`, "velora_unavailable");
    }
    const text = await readCappedText(response, DEFAULT_READ_ONLY_MAX_RESPONSE_BYTES, () =>
      new ChainError(
        `Velora ${label} response exceeded ${DEFAULT_READ_ONLY_MAX_RESPONSE_BYTES} bytes`,
        "velora_invalid_response",
      ),
    );
    try {
      return JSON.parse(text);
    } catch (error) {
      throw new ChainError(`Velora ${label} is not JSON: ${errorMessage(error)}`, "velora_invalid_response");
    }
  }
}
