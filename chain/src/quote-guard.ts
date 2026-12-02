/**
 * Admission control for the public quote endpoints.
 *
 * Quote requests spend shared outbound budget and can fan out to several price
 * venues. The guard caps the request rate per client, the number of quotes in
 * flight, the total time a caller waits, and the URL size accepted before any
 * parsing. It is deliberately policy-only: the service still owns pricing.
 */

import { ChainError } from "./errors.ts";

export interface QuoteGuardOptions {
  /** Requests allowed per client in one fixed window. */
  maxRequestsPerWindow?: number;
  windowMs?: number;
  maxConcurrent?: number;
  requestTimeoutMs?: number;
  maxUrlLength?: number;
  now?: () => number;
}

const DEFAULT_MAX_REQUESTS = 60;
const DEFAULT_WINDOW_MS = 60_000;
const DEFAULT_MAX_CONCURRENT = 8;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_URL_LENGTH = 8_192;

function timeout<T>(
  promise: Promise<T>,
  ms: number,
  signal?: AbortSignal,
  onTimeout?: () => void,
): Promise<T> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error("aborted"));
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (run: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      run();
    };
    const onAbort = (): void => finish(() => reject(signal?.reason ?? new Error("aborted")));
    const timer = setTimeout(() => {
      onTimeout?.();
      finish(() => reject(new ChainError(`quote request timed out after ${ms} ms`, "timeout")));
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => finish(() => resolve(value)),
      (error: unknown) => finish(() => reject(error)),
    );
  });
}

export class QuoteGuard {
  private readonly maxRequests: number;
  private readonly windowMs: number;
  private readonly maxConcurrent: number;
  private readonly requestTimeoutMs: number;
  private readonly maxUrlLength: number;
  private readonly now: () => number;
  private readonly buckets = new Map<string, { start: number; count: number }>();
  private active = 0;

  constructor(options: QuoteGuardOptions = {}) {
    this.maxRequests = options.maxRequestsPerWindow ?? DEFAULT_MAX_REQUESTS;
    this.windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
    this.maxConcurrent = options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.maxUrlLength = options.maxUrlLength ?? DEFAULT_MAX_URL_LENGTH;
    this.now = options.now ?? Date.now;
  }

  /** Reject an oversized URL before URLSearchParams or the service sees it. */
  checkUrlLength(url: string | undefined): void {
    if (url !== undefined && url.length > this.maxUrlLength) {
      throw new ChainError("request URL is too long", "bad_request");
    }
  }

  /** Count one request for `client`; throws when the fixed window is full. */
  checkRate(client: string): void {
    const at = this.now();
    const bucket = this.buckets.get(client);
    if (!bucket || at - bucket.start >= this.windowMs) {
      this.buckets.set(client, { start: at, count: 1 });
      this.prune(at);
      return;
    }
    if (bucket.count >= this.maxRequests) {
      throw new ChainError("too many quote requests", "rate_limited");
    }
    bucket.count += 1;
  }

  /**
   * Run one quote under the concurrency cap and total deadline. The deadline
   * bounds how long the caller waits; the service's own upstream fetches have
   * their own timeouts, so a timed-out request cannot pin a slot forever.
   */
  async run<T>(
    client: string,
    task: (signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    signal?.throwIfAborted();
    this.checkRate(client);
    if (this.active >= this.maxConcurrent) {
      throw new ChainError("quote service is busy", "rate_limited");
    }
    this.active += 1;
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      this.active -= 1;
    };
    const controller = new AbortController();
    const onCallerAbort = (): void => controller.abort(signal?.reason);
    signal?.addEventListener("abort", onCallerAbort, { once: true });
    let timedOut = false;
    const work = Promise.resolve().then(() => task(controller.signal));
    try {
      return await timeout(
        work,
        this.requestTimeoutMs,
        signal,
        () => {
          timedOut = true;
          controller.abort(new Error("quote deadline exceeded"));
        },
      );
    } finally {
      signal?.removeEventListener("abort", onCallerAbort);
      if (timedOut) {
        // The task was told to stop at the deadline; release the slot even if
        // a foreign implementation ignores its signal, so a wedged task cannot
        // permanently exhaust the public capacity.
        release();
      } else {
        void work.then(release, release);
      }
    }
  }

  private prune(at: number): void {
    if (this.buckets.size < 1_000) return;
    for (const [client, bucket] of this.buckets) {
      if (at - bucket.start >= this.windowMs) this.buckets.delete(client);
    }
  }
}
