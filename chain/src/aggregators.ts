/**
 * Aggregator fan-out.
 *
 * The desk holds an ordered route-provider list: LI.FI (and its mirrors) by
 * default, then the independent same-chain Velora adapter. The fallback tries
 * them in order and returns the first sendable quote; it reports every failed
 * provider only when none can answer, so a caller can tell a total outage from
 * one venue's refusal. Velora cannot bridge, so a cross-chain request has no
 * executable fallback when LI.FI fails.
 */

import { ChainError, errorMessage } from "./errors.ts";
import { isSendableTransaction } from "./lifi.ts";
import type { Aggregator, AggregatorQuote, AggregatorRequest } from "./lifi.ts";

export class FallbackAggregator implements Aggregator {
  readonly source = "aggregators";
  private readonly aggregators: readonly Aggregator[];

  constructor(aggregators: readonly Aggregator[]) {
    if (aggregators.length === 0) {
      throw new ChainError("at least one aggregator is required", "config_invalid");
    }
    this.aggregators = aggregators;
  }

  async quote(
    request: AggregatorRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<AggregatorQuote> {
    const failures: string[] = [];
    let indicative: AggregatorQuote | null = null;
    for (const aggregator of this.aggregators) {
      try {
        const quote = await aggregator.quote(request, options);
        // A provider can return a price without a sendable transaction. Keep
        // it as a reference, but prefer a later provider that can execute.
        if (isSendableTransaction(quote.transactionRequest)) return quote;
        indicative ??= quote;
      } catch (error) {
        failures.push(`${aggregator.source}: ${errorMessage(error)}`);
        // A provider may be able to price the swap but not settle the
        // source-asset fee. Ask it again without the fee for an indicative
        // reference, and strip the transaction so it can never execute
        // without the configured fee. A later fee-compliant provider still
        // wins because this reference is not treated as executable.
        if (
          request.fee !== undefined &&
          error instanceof ChainError &&
          error.code === "fee_unsupported"
        ) {
          try {
            const reference = await aggregator.quote({ ...request, fee: undefined }, options);
            indicative ??= { ...reference, transactionRequest: null };
          } catch (retryError) {
            failures.push(`${aggregator.source}: ${errorMessage(retryError)}`);
          }
        }
      }
    }
    if (indicative) return indicative;
    throw new ChainError(
      `no aggregator returned a route (${failures.join("; ")})`,
      "aggregators_unavailable",
    );
  }
}
