/**
 * A generic public ticker adapter.
 *
 * Exchanges that expose a JSON price map or array can join the fiat book
 * without code: `fiat.venues` names the URL and, when the shape is not the
 * default, the dot paths to the price map and its fields. The adapter reads
 * only two-sided AUD quotes and never fills a missing side from the last trade.
 */

import type { FiatVenueMapping } from "./config.ts";
import { ChainError } from "./errors.ts";
import type { FiatPriceBook } from "./fiat.ts";
import { fetchJson, jsonObject, positiveNumber } from "./fetch.ts";
import type { FetchLike } from "./fetch.ts";

export interface GenericVenueOptions {
  /** Label used in the merged book, e.g. "my-exchange" */
  source: string;
  url: string;
  mapping?: FiatVenueMapping;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  now?: () => number;
  signal?: AbortSignal;
}

function valueAt(root: unknown, path: string): unknown {
  if (path === "") return root;
  let current = root;
  for (const part of path.split(".")) {
    if (Array.isArray(current)) {
      const index = Number(part);
      if (!Number.isInteger(index) || index < 0 || index >= current.length) return undefined;
      current = current[index];
      continue;
    }
    const object = jsonObject(current);
    if (!object || !(part in object)) return undefined;
    current = object[part];
  }
  return current;
}

function codeOf(value: unknown): string | null {
  if (typeof value === "string") {
    const code = value.trim().toLowerCase();
    return code.length > 0 ? code : null;
  }
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

function normalizeCode(
  raw: unknown,
  quotePrefix: string,
  quoteSuffix: string,
  aliases: ReadonlyMap<string, string>,
): string | null {
  const code = codeOf(raw);
  if (code === null) return null;

  // Pair-key venues commonly report "BTC/AUD" or "AUD/BTC". Strip the
  // configured quote side so the rest of the desk can address the asset as
  // "btc"; `aliases` covers any remaining venue-specific symbols.
  let normalized = code;
  if (
    quotePrefix.length > 0 &&
    normalized.startsWith(quotePrefix) &&
    normalized.length > quotePrefix.length
  ) {
    normalized = normalized.slice(quotePrefix.length).trim();
  }
  if (
    quoteSuffix.length > 0 &&
    normalized.endsWith(quoteSuffix) &&
    normalized.length > quoteSuffix.length
  ) {
    normalized = normalized.slice(0, -quoteSuffix.length).trim();
  }
  if (normalized.length === 0) return null;

  return aliases.get(code) ?? aliases.get(normalized) ?? normalized;
}

export async function fetchGenericPrices(options: GenericVenueOptions): Promise<FiatPriceBook> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const mapping = options.mapping ?? {};

  const body = await fetchJson(fetchImpl, options.url, {
    timeoutMs: options.timeoutMs ?? 8_000,
    signal: options.signal,
  });

  const prices = valueAt(body, mapping.prices ?? "");
  if (prices === undefined || prices === null) {
    throw new ChainError(
      `price feed carried no ${mapping.prices ?? "root"} price object`,
      "prices_unavailable",
    );
  }

  const entries: [string, unknown][] = [];
  if (Array.isArray(prices)) {
    for (const item of prices) {
      const object = jsonObject(item);
      if (!object) continue;
      const code = codeOf(valueAt(object, mapping.code ?? "code"));
      if (code !== null) entries.push([code, object]);
    }
  } else {
    const object = jsonObject(prices);
    if (!object) {
      throw new ChainError("price feed carried no usable price object", "prices_unavailable");
    }
    for (const [rawCode, quote] of Object.entries(object)) {
      const code = codeOf(rawCode);
      if (code !== null) entries.push([code, quote]);
    }
  }

  const quotePrefix = (mapping.quotePrefix ?? "").trim().toLowerCase();
  const quoteSuffix = (mapping.quoteSuffix ?? "").trim().toLowerCase();
  const aliases = new Map<string, string>();
  for (const [from, to] of Object.entries(mapping.aliases ?? {})) {
    const key = from.trim().toLowerCase();
    const value = to.trim().toLowerCase();
    if (key.length > 0 && value.length > 0) aliases.set(key, value);
  }

  const asOf = now();
  const book: FiatPriceBook = new Map();
  for (const [code, rawQuote] of entries) {
    const quote = jsonObject(rawQuote);
    if (!quote) continue;
    const normalized = normalizeCode(code, quotePrefix, quoteSuffix, aliases);
    if (normalized === null) continue;

    const bid = positiveNumber(valueAt(quote, mapping.bid ?? "bid"));
    const ask = positiveNumber(valueAt(quote, mapping.ask ?? "ask"));
    // As with the named adapters, a one-sided entry is not a tradeable price.
    if (bid === null || ask === null || ask < bid) continue;
    const last = positiveNumber(valueAt(quote, mapping.last ?? "last")) ?? (bid + ask) / 2;

    const existing = book.get(normalized) ?? [];
    existing.push({ bid, ask, last, source: options.source, asOf });
    book.set(normalized, existing);
  }

  if (book.size === 0) {
    throw new ChainError("price feed carried no usable quotes", "prices_unavailable");
  }
  return book;
}
