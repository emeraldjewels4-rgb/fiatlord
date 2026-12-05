/**
 * Loveriver Entangle Scan.
 *
 * One read-only envelope that combines the existing DataHub snapshot with the
 * optional Ordiscan subjects the caller names. It does not scrape ordiscan.com,
 * call an undocumented endpoint, sign, broadcast or touch a wallet.
 *
 * Each optional subject is captured independently, so a missing API key or a
 * refused address leaves the rest of the scan readable and names its own error.
 */

import type { DataHub, HubSnapshot, HubSourceResults } from "./data-hub.ts";
import type { JsonValue } from "./encoding.ts";
import { errorCode, errorMessage } from "./errors.ts";
import type { OrdiscanClient } from "./ordiscan.ts";

export interface LoveriverScanRequest {
  /** Bitcoin address whose inscriptions and rune balances are read. */
  address?: string;
  /** Bitcoin transaction id. */
  txid?: string;
  /** Inscription id or inscription number. */
  inscription?: string;
  /** Rune name, e.g. UNCOMMON•GOODS. */
  rune?: string;
  /** Page for the address inscription list. */
  page?: number;
}

export type LoveriverScanPart<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code: string; message: string } };

export interface LoveriverScanOrdinals {
  address?: LoveriverScanPart<JsonValue>;
  addressRunes?: LoveriverScanPart<JsonValue>;
  transaction?: LoveriverScanPart<JsonValue>;
  inscription?: LoveriverScanPart<JsonValue>;
  rune?: LoveriverScanPart<JsonValue>;
}

export interface LoveriverScanResult {
  scan: "loveriver-entangle";
  version: 1;
  asOf: string;
  /** Bitcoin and fee data from the unified hub. */
  bitcoin: HubSourceResults["bitcoin"];
  /** Mining and indexer views, kept separate from the Bitcoin summary. */
  mining: {
    p2pool: HubSourceResults["p2pool"];
    monero: HubSourceResults["monero"];
  };
  indexer: HubSourceResults["ord"];
  /** Optional Ordiscan subjects, each with its own result. */
  ordinals: LoveriverScanOrdinals;
  /** The complete hub snapshot, including market and lightning sources. */
  sources: HubSourceResults;
}

export interface LoveriverScanOptions {
  hub: Pick<DataHub, "snapshot">;
  ordiscan?: Pick<
    OrdiscanClient,
    "addressInscriptions" | "addressRunes" | "transaction" | "inscription" | "rune"
  >;
  signal?: AbortSignal;
}

export async function scanLoveriverEntangle(
  options: LoveriverScanOptions,
  request: LoveriverScanRequest = {},
): Promise<LoveriverScanResult> {
  const snapshot: HubSnapshot = await options.hub.snapshot(options.signal);
  const ordinals: LoveriverScanOrdinals = {};

  if (request.address !== undefined) {
    ordinals.address = await ask(
      options,
      () => options.ordiscan!.addressInscriptions(request.address!, request.page),
      "address inscriptions",
    );
    ordinals.addressRunes = await ask(
      options,
      () => options.ordiscan!.addressRunes(request.address!),
      "address runes",
    );
  }
  if (request.txid !== undefined) {
    ordinals.transaction = await ask(
      options,
      () => options.ordiscan!.transaction(request.txid!),
      "transaction",
    );
  }
  if (request.inscription !== undefined) {
    ordinals.inscription = await ask(
      options,
      () => options.ordiscan!.inscription(request.inscription!),
      "inscription",
    );
  }
  if (request.rune !== undefined) {
    ordinals.rune = await ask(
      options,
      () => options.ordiscan!.rune(request.rune!),
      "rune",
    );
  }

  return {
    scan: "loveriver-entangle",
    version: 1,
    asOf: snapshot.asOf,
    bitcoin: snapshot.sources.bitcoin,
    mining: {
      p2pool: snapshot.sources.p2pool,
      monero: snapshot.sources.monero,
    },
    indexer: snapshot.sources.ord,
    ordinals,
    sources: snapshot.sources,
  };
}

async function ask(
  options: LoveriverScanOptions,
  task: () => Promise<JsonValue>,
  label: string,
): Promise<LoveriverScanPart<JsonValue>> {
  if (!options.ordiscan) {
    return {
      ok: false,
      error: {
        code: "ordiscan_key_missing",
        message: `cannot read ${label}: ORDISCAN_API_KEY is not set`,
      },
    };
  }
  try {
    return { ok: true, data: await task() };
  } catch (error) {
    return {
      ok: false,
      error: { code: errorCode(error), message: errorMessage(error) },
    };
  }
}
