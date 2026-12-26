/**
 * QuickSwap V2 same-chain quotes.
 *
 * This is a direct on-chain adapter for QuickSwap's Uniswap-V2-style pools.
 * It reads the factory pair and its reserves through the configured EVM RPC
 * URL, computes the constant-product output with QuickSwap's 0.3% fee, and
 * builds executable V2 router calldata. It never signs or sends a transaction.
 *
 * QuickSwap V2 is documented on Polygon (137) and Base (8453). Other QuickSwap
 * deployments use different AMMs (Algebra V3/V4) and are not quoted here.
 * Cross-chain routes remain LI.FI-only. A service fee cannot be settled
 * atomically by the V2 router, so the desk keeps a QuickSwap answer as an
 * indicative reference while fees are enabled.
 */

import { Interface, getAddress } from "ethers";
import { ChainError, errorMessage } from "./errors.ts";
import { jsonObject } from "./fetch.ts";
import type { FetchLike } from "./fetch.ts";
import { isSendableTransaction } from "./lifi.ts";
import type {
  Aggregator,
  AggregatorQuote,
  AggregatorRequest,
  TokenRef,
} from "./lifi.ts";
import type { Logger } from "./log.ts";
import type { QuoteMetrics } from "./quote-metrics.ts";
import { chainIdOf, isEvmAddress, NATIVE_TOKEN_ADDRESS } from "./quote-request.ts";

export interface QuickSwapChain {
  name: string;
  factory: string;
  router: string;
  wrappedNative: string;
  feeBps: number;
}

export const QUICKSWAP_V2_CHAINS: Readonly<Record<number, QuickSwapChain>> = {
  137: {
    name: "Polygon",
    factory: "0x5757371414417b8C6CAad45bAeF941aBc7d3Ab32",
    router: "0xa5E0829CaCEd8fFDD4De3c43696c57F7D7A678ff",
    wrappedNative: "0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270",
    feeBps: 30,
  },
  8453: {
    name: "Base",
    factory: "0xEC6540261aaaE13F236A032d454dc9287E52e56A",
    router: "0x4a012af2b05616Fb390ED32452641C3F04633bb5",
    wrappedNative: "0x4200000000000000000000000000000000000006",
    feeBps: 30,
  },
};

export interface QuickSwapOptions {
  /** EVM RPC URLs keyed by numeric chain id. Empty leaves QuickSwap off. */
  rpcUrls: Readonly<Record<string, string>>;
  /** Optional token addresses keyed as `chainId:SYMBOL`. */
  tokens?: Readonly<Record<string, string>>;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  log?: Logger | null;
  metrics?: QuoteMetrics | null;
  now?: () => number;
}

const DEFAULT_TIMEOUT_MS = 8_000;
const DEFAULT_SLIPPAGE = 0.005;
const SWAP_DEADLINE_SEC = 1_200;
const NATIVE_EEEE = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";

const ERC20 = new Interface(["function decimals() view returns (uint8)"]);
const FACTORY = new Interface([
  "function getPair(address tokenA, address tokenB) view returns (address pair)",
]);
const PAIR = new Interface([
  "function token0() view returns (address)",
  "function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)",
]);
const ROUTER = new Interface([
  "function swapExactETHForTokens(uint amountOutMin, address[] calldata path, address to, uint deadline) payable returns (uint[] memory amounts)",
  "function swapExactTokensForETH(uint amountIn, uint amountOutMin, address[] calldata path, address to, uint deadline) returns (uint[] memory amounts)",
  "function swapExactTokensForTokens(uint amountIn, uint amountOutMin, address[] calldata path, address to, uint deadline) returns (uint[] memory amounts)",
]);

function isNativeToken(token: string): boolean {
  const lower = token.toLowerCase();
  return lower === NATIVE_TOKEN_ADDRESS || lower === NATIVE_EEEE;
}

function canonicalToken(value: string, label: string): string {
  if (!isEvmAddress(value)) {
    throw new ChainError(`${label} is not a 20-byte EVM address`, "quickswap_invalid_token");
  }
  try {
    return getAddress(value.toLowerCase());
  } catch {
    throw new ChainError(`${label} is not a valid EVM address`, "quickswap_invalid_token");
  }
}

function rpcUrlFrom(options: QuickSwapOptions, chainId: number): string {
  const url = options.rpcUrls[String(chainId)];
  if (typeof url !== "string" || url.trim() === "") {
    throw new ChainError(
      `no QuickSwap RPC URL is configured for chain ${chainId}`,
      "quickswap_unavailable",
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    throw new ChainError(`QuickSwap RPC URL for chain ${chainId} is not a URL`, "quickswap_unavailable");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ChainError(`QuickSwap RPC URL for chain ${chainId} must use http or https`, "quickswap_unavailable");
  }
  return url.trim();
}

interface ResolvedToken {
  /** Address reported on the quote; native sentinels stay as the caller sent them. */
  requestAddress: string;
  /** Wrapped address used for the pair and router path. */
  pairToken: string;
  native: boolean;
  decimals: number;
}

export class QuickSwapClient implements Aggregator {
  readonly source = "quickswap";
  private readonly rpcUrls: Readonly<Record<string, string>>;
  private readonly tokens: Readonly<Record<string, string>>;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly log: Logger | null;
  private readonly metrics: QuoteMetrics | null;
  private readonly now: () => number;

  constructor(options: QuickSwapOptions) {
    this.rpcUrls = options.rpcUrls ?? {};
    this.tokens = options.tokens ?? {};
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.log = options.log ?? null;
    this.metrics = options.metrics ?? null;
    this.now = options.now ?? Date.now;
  }

  async quote(
    request: AggregatorRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<AggregatorQuote> {
    options.signal?.throwIfAborted();
    this.metrics?.record("quickswap_request");
    try {
      const quote = await this.fetchQuote(request, options.signal);
      this.metrics?.record("quickswap_success");
      this.log?.debug("quickswap quote", { chainId: quote.fromChainId, tool: quote.tool });
      return quote;
    } catch (error) {
      this.metrics?.record("quickswap_failure");
      throw error;
    }
  }

  private async fetchQuote(
    request: AggregatorRequest,
    signal?: AbortSignal,
  ): Promise<AggregatorQuote> {
    if (request.fee) {
      throw new ChainError(
        "QuickSwap V2 cannot settle a service fee in the source asset atomically",
        "fee_unsupported",
      );
    }
    const fromChain = request.fromChainId ?? chainIdOf(request.fromChain);
    const toChain = request.toChainId ?? chainIdOf(request.toChain);
    if (fromChain === null || toChain === null) {
      throw new ChainError("QuickSwap requires numeric chain ids", "quickswap_unsupported");
    }
    if (fromChain !== toChain) {
      throw new ChainError(
        "QuickSwap V2 only quotes same-chain swaps; cross-chain execution requires LI.FI",
        "quickswap_unsupported",
      );
    }
    const chain = QUICKSWAP_V2_CHAINS[fromChain];
    if (!chain) {
      throw new ChainError(
        `QuickSwap V2 is not configured for chain ${fromChain}`,
        "quickswap_unsupported",
      );
    }
    if (!request.fromAddress) {
      throw new ChainError("QuickSwap needs a sender address", "bad_request");
    }
    const rpcUrl = rpcUrlFrom({ rpcUrls: this.rpcUrls }, fromChain);

    const [from, to] = await Promise.all([
      this.resolveToken(rpcUrl, fromChain, chain, request.fromToken, request.fromSymbol, request.fromDecimals, "from", signal),
      this.resolveToken(rpcUrl, fromChain, chain, request.toToken, request.toSymbol, request.toDecimals, "to", signal),
    ]);
    if (from.pairToken.toLowerCase() === to.pairToken.toLowerCase()) {
      throw new ChainError("QuickSwap source and destination tokens are the same", "quickswap_unsupported");
    }

    const pairResult = await this.call(
      rpcUrl,
      chain.factory,
      FACTORY,
      "getPair",
      [from.pairToken, to.pairToken],
      signal,
    );
    const pairRaw = String(pairResult[0] ?? "");
    if (!isEvmAddress(pairRaw) || BigInt(pairRaw) === 0n) {
      throw new ChainError(
        `QuickSwap has no V2 pool for ${request.fromSymbol ?? request.fromToken}/${request.toSymbol ?? request.toToken} on chain ${fromChain}`,
        "quickswap_no_pool",
      );
    }
    const pair = canonicalToken(pairRaw, "QuickSwap pair");

    const [token0Result, reservesResult] = await Promise.all([
      this.call(rpcUrl, pair, PAIR, "token0", [], signal),
      this.call(rpcUrl, pair, PAIR, "getReserves", [], signal),
    ]);
    const token0 = canonicalToken(String(token0Result[0] ?? ""), "QuickSwap token0");
    const reserve0 = BigInt(reservesResult[0] ?? 0n);
    const reserve1 = BigInt(reservesResult[1] ?? 0n);
    const fromIsToken0 = token0.toLowerCase() === from.pairToken.toLowerCase();
    if (!fromIsToken0 && token0.toLowerCase() !== to.pairToken.toLowerCase()) {
      throw new ChainError("QuickSwap pair does not contain the requested tokens", "quickswap_invalid_response");
    }
    const reserveIn = fromIsToken0 ? reserve0 : reserve1;
    const reserveOut = fromIsToken0 ? reserve1 : reserve0;
    if (reserveIn <= 0n || reserveOut <= 0n) {
      throw new ChainError("QuickSwap pool has no liquidity", "quickswap_no_pool");
    }

    const feeFactor = BigInt(10_000 - chain.feeBps);
    const amountInWithFee = request.fromAmount * feeFactor;
    const toAmount =
      (amountInWithFee * reserveOut) / (reserveIn * 10_000n + amountInWithFee);
    if (toAmount <= 0n) {
      throw new ChainError("QuickSwap quote output is zero", "quickswap_invalid_response");
    }
    const slippage = request.slippage ?? DEFAULT_SLIPPAGE;
    const slippageBps = Math.round(slippage * 10_000);
    if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps >= 10_000) {
      throw new ChainError("QuickSwap slippage must be between 0 and 1", "bad_request");
    }
    const toAmountMin = (toAmount * BigInt(10_000 - slippageBps)) / 10_000n;
    if (toAmountMin <= 0n) {
      throw new ChainError("QuickSwap quote has no positive guaranteed minimum", "quickswap_invalid_response");
    }

    const recipient = request.toAddress ?? request.fromAddress;
    const deadline = BigInt(Math.floor(this.now() / 1_000) + SWAP_DEADLINE_SEC);
    const path = from.native
      ? [chain.wrappedNative, to.pairToken]
      : to.native
        ? [from.pairToken, chain.wrappedNative]
        : [from.pairToken, to.pairToken];
    let data: string;
    let value = 0n;
    if (from.native) {
      data = ROUTER.encodeFunctionData("swapExactETHForTokens", [
        toAmountMin,
        path,
        recipient,
        deadline,
      ]);
      value = request.fromAmount;
    } else if (to.native) {
      data = ROUTER.encodeFunctionData("swapExactTokensForETH", [
        request.fromAmount,
        toAmountMin,
        path,
        recipient,
        deadline,
      ]);
    } else {
      data = ROUTER.encodeFunctionData("swapExactTokensForTokens", [
        request.fromAmount,
        toAmountMin,
        path,
        recipient,
        deadline,
      ]);
    }
    const transactionRequest: Record<string, unknown> = {
      from: request.fromAddress,
      to: chain.router,
      data,
      value: `0x${value.toString(16)}`,
    };
    if (!isSendableTransaction(transactionRequest)) {
      throw new ChainError("QuickSwap could not build a sendable transaction", "quickswap_invalid_response");
    }

    const fromToken: TokenRef = {
      address: from.requestAddress,
      chainId: fromChain,
      symbol: request.fromSymbol ?? (from.native ? "NATIVE" : request.fromToken),
      decimals: from.decimals,
      priceUSD: null,
    };
    const toToken: TokenRef = {
      address: to.requestAddress,
      chainId: fromChain,
      symbol: request.toSymbol ?? (to.native ? "NATIVE" : request.toToken),
      decimals: to.decimals,
      priceUSD: null,
    };

    return {
      source: this.source,
      id: `quickswap-v2:${fromChain}:${pair.toLowerCase()}`,
      tool: "quickswap-v2",
      fromChainId: fromChain,
      toChainId: fromChain,
      fromToken,
      toToken,
      fromAmount: request.fromAmount,
      toAmount,
      toAmountMin,
      feeUsd: 0,
      durationSec: 0,
      approvalAddress: from.native ? null : chain.router,
      toAddress: recipient,
      transactionRequest,
    };
  }

  private async resolveToken(
    rpcUrl: string,
    chainId: number,
    chain: QuickSwapChain,
    token: string,
    symbol: string | undefined,
    decimals: number | undefined,
    side: "from" | "to",
    signal?: AbortSignal,
  ): Promise<ResolvedToken> {
    if (isNativeToken(token)) {
      return {
        requestAddress: token,
        pairToken: chain.wrappedNative,
        native: true,
        decimals: decimals ?? 18,
      };
    }
    let address: string;
    if (isEvmAddress(token)) {
      address = canonicalToken(token, `${side} token`);
    } else {
      const key = `${chainId}:${token.trim().toUpperCase()}`;
      const mapped = this.tokens[key];
      if (typeof mapped !== "string" || mapped.trim() === "") {
        throw new ChainError(
          `QuickSwap token ${JSON.stringify(token)} is not configured for chain ${chainId}; use a token address or set fiat.quickSwapTokens`,
          "quickswap_token_unknown",
        );
      }
      address = canonicalToken(mapped.trim(), `${side} token`);
    }
    const resolvedDecimals = decimals ?? (await this.tokenDecimals(rpcUrl, address, signal));
    return {
      requestAddress: address,
      pairToken: address,
      native: false,
      decimals: resolvedDecimals,
    };
  }

  private async tokenDecimals(
    rpcUrl: string,
    token: string,
    signal?: AbortSignal,
  ): Promise<number> {
    const result = await this.call(rpcUrl, token, ERC20, "decimals", [], signal);
    const value = Number(result[0]);
    if (!Number.isInteger(value) || value < 0 || value > 36) {
      throw new ChainError("QuickSwap token returned invalid decimals", "quickswap_invalid_response");
    }
    return value;
  }

  private async call(
    rpcUrl: string,
    to: string,
    iface: Interface,
    fn: string,
    args: readonly unknown[],
    signal?: AbortSignal,
  ): Promise<ReturnType<Interface["decodeFunctionResult"]>> {
    const data = iface.encodeFunctionData(fn, args);
    const result = await this.rpc(rpcUrl, "eth_call", [{ to, data }, "latest"], signal);
    if (typeof result !== "string" || !/^0x[0-9a-fA-F]*$/.test(result)) {
      throw new ChainError("QuickSwap RPC returned invalid eth_call data", "quickswap_invalid_response");
    }
    try {
      return iface.decodeFunctionResult(fn, result);
    } catch {
      throw new ChainError(`QuickSwap RPC returned invalid ${fn} data`, "quickswap_invalid_response");
    }
  }

  private async rpc(
    url: string,
    method: string,
    params: unknown[],
    signal?: AbortSignal,
  ): Promise<unknown> {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const requestSignal = signal ? AbortSignal.any([timeout, signal]) : timeout;
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: requestSignal,
      });
    } catch (error) {
      throw new ChainError(`QuickSwap RPC is unreachable: ${errorMessage(error)}`, "quickswap_unavailable");
    }
    if (!response.ok) {
      throw new ChainError(`QuickSwap RPC returned HTTP ${response.status}`, "quickswap_unavailable");
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch (error) {
      throw new ChainError(`QuickSwap RPC answered without JSON: ${errorMessage(error)}`, "quickswap_invalid_response");
    }
    const root = jsonObject(body);
    if (!root) {
      throw new ChainError("QuickSwap RPC answered with a non-object", "quickswap_invalid_response");
    }
    if (root.error !== undefined) {
      const detail = jsonObject(root.error);
      const message =
        (typeof detail?.message === "string" && detail.message) ||
        (typeof root.error === "string" && root.error) ||
        "unknown JSON-RPC error";
      throw new ChainError(`QuickSwap RPC ${method} failed: ${message}`, "quickswap_unavailable");
    }
    return root.result;
  }
}
