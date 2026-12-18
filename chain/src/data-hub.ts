/**
 * Unified read-only snapshot across the optional data integrations.
 *
 * This module only combines existing read-only clients. It does not place
 * offers, sign, broadcast, submit shares, mutate an index or touch a wallet.
 * Each source is captured independently so one unavailable service does not
 * hide data from the others.
 */

import type { JsonValue } from "./encoding.ts";
import { ChainError, errorCode, errorMessage } from "./errors.ts";
import { createBisqMarketsClient } from "./bisq-markets.ts";
import type { BisqMarketSummary, BisqMarketsClient } from "./bisq-markets.ts";
import { createBlinkClient } from "./blink.ts";
import type { BlinkClient } from "./blink.ts";
import { createMoneroBlockchairClient } from "./monero-blockchair.ts";
import type { MoneroBlockchairClient, MoneroBlockchairStats } from "./monero-blockchair.ts";
import { createMoneroDaemonClient } from "./monero.ts";
import type { MoneroDaemonClient } from "./monero.ts";
import { createP2PoolClient } from "./p2pool.ts";
import type { P2PoolClient } from "./p2pool.ts";

export interface HubClients {
  bisq: Pick<BisqMarketsClient, "overview">;
  p2pool: Pick<P2PoolClient, "globalStats">;
  monero: Pick<MoneroDaemonClient, "info">;
  moneroBlockchair: Pick<MoneroBlockchairClient, "stats">;
  blink: Pick<BlinkClient, "price">;
}

export type HubResult<T> =
  | { ok: true; data: T; latencyMs: number }
  | { ok: false; error: { code: string; message: string }; latencyMs: number };

export interface HubSourceResults {
  bisq: HubResult<BisqMarketSummary[]>;
  p2pool: HubResult<JsonValue>;
  monero: HubResult<JsonValue>;
  moneroBlockchair: HubResult<MoneroBlockchairStats>;
  blink: HubResult<JsonValue>;
}

export interface HubSnapshot {
  asOf: string;
  sources: HubSourceResults;
}

export type HubSourceName = keyof HubSourceResults;

type HubSourceCaptures = {
  [K in HubSourceName]: (signal?: AbortSignal) => Promise<HubSourceResults[K]>;
};

// A mapped Record makes a new source a compile error until it is listed here.
const HUB_SOURCE_KEYS: Record<HubSourceName, true> = {
  bisq: true,
  p2pool: true,
  monero: true,
  moneroBlockchair: true,
  blink: true,
};

export const HUB_SOURCE_NAMES = Object.keys(HUB_SOURCE_KEYS) as readonly HubSourceName[];

export interface DataHubOptions {
  /** Replace any source for tests or a different deployment. */
  clients?: Partial<HubClients>;
  /** Maximum Bisq rows; the client caps this at 500. */
  bisqLimit?: number;
  now?: () => Date;
}

export class DataHub {
  private readonly clients: HubClients;
  private readonly captures: HubSourceCaptures;
  private readonly bisqLimit: number | undefined;
  private readonly now: () => Date;

  constructor(options: DataHubOptions = {}) {
    this.clients = {
      bisq: options.clients?.bisq ?? createBisqMarketsClient(),
      p2pool: options.clients?.p2pool ?? createP2PoolClient(),
      monero: options.clients?.monero ?? createMoneroDaemonClient(),
      moneroBlockchair:
        options.clients?.moneroBlockchair ?? createMoneroBlockchairClient(),
      blink: options.clients?.blink ?? createBlinkClient(),
    };
    this.bisqLimit = options.bisqLimit;
    this.now = options.now ?? (() => new Date());
    this.captures = {
      bisq: (signal) =>
        capture(
          () => this.clients.bisq.overview({ limit: this.bisqLimit, signal }),
          signal,
        ),
      p2pool: (signal) => capture(() => this.clients.p2pool.globalStats(signal), signal),
      monero: (signal) => capture(() => this.clients.monero.info(signal), signal),
      moneroBlockchair: (signal) =>
        capture(() => this.clients.moneroBlockchair.stats(signal), signal),
      blink: (signal) => capture(() => this.clients.blink.price("USD", signal), signal),
    };
  }

  /** Capture one source without touching any of the others. */
  async captureSource<T extends HubSourceName>(
    name: T,
  ): Promise<{ asOf: string; result: HubSourceResults[T] }> {
    const result = await this.captures[name]();
    return {
      asOf: this.now().toISOString(),
      result,
    };
  }

  /** Capture every source in parallel, preserving success and failure separately. */
  async snapshot(signal?: AbortSignal): Promise<HubSnapshot> {
    throwIfAborted(signal);
    const [bisq, p2pool, monero, moneroBlockchair, blink] = await Promise.all([
      this.captures.bisq(signal),
      this.captures.p2pool(signal),
      this.captures.monero(signal),
      this.captures.moneroBlockchair(signal),
      this.captures.blink(signal),
    ]);
    throwIfAborted(signal);
    return {
      asOf: this.now().toISOString(),
      sources: { bisq, p2pool, monero, moneroBlockchair, blink },
    };
  }
}

export function createDataHub(
  env: NodeJS.ProcessEnv = process.env,
  options: DataHubOptions = {},
): DataHub {
  const clients: Partial<HubClients> = {
    bisq: options.clients?.bisq ?? createBisqMarketsClient(env),
    p2pool: options.clients?.p2pool ?? createP2PoolClient(env),
    monero: options.clients?.monero ?? createMoneroDaemonClient(env),
    moneroBlockchair:
      options.clients?.moneroBlockchair ?? createMoneroBlockchairClient(env),
    blink: options.clients?.blink ?? createBlinkClient(env),
  };
  return new DataHub({ ...options, clients });
}

async function capture<T>(
  task: () => Promise<T>,
  signal?: AbortSignal,
): Promise<HubResult<T>> {
  const started = Date.now();
  try {
    return { ok: true, data: await task(), latencyMs: Date.now() - started };
  } catch (error) {
    if (signal?.aborted) throw abortReason(signal);
    return {
      ok: false,
      error: { code: errorCode(error), message: errorMessage(error) },
      latencyMs: Date.now() - started,
    };
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortReason(signal);
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new ChainError("hub snapshot capture was cancelled", "aborted");
}
