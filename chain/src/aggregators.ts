/**
 * Aggregator fan-out.
 *
 * LI.FI is the only bundled route provider, but the desk can hold more than one
 * aggregator. The fallback tries them in order and returns the first quote; it
 * reports every failed provider only when none can answer, so a caller can tell
 * a total outage from a single venue's refusal.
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
      }
    }
    if (indicative) return indicative;
    throw new ChainError(
      `no aggregator returned a route (${failures.join("; ")})`,
      "aggregators_unavailable",
    );
  }
}
