/**
 * Loveriver Entangle Scan.
 *
 * One read-only envelope that wraps the DataHub snapshot. It does not scrape an
 * outside site, call an undocumented endpoint, sign, broadcast or touch a
 * wallet. Each part keeps its own success or error, so a missing service never
 * hides the rest of the scan.
 */

import type { DataHub, HubSourceResults } from "./data-hub.ts";

export type LoveriverScanPart<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code: string; message: string } };

export interface LoveriverScanResult {
  scan: "loveriver-entangle";
  version: 1;
  asOf: string;
  /** Mining and network views from the unified hub. */
  mining: {
    p2pool: HubSourceResults["p2pool"];
    monero: HubSourceResults["monero"];
  };
  /** The complete hub snapshot, including market and lightning sources. */
  sources: HubSourceResults;
}

export interface LoveriverScanOptions {
  hub: Pick<DataHub, "snapshot">;
  signal?: AbortSignal;
}

export async function scanLoveriverEntangle(
  options: LoveriverScanOptions,
): Promise<LoveriverScanResult> {
  const snapshot = await options.hub.snapshot(options.signal);

  return {
    scan: "loveriver-entangle",
    version: 1,
    asOf: snapshot.asOf,
    mining: {
      p2pool: snapshot.sources.p2pool,
      monero: snapshot.sources.monero,
    },
    sources: snapshot.sources,
  };
}
