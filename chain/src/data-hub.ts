/**
 * Unified read-only snapshot across the optional Bitcoin data integrations.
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
import { createElectrumClient } from "./electrs.ts";
import type { ElectrumClient } from "./electrs.ts";
import { createMoneroDaemonClient } from "./monero.ts";
import type { MoneroDaemonClient } from "./monero.ts";
import { createOrdClient } from "./ord.ts";
import type { OrdClient } from "./ord.ts";
import { createP2PoolClient } from "./p2pool.ts";
import type { P2PoolClient } from "./p2pool.ts";

const DEFAULT_FEE_BLOCKS = 2;

export interface HubBitcoinSummary {
  tip: { height: number; hash: string };
  fees: { blocks: number; btcPerKB: number; satPerVByte: number };
}

export interface HubClients {
  bitcoin: Pick<ElectrumClient, "tip" | "feeEstimate">;
  bisq: Pick<BisqMarketsClient, "overview">;
  p2pool: Pick<P2PoolClient, "globalStats">;
  ord: Pick<OrdClient, "status">;
  monero: Pick<MoneroDaemonClient, "info">;
  blink: Pick<BlinkClient, "price">;
}

export type HubResult<T> =
  | { ok: true; data: T; latencyMs: number }
  | { ok: false; error: { code: string; message: string }; latencyMs: number };

export interface HubSourceResults {
  bitcoin: HubResult<HubBitcoinSummary>;
  bisq: HubResult<BisqMarketSummary[]>;
  p2pool: HubResult<JsonValue>;
  ord: HubResult<JsonValue>;
  monero: HubResult<JsonValue>;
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
  bitcoin: true,
  bisq: true,
  p2pool: true,
  ord: true,
  monero: true,
  blink: true,
};

export const HUB_SOURCE_NAMES = Object.keys(HUB_SOURCE_KEYS) as readonly HubSourceName[];

export interface DataHubOptions {
  /** Replace any source for tests or a different deployment. */
  clients?: Partial<HubClients>;
  /** Confirmation target for the Bitcoin fee estimate. */
  feeBlocks?: number;
  /** Maximum Bisq rows; the client caps this at 500. */
  bisqLimit?: number;
  now?: () => Date;
}

export class DataHub {
  private readonly clients: HubClients;
  private readonly captures: HubSourceCaptures;
  private readonly feeBlocks: number;
  private readonly bisqLimit: number | undefined;
  private readonly now: () => Date;

  constructor(options: DataHubOptions = {}) {
    const feeBlocks = options.feeBlocks ?? DEFAULT_FEE_BLOCKS;
    if (!Number.isInteger(feeBlocks) || feeBlocks < 1) {
      throw new ChainError(
        `hub fee confirmation target must be a positive integer, got ${feeBlocks}`,
        "bad_request",
      );
    }
    this.clients = {
      bitcoin: options.clients?.bitcoin ?? createElectrumClient(),
      bisq: options.clients?.bisq ?? createBisqMarketsClient(),
      p2pool: options.clients?.p2pool ?? createP2PoolClient(),
      ord: options.clients?.ord ?? createOrdClient(),
      monero: options.clients?.monero ?? createMoneroDaemonClient(),
      blink: options.clients?.blink ?? createBlinkClient(),
    };
    this.feeBlocks = feeBlocks;
    this.bisqLimit = options.bisqLimit;
    this.now = options.now ?? (() => new Date());
    this.captures = {
      bitcoin: async (signal) =>
        capture(async () => {
          const [tip, btcPerKB] = await Promise.all([
            this.clients.bitcoin.tip(signal),
            this.clients.bitcoin.feeEstimate(this.feeBlocks, signal),
          ]);
          if (!(btcPerKB > 0)) {
            throw new ChainError(
              `Bitcoin RPC has no fee estimate for ${this.feeBlocks} block(s)`,
              "bitcoin_no_estimate",
            );
          }
          return {
            tip: { height: tip.height, hash: tip.hash },
            fees: {
              blocks: this.feeBlocks,
              btcPerKB,
              satPerVByte: Math.round((btcPerKB * 100_000_000) / 1000 * 100) / 100,
            },
          };
        }, signal),
      bisq: (signal) =>
        capture(
          () => this.clients.bisq.overview({ limit: this.bisqLimit, signal }),
          signal,
        ),
      p2pool: (signal) => capture(() => this.clients.p2pool.globalStats(signal), signal),
      ord: (signal) => capture(() => this.clients.ord.status(signal), signal),
      monero: (signal) => capture(() => this.clients.monero.info(signal), signal),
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
    const [bitcoin, bisq, p2pool, ord, monero, blink] = await Promise.all([
      this.captures.bitcoin(signal),
      this.captures.bisq(signal),
      this.captures.p2pool(signal),
      this.captures.ord(signal),
      this.captures.monero(signal),
      this.captures.blink(signal),
    ]);
    throwIfAborted(signal);
    return {
      asOf: this.now().toISOString(),
      sources: { bitcoin, bisq, p2pool, ord, monero, blink },
    };
  }
}

export function createDataHub(
  env: NodeJS.ProcessEnv = process.env,
  options: DataHubOptions = {},
): DataHub {
  const clients: Partial<HubClients> = {
    bitcoin: options.clients?.bitcoin ?? createElectrumClient(env),
    bisq: options.clients?.bisq ?? createBisqMarketsClient(env),
    p2pool: options.clients?.p2pool ?? createP2PoolClient(env),
    ord: options.clients?.ord ?? createOrdClient(env),
    monero: options.clients?.monero ?? createMoneroDaemonClient(env),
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
