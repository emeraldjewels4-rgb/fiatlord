/**
 * Process-lifetime counters for the quote desk.
 *
 * Deliberately low-cardinality: event names describe the path (cache, feed,
 * aggregator, outcome), never request IDs, symbols or URLs. The quote server
 * exposes snapshot() at GET /metrics, so operators do not need debug logging
 * enabled to see whether a cache, feed or aggregator is failing.
 */
export interface QuoteMetricsSnapshot {
  counts: Record<string, number>;
  timings: Record<string, {
    count: number;
    totalMs: number;
    averageMs: number;
    maxMs: number;
  }>;
}

export class QuoteMetrics {
  private readonly counts = new Map<string, number>();
  private readonly timings = new Map<string, { count: number; totalMs: number; maxMs: number }>();

  record(event: string, amount = 1): void {
    if (!Number.isSafeInteger(amount) || amount <= 0) return;
    this.counts.set(event, (this.counts.get(event) ?? 0) + amount);
  }

  observe(event: string, durationMs: number): void {
    if (!Number.isFinite(durationMs) || durationMs < 0) return;
    const current = this.timings.get(event);
    if (current) {
      current.count += 1;
      current.totalMs += durationMs;
      if (durationMs > current.maxMs) current.maxMs = durationMs;
    } else {
      this.timings.set(event, { count: 1, totalMs: durationMs, maxMs: durationMs });
    }
  }

  snapshot(): QuoteMetricsSnapshot {
    const counts: Record<string, number> = {};
    for (const [event, count] of [...this.counts].sort(([a], [b]) => a.localeCompare(b))) {
      counts[event] = count;
    }
    const timings: QuoteMetricsSnapshot["timings"] = {};
    for (const [event, timing] of [...this.timings].sort(([a], [b]) => a.localeCompare(b))) {
      timings[event] = {
        count: timing.count,
        totalMs: timing.totalMs,
        averageMs: timing.totalMs / timing.count,
        maxMs: timing.maxMs,
      };
    }
    return { counts, timings };
  }
}
