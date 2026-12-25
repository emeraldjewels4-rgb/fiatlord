/**
 * Admission control for the public quote endpoints.
 *
 * Quote requests spend shared outbound budget and can fan out to several price
 * venues. The guard caps the request rate per client, the number of quotes in
 * flight, the total time a caller waits, and the URL size accepted before any
 * parsing. It is deliberately policy-only: the service still owns pricing.
 */

import { ChainError, errorMessage } from "./errors.ts";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { loggerFor } from "./log.ts";
import type { Logger } from "./log.ts";
import type { RateLimitBackend, RateLimitStatus } from "./rate-limit-store.ts";

export interface QuoteGuardOptions {
  /** Requests allowed per client in one fixed window. */
  maxRequestsPerWindow?: number;
  windowMs?: number;
  maxConcurrent?: number;
  requestTimeoutMs?: number;
  maxUrlLength?: number;
  now?: () => number;
  /** Optional JSON file used to persist buckets across restarts. */
  statePath?: string;
  /** Optional shared store; local buckets are used when it fails. */
  shared?: RateLimitBackend;
  log?: Logger;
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
  private readonly statePath?: string;
  private readonly shared?: RateLimitBackend;
  private readonly log: Logger;
  private sharedWarned = false;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly buckets = new Map<string, { start: number; count: number }>();
  private active = 0;

  constructor(options: QuoteGuardOptions = {}) {
    this.maxRequests = options.maxRequestsPerWindow ?? DEFAULT_MAX_REQUESTS;
    this.windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
    this.maxConcurrent = options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.maxUrlLength = options.maxUrlLength ?? DEFAULT_MAX_URL_LENGTH;
    this.now = options.now ?? Date.now;
    this.statePath = options.statePath;
    this.shared = options.shared;
    this.log = options.log ?? loggerFor("quote-guard");
    this.loadState();
  }

  /** Reject an oversized URL before URLSearchParams or the service sees it. */
  checkUrlLength(url: string | undefined): void {
    if (url !== undefined && url.length > this.maxUrlLength) {
      throw new ChainError("request URL is too long", "bad_request");
    }
  }

  /** Count one request for `client`; throws when the fixed window is full. */
  async checkRate(client: string): Promise<void> {
    if (this.shared) {
      try {
        const decision = await this.shared.hit(client, this.maxRequests, this.windowMs);
        this.sharedWarned = false;
        if (!decision.allowed) {
          throw new ChainError("too many quote requests", "rate_limited");
        }
        return;
      } catch (error) {
        if (error instanceof ChainError) throw error;
        this.warnShared(error);
      }
    }
    this.checkLocalRate(client);
  }

  private checkLocalRate(client: string): void {
    const at = this.now();
    const bucket = this.buckets.get(client);
    if (!bucket || at - bucket.start >= this.windowMs) {
      this.buckets.set(client, { start: at, count: 1 });
      this.prune(at);
      this.scheduleSave();
      return;
    }
    if (bucket.count >= this.maxRequests) {
      throw new ChainError("too many quote requests", "rate_limited");
    }
    bucket.count += 1;
    this.scheduleSave();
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
    await this.checkRate(client);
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

  /** Read-only snapshot of the current fixed window for `client`. */
  async rateLimitStatus(client: string): Promise<RateLimitStatus> {
    if (this.shared) {
      try {
        const status = await this.shared.peek(client, this.maxRequests, this.windowMs);
        this.sharedWarned = false;
        return status;
      } catch (error) {
        this.warnShared(error);
      }
    }
    return this.localRateLimitStatus(client);
  }

  private localRateLimitStatus(client: string): RateLimitStatus {
    const at = this.now();
    const bucket = this.buckets.get(client);
    if (!bucket || at - bucket.start >= this.windowMs) {
      return {
        limit: this.maxRequests,
        remaining: this.maxRequests,
        reset: Math.ceil((at + this.windowMs) / 1000),
      };
    }
    return {
      limit: this.maxRequests,
      remaining: Math.max(0, this.maxRequests - bucket.count),
      reset: Math.ceil((bucket.start + this.windowMs) / 1000),
    };
  }

  /** Writes any pending bucket snapshot to disk and closes a shared store. */
  close(): void {
    this.flush();
    this.shared?.close?.();
  }

  /** Writes any pending bucket snapshot to disk now. */
  flush(): void {
    if (!this.statePath || !this.saveTimer) return;
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    this.saveState();
  }

  private warnShared(error: unknown): void {
    if (this.sharedWarned) return;
    this.sharedWarned = true;
    this.log.warn("shared rate limit unavailable; using local quote guard", {
      error: errorMessage(error),
    });
  }

  private loadState(): void {
    if (!this.statePath) return;
    try {
      const raw = JSON.parse(readFileSync(this.statePath, "utf8")) as unknown;
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return;
      const buckets = (raw as { buckets?: unknown }).buckets;
      if (typeof buckets !== "object" || buckets === null || Array.isArray(buckets)) return;
      const now = this.now();
      for (const [client, value] of Object.entries(buckets as Record<string, unknown>)) {
        if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
        const entry = value as { start?: unknown; count?: unknown };
        if (typeof entry.start !== "number" || typeof entry.count !== "number") continue;
        if (now - entry.start >= this.windowMs) continue;
        this.buckets.set(client, { start: entry.start, count: entry.count });
      }
    } catch {
      // A missing or corrupt file starts empty.
    }
  }

  private scheduleSave(): void {
    if (!this.statePath) return;
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.saveState();
    }, 250);
    this.saveTimer.unref?.();
  }

  private saveState(): void {
    if (!this.statePath) return;
    try {
      mkdirSync(dirname(this.statePath), { recursive: true });
      const tmp = `${this.statePath}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ buckets: Object.fromEntries(this.buckets) }), "utf8");
      renameSync(tmp, this.statePath);
    } catch {
      // Persistence must never break a quote.
    }
  }

  private prune(at: number): void {
    if (this.buckets.size < 1_000) return;
    for (const [client, bucket] of this.buckets) {
      if (at - bucket.start >= this.windowMs) this.buckets.delete(client);
    }
  }
}
