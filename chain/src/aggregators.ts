/**
 * Aggregator fan-out.
 *
 * Every configured swap provider is asked for the same request in parallel and
 * every route that comes back is kept for ranking. A provider that fails is
 * reported, not allowed to hide the other providers' answers. LI.FI and its
 * configured mirrors are queried alongside Velora; LI.FI remains the only
 * cross-chain provider, and Velora refuses a cross-chain request itself.
 */

import { ChainError, errorMessage } from "./errors.ts";
import { isSendableTransaction } from "./lifi.ts";
import type { Aggregator, AggregatorFanout, AggregatorQuote, AggregatorRequest } from "./lifi.ts";

export class FanoutAggregator implements Aggregator {
  readonly source = "aggregators";
  private readonly aggregators: readonly Aggregator[];

  constructor(aggregators: readonly Aggregator[]) {
    if (aggregators.length === 0) {
      throw new ChainError("at least one aggregator is required", "config_invalid");
    }
    this.aggregators = aggregators;
  }

  async quoteAll(
    request: AggregatorRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<AggregatorFanout> {
    const results = await Promise.all(
      this.aggregators.map(async (aggregator) => {
        try {
          return { quote: await aggregator.quote(request, options), failure: null as string | null };
        } catch (error) {
          // A provider may be able to price the swap but not settle the
          // source-asset fee. Ask it again without the fee for an indicative
          // reference, and strip the transaction so it can never execute
          // without the configured fee. A fee-compliant provider still wins
          // because this reference is not treated as executable.
          if (
            request.fee !== undefined &&
            error instanceof ChainError &&
            error.code === "fee_unsupported"
          ) {
            try {
              const reference = await aggregator.quote({ ...request, fee: undefined }, options);
              return { quote: { ...reference, transactionRequest: null }, failure: null };
            } catch (retryError) {
              return {
                quote: null,
                failure: `${aggregator.source}: ${errorMessage(retryError)}`,
              };
            }
          }
          return { quote: null, failure: `${aggregator.source}: ${errorMessage(error)}` };
        }
      }),
    );
    return {
      quotes: results.flatMap((result) => (result.quote ? [result.quote] : [])),
      failures: results.flatMap((result) => (result.failure ? [result.failure] : [])),
    };
  }

  /**
   * Single-quote compatibility for callers that use the Aggregator interface.
   * The full fan-out is in quoteAll; this returns an executable route if any
   * provider returned one, otherwise the first indicative quote.
   */
  async quote(
    request: AggregatorRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<AggregatorQuote> {
    const { quotes, failures } = await this.quoteAll(request, options);
    const executable = quotes.find((quote) => isSendableTransaction(quote.transactionRequest));
    if (executable) return executable;
    if (quotes.length > 0) return quotes[0]!;
    throw new ChainError(
      `no aggregator returned a route (${failures.join("; ")})`,
      "aggregators_unavailable",
    );
  }
}

/** @deprecated Use FanoutAggregator; kept for imports that used the old name. */
export { FanoutAggregator as FallbackAggregator };
