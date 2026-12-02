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

export interface HubSnapshot {
  asOf: string;
  sources: {
    bitcoin: HubResult<HubBitcoinSummary>;
    bisq: HubResult<BisqMarketSummary[]>;
    p2pool: HubResult<JsonValue>;
    ord: HubResult<JsonValue>;
    monero: HubResult<JsonValue>;
    blink: HubResult<JsonValue>;
  };
}

export type HubSourceName = keyof HubSnapshot["sources"];

export const HUB_SOURCE_NAMES: readonly HubSourceName[] = [
  "bitcoin",
  "bisq",
  "p2pool",
  "ord",
  "monero",
  "blink",
];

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
  }

  /** Capture one source without touching any of the others. */
  async captureSource<T extends HubSourceName>(
    name: T,
  ): Promise<{ asOf: string; result: HubSnapshot["sources"][T] }> {
    const result = await this.captureOne(name);
    return {
      asOf: this.now().toISOString(),
      result: result as HubSnapshot["sources"][T],
    };
  }

  /** Capture every source in parallel, preserving success and failure separately. */
  async snapshot(): Promise<HubSnapshot> {
    const entries = await Promise.all(
      HUB_SOURCE_NAMES.map(async (name) => [name, await this.captureOne(name)] as const),
    );
    return {
      asOf: this.now().toISOString(),
      sources: Object.fromEntries(entries) as HubSnapshot["sources"],
    };
  }

  private async captureOne(name: HubSourceName): Promise<HubResult<unknown>> {
    switch (name) {
      case "bitcoin":
        return capture(async () => {
          const [tip, btcPerKB] = await Promise.all([
            this.clients.bitcoin.tip(),
            this.clients.bitcoin.feeEstimate(this.feeBlocks),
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
        });
      case "bisq":
        return capture(() => this.clients.bisq.overview({ limit: this.bisqLimit }));
      case "p2pool":
        return capture(() => this.clients.p2pool.globalStats());
      case "ord":
        return capture(() => this.clients.ord.status());
      case "monero":
        return capture(() => this.clients.monero.info());
      case "blink":
        return capture(() => this.clients.blink.price("USD"));
    }
    throw new ChainError(`unknown hub source: ${name}`, "bad_request");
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

async function capture<T>(task: () => Promise<T>): Promise<HubResult<T>> {
  const started = Date.now();
  try {
    return { ok: true, data: await task(), latencyMs: Date.now() - started };
  } catch (error) {
    return {
      ok: false,
      error: { code: errorCode(error), message: errorMessage(error) },
      latencyMs: Date.now() - started,
    };
  }
}
