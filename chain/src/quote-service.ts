/**
 * The quote desk: one request, every venue that can answer, the best output.
 *
 * The on-chain venue is the LI.FI aggregator; the fiat venue is the merged
 * configured AUD book. Both are priced through the same rules (sell
 * at the bid, buy at the ask, a 0.5% desk spread, fresh two-sided prices only),
 * so their outputs are directly comparable. The best quote wins by output amount, not by arrival
 * order, and every other answer is returned alongside it so the caller can see
 * what was compared. If nothing can quote, the desk says so and why; it never
 * makes up a price to keep the promise of an answer.
 */

import type { FiatConfig } from "./config.ts";
import { ChainError, errorMessage } from "./errors.ts";
import {
  AUD,
  FIAT_CHAIN,
  applySpreadUnits,
  fromSmallestUnits,
  quoteFiatSwap,
  toSmallestUnits,
} from "./fiat.ts";
import type { FiatRules } from "./fiat.ts";
import type { FetchLike } from "./fetch.ts";
import { LifiClient } from "./lifi.ts";
import type { Aggregator, AggregatorQuote } from "./lifi.ts";
import { fiatPriceSource } from "./prices.ts";
import type { PriceSource } from "./prices.ts";
import { quotePriceSources } from "./quote-provenance.ts";
import { rankQuotes } from "./quote-ranking.ts";
import { validateQuoteRequest } from "./quote-request.ts";
import type { QuoteRequest } from "./quote-request.ts";
import { audValue, valued } from "./quote-valuation.ts";
import type { Valuation, ValueBasis } from "./quote-valuation.ts";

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
  valueOutAud: number | null;
  valueInBasis: ValueBasis | null;
  valueOutBasis: ValueBasis | null;
  rate: number | null;
  feeUsd: number;
  /** true when the venue's output already has its fees deducted */
  feesIncluded: boolean;
  durationSec: number;
  asOf: number;
  /** ready-to-sign transaction for an on-chain route; null for a reference */
  transactionRequest: Record<string, unknown> | null;
  /** The source token LI.FI routed (zero address for a native coin) */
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
  note?: string;
}

export interface QuoteSuccess {
  ok: true;
  best: SourceQuote;
  bestExecutable: SourceQuote | null;
  quotes: SourceQuote[];
  /** Venues with a fresh two-sided price for the requested pair (and FX bridge) */
  priceSources: string[];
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
  now?: () => number;
}

export interface CreateQuoteServiceOptions {
  aggregator?: Aggregator | null;
  prices?: PriceSource;
  fetchImpl?: FetchLike;
  now?: () => number;
  apiKey?: string | null;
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
function routeMismatch(request: QuoteRequest, quote: AggregatorQuote): string[] {
  const problems: string[] = [];
  if (typeof request.from.chain === "number" && request.from.chain !== quote.fromChainId) {
    problems.push(`fromChain is ${request.from.chain} but the route starts on ${quote.fromChainId}`);
  }
  if (typeof request.to.chain === "number" && request.to.chain !== quote.toChainId) {
    problems.push(`toChain is ${request.to.chain} but the route ends on ${quote.toChainId}`);
  }
  if (request.from.decimals !== quote.fromToken.decimals) {
    problems.push(`fromDecimals is ${request.from.decimals} but ${quote.fromToken.symbol} has ${quote.fromToken.decimals}`);
  }
  if (request.to.decimals !== quote.toToken.decimals) {
    problems.push(`toDecimals is ${request.to.decimals} but ${quote.toToken.symbol} has ${quote.toToken.decimals}`);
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
  return problems;
}

export class QuoteService {
  private readonly aggregator: Aggregator | null;
  private readonly prices: PriceSource;
  private readonly rules: FiatRules;
  private readonly now: () => number;

  constructor(options: QuoteServiceOptions) {
    this.aggregator = options.aggregator ?? null;
    this.prices = options.prices;
    this.rules = options.rules;
    this.now = options.now ?? Date.now;
  }

  async quote(request: QuoteRequest): Promise<QuoteOutcome> {
    validateQuoteRequest(request);

    const reasons: string[] = [];
    const quotes: SourceQuote[] = [];

    const fromFiat = isFiatChain(request.from.chain);
    const toFiat = isFiatChain(request.to.chain);
    const wantsAggregator = this.aggregator !== null && !fromFiat && !toFiat;
    const fromCode = request.from.symbol.toLowerCase();
    const toCode = request.to.symbol.toLowerCase();

    if (wantsAggregator && !request.fromAddress) {
      reasons.push("fromAddress is required for an aggregator quote");
    }

    const pricePromise = this.prices()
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

    const aggregatorPromise =
      wantsAggregator && request.fromAddress && this.aggregator
        ? this.aggregator
            .quote({
              fromChain: request.from.chain,
              toChain: request.to.chain,
              fromToken: request.from.token,
              toToken: request.to.token,
              fromAmount: request.amount,
              fromAddress: request.fromAddress,
              toAddress: request.toAddress,
              slippage: request.slippage,
            })
            .then((quote) => ({ quote, error: null as string | null }))
            .catch((error: unknown) => ({ quote: null, error: errorMessage(error) }))
        : Promise.resolve({ quote: null, error: null as string | null });

    const priceResult = await pricePromise;
    const aggregatorResult = await aggregatorPromise;
    const book = priceResult.book;
    // Taken after the fetches: a price stamped during them is fresh, not
    // future-dated, and the answer's timestamp is the moment it was assembled.
    const now = this.now();

    if (priceResult.error) reasons.push(`prices: ${priceResult.error}`);
    if (aggregatorResult.error) reasons.push(`lifi: ${aggregatorResult.error}`);
    // A success still has to disclose what failed: a LiFi outage or a dead
    // price feed changes how much of the answer could be checked.
    const warnings = [...priceResult.warnings];
    if (priceResult.error) warnings.push(`prices: ${priceResult.error}`);
    if (aggregatorResult.error) warnings.push(`lifi: ${aggregatorResult.error}`);
    if (wantsAggregator && !request.fromAddress) {
      warnings.push("fromAddress is required for an aggregator quote");
    }

    if (aggregatorResult.quote) {
      const quote = aggregatorResult.quote;
      const problems = routeMismatch(request, quote);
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
          `lifi: ${quote.toToken.symbol} output is zero after the ${this.rules.spreadBps} bps spread`,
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

        quotes.push({
          source: quote.source,
          venue: quote.tool,
          executable: quote.transactionRequest !== null,
          amountIn: quote.fromAmount.toString(),
          amountOut: net.toString(),
          amountOutMin: netMin.toString(),
          amountInHuman,
          amountOutHuman,
          valueInAud: inputValue.value,
          valueOutAud: outputValue.value,
          valueInBasis: inputValue.basis,
          valueOutBasis: outputValue.basis,
          rate: amountInHuman > 0 ? amountOutHuman / amountInHuman : null,
          feeUsd: quote.feeUsd,
          feesIncluded: true,
          durationSec: quote.durationSec,
          asOf: now,
          transactionRequest: quote.transactionRequest,
          fromTokenAddress: quote.fromToken.address,
          fromTokenSymbol: quote.fromToken.symbol,
          fromChainId: quote.fromChainId,
          toTokenAddress: quote.toToken.address,
          toTokenSymbol: quote.toToken.symbol,
          toChainId: quote.toChainId,
          toAddress: quote.toAddress,
          approvalAddress: quote.approvalAddress,
          ...(quote.transactionRequest === null
            ? { note: "LI.FI returned no usable transaction to send; this quote cannot be executed as-is." }
            : {}),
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
        const inHuman = fromSmallestUnits(request.amount, request.from.decimals);
        const fiat = quoteFiatSwap({
          from: request.from.symbol,
          to: request.to.symbol,
          amount: inHuman,
          book,
          rules: this.rules,
          now,
        });

        if (fiat) {
          const outUnits = toSmallestUnits(fiat.amountOut, request.to.decimals);
          if (outUnits > 0n) {
            const inputAud = fromCode === AUD
              ? null
              : audValue(book, fromCode, request.amount, request.from.decimals, "bid", this.rules, now);
            const outputAud = toCode === AUD
              ? null
              : audValue(book, toCode, outUnits, request.to.decimals, "last", this.rules, now);
            const fiatInput: Valuation = fromCode === AUD
              ? { value: inHuman, basis: "aud" }
              : {
                  value: inputAud?.value ?? null,
                  basis: inputAud?.source ?? null,
                };
            const fiatOutput: Valuation = toCode === AUD
              ? { value: fiat.amountOut, basis: "aud" }
              : {
                  value: outputAud?.value ?? null,
                  basis: outputAud?.source ?? null,
                };
            const venues = [
              ...new Set([fiat.from.source, fiat.to.source].filter((source) => source !== AUD)),
            ].sort();

            quotes.push({
              source: "fiat",
              venue: venues.join("+") || "fiat",
              venues,
              executable: false,
              amountIn: request.amount.toString(),
              amountOut: outUnits.toString(),
              amountOutMin: outUnits.toString(),
              amountInHuman: inHuman,
              amountOutHuman: fiat.amountOut,
              valueInAud: fiatInput.value,
              valueOutAud: fiatOutput.value,
              valueInBasis: fiatInput.basis,
              valueOutBasis: fiatOutput.basis,
              rate: inHuman > 0 ? fiat.amountOut / inHuman : null,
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
      } else if (fromCode === AUD || toCode === AUD) {
        reasons.push(`no fiat venue lists ${(fromCode === AUD ? toCode : fromCode).toUpperCase()}`);
      } else {
        reasons.push(
          `no fiat venue prices ${fromCode.toUpperCase()} or ${toCode.toUpperCase()}`,
        );
      }
    }

    if (quotes.length === 0) {
      return {
        ok: false,
        error: "no reliable quote is available",
        reasons,
        warnings,
        rules: this.rules,
        asOf: now,
      };
    }

    const { ranked, best, bestExecutable } = rankQuotes(quotes);
    const priceSources = quotePriceSources({
      book,
      rules: this.rules,
      now,
      fromCode,
      toCode,
      quotes,
      aggregatorQuote: aggregatorResult.quote,
    });

    return {
      ok: true,
      best,
      bestExecutable,
      quotes: ranked,
      priceSources,
      warnings,
      rules: this.rules,
      asOf: now,
    };
  }
}

export function createQuoteService(
  fiat: FiatConfig,
  options: CreateQuoteServiceOptions = {},
): QuoteService {
  const aggregator =
    options.aggregator === undefined
      ? new LifiClient({
          baseUrl: fiat.aggregatorUrl,
          fetchImpl: options.fetchImpl,
          apiKey: options.apiKey ?? process.env.LIFI_API_KEY ?? null,
        })
      : options.aggregator;

  return new QuoteService({
    aggregator,
    prices: options.prices ?? fiatPriceSource(fiat, options.fetchImpl, options.now),
    rules: { base: fiat.base, spreadBps: fiat.spreadBps, maxAgeMs: fiat.maxAgeMs },
    now: options.now,
  });
}
