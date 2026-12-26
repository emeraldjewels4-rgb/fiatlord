import { assessAudTradeFee } from "./aud-trade-fee.ts";
import type { AudTradeFee } from "./aud-trade-fee.ts";
/**
 * The quote desk: one request, every venue that can answer, the best output.
 *
 * The on-chain venue is the ordered aggregator chain (LI.FI, then same-chain
 * Velora); LI.FI is the only cross-chain provider. The fiat venue is the
 * merged configured AUD book. Both are priced through the same rules (sell
 * at the bid, buy at the ask, a 0.5% desk spread, fresh two-sided prices only),
 * so their outputs are directly comparable. The best quote wins by output amount, not by arrival
 * order, and every other answer is returned alongside it so the caller can see
 * what was compared. If nothing can quote, the desk says so and why; it never
 * makes up a price to keep the promise of an answer.
 */

import type { FiatConfig, FeesConfig } from "./config.ts";
import { ChainError, errorMessage } from "./errors.ts";
import {
  AUD,
  FIAT_CHAIN,
  applySpreadUnits,
  fromSmallestUnits,
  outlierWarnings,
  quoteFiatSwap,
  toSmallestUnits,
} from "./fiat.ts";
import type { FiatRules } from "./fiat.ts";
import type { FetchLike } from "./fetch.ts";
import type { Logger } from "./log.ts";
import { FanoutAggregator } from "./aggregators.ts";
import { isSendableTransaction, LifiClient } from "./lifi.ts";
import type { Aggregator, AggregatorFanout, AggregatorQuote, AggregatorRequest } from "./lifi.ts";
import { fiatPriceSource } from "./prices.ts";
import type { PriceSource } from "./prices.ts";
import type { QuoteMetrics } from "./quote-metrics.ts";
import { quotePriceSources } from "./quote-provenance.ts";
import { rankQuotes } from "./quote-ranking.ts";
import { chainIdOf, validateQuoteRequest } from "./quote-request.ts";
import { VeloraClient } from "./velora.ts";
import { QuickSwapClient } from "./quickswap.ts";
import type { QuoteRequest } from "./quote-request.ts";
import { audValue, usdBridge, valued } from "./quote-valuation.ts";
import type { Valuation, ValueBasis } from "./quote-valuation.ts";
import { assetFee } from "./fees.ts";
import type { AssetFee } from "./fees.ts";

export type { AssetRef, QuoteRequest } from "./quote-request.ts";
export type { ValueBasis } from "./quote-valuation.ts";

export interface SourceQuote {
  source: string;
  venue: string;
  /** true when the quote is a route this service could send, not a reference */
  executable: boolean;
  amountIn: string;
  amountOut: string;
  amountOutMin: string;
  amountInHuman: number;
  amountOutHuman: number;
  /** AUD value of the input at the bid, and of the output at the last price */
  valueInAud: number | null;
  /** Separate AUD assessment; not included in route amounts or collected. */
  audTradeFee?: AudTradeFee | null;
  valueOutAud: number | null;
  valueInBasis: ValueBasis | null;
  valueOutBasis: ValueBasis | null;
  /** Stablecoin line that supplied a lifi-usd valuation, when one was used. */
  fxBridge?: "usdt" | "usdc";
  rate: number | null;
  feeUsd: number;
  /** true when the venue's output already has its fees deducted */
  feesIncluded: boolean;
  durationSec: number;
  asOf: number;
  /** ready-to-sign transaction for an on-chain route; null for a reference */
  transactionRequest: Record<string, unknown> | null;
  /** The source token the aggregator routed (zero address for a native coin) */
  fromTokenAddress?: string | null;
  fromTokenSymbol?: string | null;
  fromChainId?: number | null;
  toTokenAddress?: string | null;
  toTokenSymbol?: string | null;
  toChainId?: number | null;
  /** The route's output recipient */
  toAddress?: string | null;
  /** The spender a source ERC-20 must approve before the route can run */
  approvalAddress?: string | null;
  /** For a fiat quote, the venues whose prices made up its two legs */
  venues?: string[];
  /** Unix ms after which the quote must be refreshed before execution. */
  expiresAt: number;
  /** The basis-point EVM service fee, when a fee wallet is configured. */
  serviceFee?: AssetFee;
  note?: string;
}

export interface QuoteSuccess {
  ok: true;
  best: SourceQuote;
  bestExecutable: SourceQuote | null;
  quotes: SourceQuote[];
  /** Venues with a fresh two-sided price for the requested pair (and FX bridge) */
  priceSources: string[];
  /** Unix ms after which the answer must be refreshed before execution. */
  expiresAt: number;
  /** A fiat venue that failed while another answered, if any */
  warnings: string[];
  rules: FiatRules;
  asOf: number;
}

export interface QuoteFailure {
  ok: false;
  error: string;
  reasons: string[];
  warnings: string[];
  rules: FiatRules;
  asOf: number;
}

export type QuoteOutcome = QuoteSuccess | QuoteFailure;

export interface QuoteServiceOptions {
  aggregator?: Aggregator | null;
  prices: PriceSource;
  rules: FiatRules;
  /** Known decimals by symbol; absent symbols are trusted to the caller. */
  assetDecimals?: Record<string, number>;
  /** Operator chain-key aliases; no chain keys are bundled. */
  chainKeys?: Readonly<Record<string, number>>;
  metrics?: QuoteMetrics;
  now?: () => number;
  /** Fee rules; omitted keeps the desk fee-free. */
  fees?: FeesConfig;
}

export interface CreateQuoteServiceOptions {
  aggregator?: Aggregator | null;
  /** Route providers; all are queried for each quote when `aggregator` is not supplied. */
  aggregators?: readonly Aggregator[];
  prices?: PriceSource;
  fetchImpl?: FetchLike;
  now?: () => number;
  apiKey?: string | null;
  /** Registered LI.FI integrator id; required when a service fee is enabled. */
  lifiIntegrator?: string | null;
  log?: Logger;
  metrics?: QuoteMetrics;
  chainKeys?: Readonly<Record<string, number>>;
  /** Fee rules; omitted keeps the desk fee-free. */
  fees?: FeesConfig;
}

function isFiatChain(chain: number | string): boolean {
  return chain === FIAT_CHAIN;
}

function isAddress(value: string): boolean {
  return /^0x[0-9a-fA-F]{40}$/.test(value);
}

/**
 * A route is only safe to use when it is the route that was asked for. A
 * caller's wrong chain or decimals would otherwise compare different units and
 * pick a bogus "best", so a mismatch is refused rather than adjusted.
 */
function routeMismatch(
  request: QuoteRequest,
  quote: AggregatorQuote,
  chainKeys: Readonly<Record<string, number>>,
): string[] {
  const problems: string[] = [];
  const fromChain = chainIdOf(request.from.chain, chainKeys);
  const toChain = chainIdOf(request.to.chain, chainKeys);
  if (fromChain === null) {
    problems.push(`fromChain ${JSON.stringify(request.from.chain)} cannot be matched to a numeric chain id`);
  } else if (fromChain !== quote.fromChainId) {
    problems.push(`fromChain is ${fromChain} but the route starts on ${quote.fromChainId}`);
  }
  if (toChain === null) {
    problems.push(`toChain ${JSON.stringify(request.to.chain)} cannot be matched to a numeric chain id`);
  } else if (toChain !== quote.toChainId) {
    problems.push(`toChain is ${toChain} but the route ends on ${quote.toChainId}`);
  }
  if (quote.fromToken.chainId !== quote.fromChainId) {
    problems.push(`the route starts on chain ${quote.fromChainId} but its source token is on ${quote.fromToken.chainId}`);
  }
  if (quote.toToken.chainId !== quote.toChainId) {
    problems.push(`the route ends on chain ${quote.toChainId} but its destination token is on ${quote.toToken.chainId}`);
  }
  if (!isAddress(quote.fromToken.address) || !isAddress(quote.toToken.address)) {
    problems.push("the route token is not a 20-byte EVM address");
  }
  if (request.from.decimals !== undefined && request.from.decimals !== quote.fromToken.decimals) {
    problems.push(`fromDecimals is ${request.from.decimals} but ${quote.fromToken.symbol} has ${quote.fromToken.decimals}`);
  }
  if (request.to.decimals !== undefined && request.to.decimals !== quote.toToken.decimals) {
    problems.push(`toDecimals is ${request.to.decimals} but ${quote.toToken.symbol} has ${quote.toToken.decimals}`);
  }
  if (quote.fromAmount !== request.amount) {
    problems.push(`the route spends ${quote.fromAmount} but the request spends ${request.amount}`);
  }
  if (quote.toAmount <= 0n || quote.toAmountMin <= 0n) {
    problems.push("the route carries a non-positive output or minimum");
  } else if (quote.toAmountMin > quote.toAmount) {
    problems.push("the route guarantees more output than it expects");
  }
  if (isAddress(request.from.token) && request.from.token.toLowerCase() !== quote.fromToken.address.toLowerCase()) {
    problems.push(`fromToken ${request.from.token} is not the route's ${quote.fromToken.address}`);
  }
  if (isAddress(request.to.token) && request.to.token.toLowerCase() !== quote.toToken.address.toLowerCase()) {
    problems.push(`toToken ${request.to.token} is not the route's ${quote.toToken.address}`);
  }
  if (!isAddress(request.from.token) && request.from.token.toLowerCase() !== quote.fromToken.symbol.toLowerCase()) {
    problems.push(`fromToken ${request.from.token} resolved to ${quote.fromToken.symbol}`);
  }
  if (!isAddress(request.to.token) && request.to.token.toLowerCase() !== quote.toToken.symbol.toLowerCase()) {
    problems.push(`toToken ${request.to.token} resolved to ${quote.toToken.symbol}`);
  }
  if (isSendableTransaction(quote.transactionRequest)) {
    const expectedRecipient = request.toAddress ?? request.fromAddress;
    if (!expectedRecipient) {
      problems.push("an executable route needs a recipient");
    } else if (!quote.toAddress) {
      problems.push("the route does not identify its recipient");
    } else if (quote.toAddress.toLowerCase() !== expectedRecipient.toLowerCase()) {
      problems.push(`the route sends output to ${quote.toAddress}, not ${expectedRecipient}`);
    }
  }
  return problems;
}

export class QuoteService {
  private readonly aggregator: Aggregator | null;
  private readonly prices: PriceSource;
  private readonly rules: FiatRules;
  private readonly assetDecimals: Record<string, number> | null;
  private readonly chainKeys: Readonly<Record<string, number>>;
  private readonly feeConfig: FeesConfig | null;
  private readonly metrics: QuoteMetrics | null;
  private readonly now: () => number;

  constructor(options: QuoteServiceOptions) {
    this.aggregator = options.aggregator ?? null;
    this.prices = options.prices;
    this.rules = options.rules;
    this.assetDecimals = options.assetDecimals ?? null;
    this.chainKeys = options.chainKeys ?? {};
    this.feeConfig = options.fees ?? null;
    this.metrics = options.metrics ?? null;
    this.now = options.now ?? Date.now;
  }

  private validateKnownDecimals(request: QuoteRequest): void {
    if (!this.assetDecimals) return;
    for (const [side, asset] of [
      ["from", request.from],
      ["to", request.to],
    ] as const) {
      const configured = this.assetDecimals[asset.symbol.trim().toLowerCase()];
      if (configured !== undefined && asset.decimals !== undefined && configured !== asset.decimals) {
        throw new ChainError(
          `${side}Decimals is ${asset.decimals} but the configured ${asset.symbol} decimals are ${configured}`,
          "bad_request",
        );
      }
    }
  }

  async quote(
    request: QuoteRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<QuoteOutcome> {
    options.signal?.throwIfAborted();
    this.metrics?.record("quote_request");
    validateQuoteRequest(request, this.chainKeys);
    this.validateKnownDecimals(request);

    const reasons: string[] = [];
    const quotes: SourceQuote[] = [];

    const fromFiat = isFiatChain(request.from.chain);
    const toFiat = isFiatChain(request.to.chain);
    const wantsAggregator = this.aggregator !== null && !fromFiat && !toFiat;
    const fromCode = request.from.symbol.toLowerCase();
    const toCode = request.to.symbol.toLowerCase();
    const serviceFee = this.feeConfig
      ? assetFee(this.feeConfig, request.from.symbol, request.amount)
      : null;

    if (wantsAggregator && !request.fromAddress) {
      reasons.push("fromAddress is required for an aggregator quote");
    }

    const pricePromise = this.prices(options.signal)
      .then((result) => ({
        book: result instanceof Map ? result : result.book,
        warnings: result instanceof Map ? [] : result.warnings,
        error: null as string | null,
      }))
      .catch((error: unknown) => ({
        book: null,
        warnings: [] as string[],
        error: errorMessage(error),
      }));

    const aggregator = wantsAggregator ? this.aggregator : null;
    let aggregatorPromise: Promise<AggregatorFanout>;
    if (aggregator && request.fromAddress) {
      const aggregatorRequest: AggregatorRequest = {
        fromChain: request.from.chain,
        toChain: request.to.chain,
        fromChainId: chainIdOf(request.from.chain, this.chainKeys) ?? undefined,
        toChainId: chainIdOf(request.to.chain, this.chainKeys) ?? undefined,
        fromToken: request.from.token,
        toToken: request.to.token,
        fromSymbol: request.from.symbol,
        toSymbol: request.to.symbol,
        fromDecimals: request.from.decimals,
        toDecimals: request.to.decimals,
        fromAmount: request.amount,
        fromAddress: request.fromAddress,
        toAddress: request.toAddress,
        slippage: request.slippage,
        ...(serviceFee
          ? {
              fee: {
                asset: serviceFee.asset,
                amount: BigInt(serviceFee.amount),
                wallet: serviceFee.wallet,
                bps: serviceFee.bps,
              },
            }
          : {}),
      };
      aggregatorPromise = (aggregator.quoteAll
        ? aggregator.quoteAll(aggregatorRequest, options)
        : aggregator.quote(aggregatorRequest, options).then(
            (quote) => ({ quotes: [quote], failures: [] as string[] }),
          )
      ).catch((error: unknown): AggregatorFanout => ({
        quotes: [],
        failures: [`${aggregator.source}: ${errorMessage(error)}`],
      }));
    } else {
      aggregatorPromise = Promise.resolve({ quotes: [], failures: [] });
    }

    const priceResult = await pricePromise;
    const aggregatorResult = await aggregatorPromise;
    const book = priceResult.book;
    // Taken after the fetches: a price stamped during them is fresh, not
    // future-dated, and the answer's timestamp is the moment it was assembled.
    const now = this.now();
    const expiresAt = now + this.rules.maxAgeMs;
    const bridge = book ? usdBridge(book, this.rules, now) : null;

    if (priceResult.error) {
      this.metrics?.record("price_failure");
      reasons.push(`prices: ${priceResult.error}`);
    }
    if (aggregatorResult.failures.length > 0) {
      this.metrics?.record("aggregator_failure");
      for (const failure of aggregatorResult.failures) {
        reasons.push(`aggregator: ${failure}`);
      }
    }
    // A success still has to disclose what failed: an aggregator outage or a
    // dead price feed changes how much of the answer could be checked.
    const warnings = [...priceResult.warnings];
    if (book) {
      for (const code of new Set([fromCode, toCode])) {
        const outliers = outlierWarnings(book, code, this.rules, now);
        if (outliers.length > 0) this.metrics?.record("fiat_outlier", outliers.length);
        warnings.push(...outliers);
      }
    }
    if (priceResult.error) warnings.push(`prices: ${priceResult.error}`);
    for (const failure of aggregatorResult.failures) {
      warnings.push(`aggregator: ${failure}`);
    }
    if (wantsAggregator && !request.fromAddress) {
      warnings.push("fromAddress is required for an aggregator quote");
    }

    for (const quote of aggregatorResult.quotes) {
      const problems = routeMismatch(request, quote, this.chainKeys);
      if (problems.length > 0) {
        throw new ChainError(`request does not match the route: ${problems.join("; ")}`, "bad_request");
      }

      const net = applySpreadUnits(quote.toAmount, this.rules.spreadBps);
      const netMinRaw = applySpreadUnits(quote.toAmountMin, this.rules.spreadBps);
      const netMin = netMinRaw < net ? netMinRaw : net;
      const amountInHuman = fromSmallestUnits(quote.fromAmount, quote.fromToken.decimals);
      const amountOutHuman = fromSmallestUnits(net, quote.toToken.decimals);

      if (net <= 0n) {
        reasons.push(
          `${quote.source}: ${quote.toToken.symbol} output is zero after the ${this.rules.spreadBps} bps spread`,
        );
      } else {
        const noValue: Valuation = { value: null, basis: null };
        const inputValue = book
          ? valued(
              book,
              request.from.symbol,
              quote.fromAmount,
              quote.fromToken.decimals,
              quote.fromToken.priceUSD,
              "bid",
              this.rules,
              now,
            )
          : noValue;
        const outputValue = book
          ? valued(
              book,
              request.to.symbol,
              net,
              quote.toToken.decimals,
              quote.toToken.priceUSD,
              "last",
              this.rules,
              now,
            )
          : noValue;

        const usedBridge =
          inputValue.basis === "lifi-usd" || outputValue.basis === "lifi-usd";
        const feeIncluded =
          serviceFee !== null &&
          quote.serviceFee !== undefined &&
          quote.serviceFee.amount === BigInt(serviceFee.amount) &&
          quote.serviceFee.asset.toLowerCase() === serviceFee.asset.toLowerCase() &&
          quote.serviceFee.wallet.toLowerCase() === serviceFee.wallet.toLowerCase() &&
          quote.serviceFee.bps === serviceFee.bps;
        const executable =
          isSendableTransaction(quote.transactionRequest) &&
          (serviceFee === null || feeIncluded);
        const note = serviceFee !== null && !feeIncluded
          ? `the route did not include the configured ${serviceFee.asset.toUpperCase()} service fee atomically; this quote cannot be executed without it.`
          : !isSendableTransaction(quote.transactionRequest)
            ? `${quote.tool} returned no usable transaction to send; this quote cannot be executed as-is.`
            : undefined;
        quotes.push({
          source: quote.source,
          venue: quote.tool,
          executable,
          amountIn: quote.fromAmount.toString(),
          amountOut: net.toString(),
          amountOutMin: netMin.toString(),
          amountInHuman,
          amountOutHuman,
          valueInAud: inputValue.value,
          valueOutAud: outputValue.value,
          valueInBasis: inputValue.basis,
          valueOutBasis: outputValue.basis,
          ...(usedBridge && bridge ? { fxBridge: bridge.code } : {}),
          expiresAt,
          rate: amountInHuman > 0 ? amountOutHuman / amountInHuman : null,
          feeUsd: quote.feeUsd,
          feesIncluded: true,
          durationSec: quote.durationSec,
          asOf: now,
          transactionRequest: isSendableTransaction(quote.transactionRequest)
            ? quote.transactionRequest
            : null,
          fromTokenAddress: quote.fromToken.address,
          fromTokenSymbol: quote.fromToken.symbol,
          fromChainId: quote.fromChainId,
          toTokenAddress: quote.toToken.address,
          toTokenSymbol: quote.toToken.symbol,
          toChainId: quote.toChainId,
          toAddress: quote.toAddress,
          approvalAddress: quote.approvalAddress,
          ...(serviceFee && feeIncluded ? { serviceFee } : {}),
          ...(note ? { note } : {}),
        });
      }
    }

    if (book) {
      const priced = (code: string): boolean => code === AUD || book.has(code);

      if (fromCode === toCode) {
        // Same ticker on two chains: the fiat book cannot express the chain
        // difference, so only the aggregator can answer this one.
        reasons.push(
          "same ticker on two chains cannot be priced by the fiat book; an aggregator route is required",
        );
      } else if (priced(fromCode) && priced(toCode)) {
        const fromDecimals =
          request.from.decimals ?? aggregatorResult.quotes[0]?.fromToken.decimals;
        const toDecimals =
          request.to.decimals ?? aggregatorResult.quotes[0]?.toToken.decimals;
        if (fromDecimals === undefined || toDecimals === undefined) {
          reasons.push(
            "fromDecimals and toDecimals are required to price the fiat reference; an aggregator route is required",
          );
        } else {
          const inHuman = fromSmallestUnits(request.amount, fromDecimals);
          const fiat = quoteFiatSwap({
            from: request.from.symbol,
            to: request.to.symbol,
            amount: inHuman,
            book,
            rules: this.rules,
            now,
          });

          if (fiat) {
            const outUnits = toSmallestUnits(fiat.amountOut, toDecimals);
            if (outUnits > 0n) {
              // The fiat rule floors the output in the destination's smallest
              // unit. Report that same amount everywhere, so a display field or
              // rate never claims a fraction the quote cannot pay.
              const amountOutHuman = fromSmallestUnits(outUnits, toDecimals);
              const inputAud = fromCode === AUD
                ? null
                : audValue(book, fromCode, request.amount, fromDecimals, "bid", this.rules, now);
              const outputAud = toCode === AUD
                ? null
                : audValue(book, toCode, outUnits, toDecimals, "last", this.rules, now);
              const fiatInput: Valuation = fromCode === AUD
                ? { value: inHuman, basis: "aud" }
                : {
                    value: inputAud?.value ?? null,
                    basis: inputAud?.source ?? null,
                  };
              const fiatOutput: Valuation = toCode === AUD
                ? { value: amountOutHuman, basis: "aud" }
                : {
                    value: outputAud?.value ?? null,
                    basis: outputAud?.source ?? null,
                  };
              const venues = [
                ...new Set([fiat.from.source, fiat.to.source].filter((source) => source !== AUD)),
              ].sort();
              const oldestSourceAsOf = Math.min(fiat.from.asOf, fiat.to.asOf);
              const quoteExpiresAt = Number.isFinite(oldestSourceAsOf)
                ? oldestSourceAsOf + this.rules.maxAgeMs
                : expiresAt;

              quotes.push({
                source: "fiat",
                venue: venues.join("+") || "fiat",
                venues,
                executable: false,
                amountIn: request.amount.toString(),
                amountOut: outUnits.toString(),
                amountOutMin: outUnits.toString(),
                amountInHuman: inHuman,
                amountOutHuman,
                valueInAud: fiatInput.value,
                valueOutAud: fiatOutput.value,
                valueInBasis: fiatInput.basis,
                valueOutBasis: fiatOutput.basis,
                expiresAt: quoteExpiresAt,
                rate: inHuman > 0 ? amountOutHuman / inHuman : null,
                feeUsd: 0,
                feesIncluded: false,
                durationSec: 0,
                asOf: now,
                transactionRequest: null,
                note: `Indicative AUD reference using ${venues.join(" and ") || "the fiat book"}; an account on each venue may be required and the output is gross of trading fees. Not an on-chain route.`,
              });
            } else {
              reasons.push("fiat quote rounds to zero in the destination unit");
            }
          } else {
            reasons.push(
              `no fiat venue has a fresh two-sided price for ${request.from.symbol}/${request.to.symbol}`,
            );
          }
        }
      } else if (fromCode === AUD || toCode === AUD) {
        reasons.push(`no fiat venue lists ${(fromCode === AUD ? toCode : fromCode).toUpperCase()}`);
      } else {
        reasons.push(
          `no fiat venue prices ${fromCode.toUpperCase()} or ${toCode.toUpperCase()}`,
        );
      }
    }

    if (quotes.length === 0) {
      this.metrics?.record("quote_failure");
      return {
        ok: false,
        error: "no reliable quote is available",
        reasons,
        warnings,
        rules: this.rules,
        asOf: now,
      };
    }

    for (const quote of quotes) {
      const cents = quote.valueInAud === null ? NaN : Math.floor(quote.valueInAud * 100);
      quote.audTradeFee = Number.isSafeInteger(cents) && cents >= 0
        ? assessAudTradeFee(request.from.symbol, BigInt(cents))
        : null;
    }
    const { ranked, best, bestExecutable } = rankQuotes(quotes);
    const priceSources = quotePriceSources({
      book,
      rules: this.rules,
      now,
      fromCode,
      toCode,
      quotes,
    });
    this.metrics?.record("quote_success");

    return {
      ok: true,
      best,
      bestExecutable,
      quotes: ranked,
      priceSources,
      warnings,
      rules: this.rules,
      asOf: now,
      expiresAt: ranked[0]?.expiresAt ?? expiresAt,
    };
  }
}

function defaultAggregator(
  fiat: FiatConfig,
  options: CreateQuoteServiceOptions,
): Aggregator {
  const apiKey = options.apiKey ?? process.env.LIFI_API_KEY ?? null;
  const integrator = options.lifiIntegrator ?? process.env.LIFI_INTEGRATOR ?? null;
  const lifi = (baseUrl: string): LifiClient =>
    new LifiClient({
      baseUrl,
      fetchImpl: options.fetchImpl,
      apiKey,
      integrator,
      log: options.log,
      metrics: options.metrics,
    });
  const quickSwapRpcUrls = fiat.quickSwapRpcUrls ?? {};
  const providers: Aggregator[] = [
    lifi(fiat.aggregatorUrl),
    ...(fiat.aggregatorUrls ?? []).map(lifi),
    ...(fiat.veloraUrl
      ? [
          new VeloraClient({
            baseUrl: fiat.veloraUrl,
            partner: fiat.veloraPartner,
            fetchImpl: options.fetchImpl,
            log: options.log,
            metrics: options.metrics,
          }),
        ]
      : []),
    ...(Object.keys(quickSwapRpcUrls).length > 0
      ? [
          new QuickSwapClient({
            rpcUrls: quickSwapRpcUrls,
            tokens: fiat.quickSwapTokens,
            fetchImpl: options.fetchImpl,
            log: options.log,
            metrics: options.metrics,
            now: options.now,
          }),
        ]
      : []),
  ];
  return providers.length === 1 ? providers[0]! : new FanoutAggregator(providers);
}

/**
 * Fees and fiat quotes can both be on with no LI.FI integrator id. Then every
 * fee-bearing LI.FI quote fails closed with `lifi_integrator_missing`. Report
 * that misconfiguration once when the desk is created, so an operator sees it
 * in the log and at /api/fiat/metrics before the first quote fails.
 */
function warnLifiIntegratorMissing(
  fiat: FiatConfig,
  options: CreateQuoteServiceOptions,
): void {
  if (!fiat.enabled || !options.fees?.enabled) return;
  const integrator = options.lifiIntegrator ?? process.env.LIFI_INTEGRATOR ?? null;
  if (integrator?.trim()) return;
  options.metrics?.record("lifi_integrator_missing");
  options.log?.warn(
    "fees and fiat quotes are on but LIFI_INTEGRATOR is unset; fee-bearing LI.FI quotes will fail with lifi_integrator_missing",
    { fiat: true, fees: true, lifiIntegrator: null },
  );
}

export function createQuoteService(
  fiat: FiatConfig,
  options: CreateQuoteServiceOptions = {},
): QuoteService {
  let aggregator: Aggregator | null;
  if (options.aggregator !== undefined) {
    aggregator = options.aggregator;
  } else if (options.aggregators && options.aggregators.length > 0) {
    aggregator = new FanoutAggregator(options.aggregators);
  } else {
    aggregator = defaultAggregator(fiat, options);
    warnLifiIntegratorMissing(fiat, options);
  }

  return new QuoteService({
    aggregator,
    prices: options.prices ?? fiatPriceSource(fiat, options.fetchImpl, options.now, options.log, options.metrics),
    rules: {
      base: fiat.base,
      spreadBps: fiat.spreadBps,
      maxAgeMs: fiat.maxAgeMs,
      maxSourceDeviationBps: fiat.maxSourceDeviationBps,
    },
    assetDecimals: fiat.assetDecimals,
    chainKeys: options.chainKeys ?? fiat.chainKeys,
    metrics: options.metrics,
    now: options.now,
    fees: options.fees,
  });
}
