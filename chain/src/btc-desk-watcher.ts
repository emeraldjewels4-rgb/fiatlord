/**
 * Resilient wrapper for the read-only BTC payment watcher.
 *
 * It tries each configured watcher in order, with a timeout per call. A failed
 * call moves to the next watcher; failed rounds can be retried with backoff.
 * When every watcher fails, it throws a stable `watcher_unavailable` error so
 * callers fail closed instead of crediting without a payment check.
 */

import type { BtcPaymentObservation, BtcWatcher } from "./btc-desk.ts";
import { BitcoinPaymentWatcher } from "./bitcoin-payment-watcher.ts";
import { createElectrumClient, DEFAULT_BITCOIN_RPC_URL } from "./electrs.ts";
import type { ElectrumClientOptions } from "./electrs.ts";
import { ChainError } from "./errors.ts";

export const DEFAULT_WATCHER_TIMEOUT_MS = 5000;
export const DEFAULT_WATCHER_RETRIES = 1;
const RETRY_BACKOFF_MS = 100;
const MAX_RETRY_BACKOFF_MS = 1000;

export interface ResilientBtcWatcherOptions {
  watchers: BtcWatcher[];
  timeoutMs?: number;
  retries?: number;
  sleep?: (ms: number) => Promise<void>;
  onFailure?: (error: unknown) => void;
}

export interface ResilientBitcoinWatcherOptions
  extends Omit<ResilientBtcWatcherOptions, "watchers"> {
  /** Overrides the comma-separated BITCOIN_RPC_URLS value. */
  rpcUrls?: string[];
  /** Options passed to each Electrum client (for example a test fetch). */
  clientOptions?: ElectrumClientOptions;
  /** Injectable watcher factory for tests. */
  createWatcher?: (url: string) => BtcWatcher;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new ChainError(`BTC payment watcher timed out after ${timeoutMs} ms`, "watcher_timeout"));
    }, timeoutMs);
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export class ResilientBtcWatcher implements BtcWatcher {
  private readonly watchers: BtcWatcher[];
  private readonly timeoutMs: number;
  private readonly retries: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly onFailure?: (error: unknown) => void;

  constructor(options: ResilientBtcWatcherOptions) {
    if (!Array.isArray(options.watchers) || options.watchers.length === 0) {
      throw new ChainError("at least one BTC watcher is required", "bad_config");
    }
    for (const watcher of options.watchers) {
      if (typeof watcher?.observe !== "function") {
        throw new ChainError("each BTC watcher must have an observe method", "bad_config");
      }
    }
    const timeoutMs = options.timeoutMs ?? DEFAULT_WATCHER_TIMEOUT_MS;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
      throw new ChainError("watcher timeoutMs must be a positive whole number", "bad_config");
    }
    const retries = options.retries ?? DEFAULT_WATCHER_RETRIES;
    if (!Number.isSafeInteger(retries) || retries < 0) {
      throw new ChainError("watcher retries must be a non-negative whole number", "bad_config");
    }
    if (options.sleep !== undefined && typeof options.sleep !== "function") {
      throw new ChainError("watcher sleep must be a function", "bad_config");
    }
    if (options.onFailure !== undefined && typeof options.onFailure !== "function") {
      throw new ChainError("watcher onFailure must be a function", "bad_config");
    }
    this.watchers = [...options.watchers];
    this.timeoutMs = timeoutMs;
    this.retries = retries;
    this.sleep = options.sleep ?? defaultSleep;
    this.onFailure = options.onFailure;
  }

  async observe(
    address: string,
    expectedSats?: number,
  ): Promise<BtcPaymentObservation | null> {
    for (let round = 0; round <= this.retries; round += 1) {
      for (const watcher of this.watchers) {
        try {
          return await withTimeout(watcher.observe(address, expectedSats), this.timeoutMs);
        } catch (error) {
          this.reportFailure(error);
        }
      }
      if (round < this.retries) {
        await this.sleep(Math.min(RETRY_BACKOFF_MS * 2 ** round, MAX_RETRY_BACKOFF_MS));
      }
    }
    throw new ChainError("BTC payment watcher unavailable", "watcher_unavailable");
  }

  async observeAll(address: string): Promise<BtcPaymentObservation[]> {
    for (let round = 0; round <= this.retries; round += 1) {
      for (const watcher of this.watchers) {
        try {
          if (typeof watcher.observeAll === "function") {
            return await withTimeout(watcher.observeAll(address), this.timeoutMs);
          }
          const one = await withTimeout(watcher.observe(address), this.timeoutMs);
          return one === null ? [] : [one];
        } catch (error) {
          this.reportFailure(error);
        }
      }
      if (round < this.retries) {
        await this.sleep(Math.min(RETRY_BACKOFF_MS * 2 ** round, MAX_RETRY_BACKOFF_MS));
      }
    }
    throw new ChainError("BTC payment watcher unavailable", "watcher_unavailable");
  }

  private reportFailure(error: unknown): void {
    if (!this.onFailure) return;
    try {
      this.onFailure(error);
    } catch {
      // A failing observer callback must not stop watcher failover.
    }
  }
}

export function createResilientBtcWatcher(options: ResilientBtcWatcherOptions): BtcWatcher {
  return new ResilientBtcWatcher(options);
}

function rpcUrlsFrom(env: NodeJS.ProcessEnv, override?: string[]): string[] {
  if (override !== undefined) {
    if (!Array.isArray(override)) {
      throw new ChainError("rpcUrls must be an array", "bad_config");
    }
    return dedupe(override.map((url) => url.trim()).filter((url) => url !== ""));
  }
  const raw = env.BITCOIN_RPC_URLS;
  if (typeof raw === "string" && raw.trim() !== "") {
    const urls = dedupe(raw.split(",").map((url) => url.trim()).filter((url) => url !== ""));
    if (urls.length > 0) return urls;
  }
  const single = env.BITCOIN_RPC_URL?.trim();
  if (single) return [single];
  return [DEFAULT_BITCOIN_RPC_URL];
}

function dedupe(urls: string[]): string[] {
  return [...new Set(urls)];
}

export function createResilientBitcoinWatcher(
  env: NodeJS.ProcessEnv = process.env,
  options: ResilientBitcoinWatcherOptions = {},
): BtcWatcher {
  const urls = rpcUrlsFrom(env, options.rpcUrls);
  if (urls.length === 0) {
    throw new ChainError("at least one Bitcoin RPC URL is required", "bad_config");
  }
  const watchers = urls.map((url) => {
    if (options.createWatcher) return options.createWatcher(url);
    return new BitcoinPaymentWatcher(
      createElectrumClient(env, { ...options.clientOptions, baseUrl: url }),
    );
  });
  return new ResilientBtcWatcher({
    watchers,
    timeoutMs: options.timeoutMs,
    retries: options.retries,
    sleep: options.sleep,
    onFailure: options.onFailure,
  });
}
