/**
 * Read-only client for the existing web9999 Monero Blockchair endpoint.
 *
 * The endpoint is the same one `build/web/web9999/index.html` reads at
 * `/api/monero/stats.php`: a cached host-side Blockchair reading with
 * `chain.circulation_xmr`, price, market cap, height, mempool and block data.
 * This module does not call Blockchair directly and holds no key. It also
 * evaluates Monero inflation or deflation from supply samples over time.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { ChainError } from "./errors.ts";
import { ReadOnlyJsonClient } from "./read-only-json.ts";
import type { ReadOnlyJsonProfile } from "./read-only-json.ts";

export const DEFAULT_MONERO_BLOCKCHAIR_URL = "https://fiatgod.x10.mx/api/monero/stats.php";
const DEFAULT_STATS_PATH = "/api/monero/stats.php";
const DEFAULT_TIMEOUT_MS = 15_000;
const PICONERO_PER_XMR = 10n ** 12n;
const BPS = 10_000n;

const BLOCKCHAIR_PROFILE = {
  service: "Monero Blockchair",
  codes: {
    timeout: "monero_blockchair_timeout",
    unreachable: "monero_blockchair_unreachable",
    badResponse: "monero_blockchair_bad_response",
    unauthorized: "monero_blockchair_unauthorized",
    rateLimited: "monero_blockchair_rate_limited",
    notFound: "monero_blockchair_not_found",
    error: "monero_blockchair_error",
  },
  notFoundMessage: "Monero Blockchair has no such endpoint (HTTP 404)",
  failureMessage: (status) =>
    status === 503 ? "Monero Blockchair is not ready (HTTP 503)" : undefined,
} satisfies ReadOnlyJsonProfile;

export interface MoneroBlockchairClientOptions {
  /** Full stats URL or host root, e.g. https://fiatgod.x10.mx or /api/monero/stats.php */
  url?: string;
  /** Injectable for tests; defaults to the global fetch. */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface MoneroBlockchairStats {
  ok: true;
  source: string;
  symbol: string;
  name: string;
  ts: number;
  stale: boolean;
  coin: {
    price: number | null;
    market_cap_usd: number | null;
  };
  chain: {
    height: number | null;
    best_block_height: number | null;
    transactions: number | null;
    mempool_transactions: number | null;
    mempool_bytes: number | null;
    difficulty: number | null;
    hashrate_24h: number | null;
    circulation_xmr: number;
    /** Exact circulating supply in piconero, as a decimal string. */
    circulation_piconero: string;
  };
  upstream: {
    api_version: string | null;
  };
}

export type MoneroSupplyDirection = "inflation" | "deflation" | "unchanged";

export interface MoneroSupplyEvaluation {
  /** Input: earlier circulating supply in piconero (1 XMR = 10^12 piconero). */
  previousPiconero: string;
  previousXmr: string;
  /** Input: later circulating supply in piconero. */
  currentPiconero: string;
  currentXmr: string;
  /** Output: current - previous, signed piconero. */
  changePiconero: string;
  changeXmr: string;
  /** Output: change in basis points, truncated toward zero. */
  changeBps: string;
  /** Output: inflation when supply rose, deflation when it fell. */
  direction: MoneroSupplyDirection;
}

export interface MoneroSupplySample {
  ts: number;
  height: number | null;
  circulationXmr: number;
  circulationPiconero: string;
  source: string;
}

export interface MoneroSupplyHistory {
  version: 1;
  symbol: "XMR";
  source: string;
  samples: MoneroSupplySample[];
}

export interface MoneroSupplyRecord {
  history: MoneroSupplyHistory;
  sample: MoneroSupplySample;
  previous: MoneroSupplySample | null;
  recorded: boolean;
  evaluation: MoneroSupplyEvaluation | null;
}

export class MoneroBlockchairClient {
  readonly url: string;
  readonly path: string;
  private readonly reader: ReadOnlyJsonClient;

  constructor(options: MoneroBlockchairClientOptions = {}) {
    const endpoint = parseEndpoint(options.url ?? DEFAULT_MONERO_BLOCKCHAIR_URL);
    this.url = endpoint.url;
    this.path = endpoint.path;
    this.reader = new ReadOnlyJsonClient({
      ...BLOCKCHAIR_PROFILE,
      baseUrl: endpoint.baseUrl,
      fetchImpl: options.fetchImpl,
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    });
  }

  /** Latest cached Monero reading from the web9999 Blockchair endpoint. */
  async stats(signal?: AbortSignal): Promise<MoneroBlockchairStats> {
    const raw = await this.reader.get<unknown>(this.path, signal);
    return parseMoneroBlockchairStats(raw);
  }
}

export function createMoneroBlockchairClient(
  env: NodeJS.ProcessEnv = process.env,
  options: MoneroBlockchairClientOptions = {},
): MoneroBlockchairClient {
  const url = options.url ?? env.MONERO_BLOCKCHAIR_URL ?? DEFAULT_MONERO_BLOCKCHAIR_URL;
  return new MoneroBlockchairClient({ ...options, url });
}

/** Parse and validate the payload shape the web9999 page already consumes. */
export function parseMoneroBlockchairStats(raw: unknown): MoneroBlockchairStats {
  if (!isObject(raw)) {
    throw new ChainError(
      "Monero Blockchair returned a non-object payload",
      "monero_blockchair_bad_response",
    );
  }
  if (raw.ok === false) {
    const detail = typeof raw.error === "string" && raw.error.trim() !== ""
      ? raw.error.trim()
      : "the Monero API did not answer";
    throw new ChainError(`Monero Blockchair: ${detail}`, "monero_blockchair_error");
  }
  if (raw.ok !== true) {
    throw new ChainError(
      "Monero Blockchair payload has no ok: true marker",
      "monero_blockchair_bad_response",
    );
  }

  const chain = raw.chain;
  if (!isObject(chain)) {
    throw new ChainError(
      "Monero Blockchair payload has no chain object",
      "monero_blockchair_bad_response",
    );
  }
  const circulationValue = chain.circulation_xmr;
  if (typeof circulationValue !== "number" && typeof circulationValue !== "string") {
    throw new ChainError(
      "Monero Blockchair payload has no circulation_xmr",
      "monero_blockchair_bad_response",
    );
  }
  const circulationPiconero = xmrToPiconero(circulationValue);
  const circulationXmr = Number(formatPiconero(circulationPiconero));
  const ts = finiteNumber(raw.ts);
  if (ts === null || ts <= 0) {
    throw new ChainError(
      "Monero Blockchair payload has no valid ts",
      "monero_blockchair_bad_response",
    );
  }

  const coin = isObject(raw.coin) ? raw.coin : {};
  const upstream = isObject(raw.upstream) ? raw.upstream : {};

  return {
    ok: true,
    source: typeof raw.source === "string" && raw.source !== "" ? raw.source : "blockchair",
    symbol: typeof raw.symbol === "string" && raw.symbol !== "" ? raw.symbol : "XMR",
    name: typeof raw.name === "string" && raw.name !== "" ? raw.name : "Monero",
    ts,
    stale: raw.stale === true,
    coin: {
      price: finiteNumberOrNull(coin.price),
      market_cap_usd: finiteNumberOrNull(coin.market_cap_usd),
    },
    chain: {
      height: finiteNumberOrNull(chain.height),
      best_block_height: finiteNumberOrNull(chain.best_block_height),
      transactions: finiteNumberOrNull(chain.transactions),
      mempool_transactions: finiteNumberOrNull(chain.mempool_transactions),
      mempool_bytes: finiteNumberOrNull(chain.mempool_bytes),
      difficulty: finiteNumberOrNull(chain.difficulty),
      hashrate_24h: finiteNumberOrNull(chain.hashrate_24h),
      circulation_xmr: circulationXmr,
      circulation_piconero: circulationPiconero.toString(),
    },
    upstream: {
      api_version:
        typeof upstream.api_version === "string" ? upstream.api_version : null,
    },
  };
}

/** Convert an XMR amount to exact piconero (12 decimals). */
export function xmrToPiconero(value: number | string): bigint {
  let text: string;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0) {
      throw new ChainError(`XMR amount must be a non-negative number, got ${value}`, "bad_request");
    }
    text = String(value);
    if (/[eE]/.test(text)) text = value.toFixed(12);
  } else if (typeof value === "string") {
    text = value.trim();
  } else {
    throw new ChainError("XMR amount must be a number or decimal string", "bad_request");
  }

  const match = /^(\d+)(?:\.(\d+))?$/.exec(text);
  if (!match) {
    throw new ChainError(`invalid XMR amount ${JSON.stringify(value)}`, "bad_request");
  }
  const fraction = match[2] ?? "";
  if (fraction.length > 12) {
    throw new ChainError(
      `XMR amount has more than 12 decimal places: ${JSON.stringify(value)}`,
      "bad_request",
    );
  }
  const piconero = BigInt(match[1]!) * PICONERO_PER_XMR +
    BigInt(fraction.padEnd(12, "0"));
  if (piconero <= 0n) {
    throw new ChainError("XMR amount must be greater than zero", "bad_request");
  }
  return piconero;
}

/** Format piconero as an exact XMR decimal string, trimming trailing zeros. */
export function formatPiconero(piconero: bigint): string {
  if (piconero < 0n) {
    throw new ChainError("piconero amount must not be negative", "bad_request");
  }
  const whole = piconero / PICONERO_PER_XMR;
  const fraction = (piconero % PICONERO_PER_XMR).toString().padStart(12, "0").replace(/0+$/, "");
  return fraction === "" ? whole.toString() : `${whole}.${fraction}`;
}

/**
 * Compare two circulating supply readings.
 *
 * Inputs: previousPiconero and currentPiconero, each in piconero.
 * Outputs: signed change in piconero and basis points, plus direction.
 * A positive change is inflation; a negative change is deflation.
 */
export function evaluateMoneroSupply(
  previousPiconero: bigint,
  currentPiconero: bigint,
): MoneroSupplyEvaluation {
  if (previousPiconero <= 0n) {
    throw new ChainError("previous Monero supply must be greater than zero", "bad_request");
  }
  if (currentPiconero < 0n) {
    throw new ChainError("current Monero supply must not be negative", "bad_request");
  }
  const change = currentPiconero - previousPiconero;
  const changeBps = (change * BPS) / previousPiconero;
  const direction: MoneroSupplyDirection = change > 0n
    ? "inflation"
    : change < 0n
      ? "deflation"
      : "unchanged";
  return {
    previousPiconero: previousPiconero.toString(),
    previousXmr: formatPiconero(previousPiconero),
    currentPiconero: currentPiconero.toString(),
    currentXmr: formatPiconero(currentPiconero),
    changePiconero: change.toString(),
    changeXmr: change < 0n ? `-${formatPiconero(-change)}` : formatPiconero(change),
    changeBps: changeBps.toString(),
    direction,
  };
}

export function sampleFromStats(stats: MoneroBlockchairStats): MoneroSupplySample {
  return {
    ts: stats.ts,
    height: stats.chain.height,
    circulationXmr: stats.chain.circulation_xmr,
    circulationPiconero: stats.chain.circulation_piconero,
    source: stats.source,
  };
}

export function emptySupplyHistory(source = "blockchair"): MoneroSupplyHistory {
  return { version: 1, symbol: "XMR", source, samples: [] };
}

export function parseSupplyHistory(raw: unknown): MoneroSupplyHistory {
  if (!isObject(raw) || raw.version !== 1 || raw.symbol !== "XMR" || !Array.isArray(raw.samples)) {
    throw new ChainError("Monero supply history file has an invalid shape", "monero_history_invalid");
  }
  const samples: MoneroSupplySample[] = raw.samples.map((entry, index) => {
    if (!isObject(entry)) {
      throw new ChainError(
        `Monero supply history sample ${index} is not an object`,
        "monero_history_invalid",
      );
    }
    const ts = finiteNumber(entry.ts);
    const height = entry.height === null ? null : finiteNumber(entry.height);
    const circulationXmr = finiteNumber(entry.circulationXmr);
    const piconero = typeof entry.circulationPiconero === "string"
      ? entry.circulationPiconero
      : "";
    if (
      ts === null ||
      ts <= 0 ||
      height === null && entry.height !== null ||
      circulationXmr === null ||
      circulationXmr < 0 ||
      !/^\d+$/.test(piconero) ||
      BigInt(piconero) <= 0n
    ) {
      throw new ChainError(
        `Monero supply history sample ${index} has invalid fields`,
        "monero_history_invalid",
      );
    }
    return {
      ts,
      height,
      circulationXmr,
      circulationPiconero: piconero,
      source: typeof entry.source === "string" && entry.source !== "" ? entry.source : "blockchair",
    };
  });
  return {
    version: 1,
    symbol: "XMR",
    source: typeof raw.source === "string" && raw.source !== "" ? raw.source : "blockchair",
    samples,
  };
}

export async function readSupplyHistory(path: string): Promise<MoneroSupplyHistory> {
  let text: string;
  try {
    text = await readFile(resolve(path), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptySupplyHistory();
    throw new ChainError(
      `cannot read Monero supply history ${resolve(path)}`,
      "monero_history_unreadable",
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ChainError(
      `Monero supply history ${resolve(path)} is not valid JSON`,
      "monero_history_invalid",
    );
  }
  return parseSupplyHistory(raw);
}

export async function writeSupplyHistory(
  path: string,
  history: MoneroSupplyHistory,
): Promise<void> {
  const target = resolve(path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, `${JSON.stringify(history, null, 2)}\n`, { mode: 0o644 });
}

/**
 * Append one reading to a history file and evaluate it against the prior
 * sample. A repeated reading with the same ts, height and supply is not
 * appended.
 */
export async function recordMoneroSupply(
  historyPath: string,
  stats: MoneroBlockchairStats,
): Promise<MoneroSupplyRecord> {
  const history = await readSupplyHistory(historyPath);
  const sample = sampleFromStats(stats);
  const previous = history.samples.at(-1) ?? null;
  const duplicate =
    previous !== null &&
    previous.ts === sample.ts &&
    previous.height === sample.height &&
    previous.circulationPiconero === sample.circulationPiconero;

  if (!duplicate) {
    history.samples.push(sample);
    history.source = sample.source;
    await writeSupplyHistory(historyPath, history);
  }

  const last = history.samples.at(-1) ?? null;
  const beforeLast = history.samples.length >= 2
    ? history.samples[history.samples.length - 2]!
    : null;
  const evaluation = beforeLast !== null && last !== null
    ? evaluateMoneroSupply(
        BigInt(beforeLast.circulationPiconero),
        BigInt(last.circulationPiconero),
      )
    : null;

  return {
    history,
    sample,
    previous,
    recorded: !duplicate,
    evaluation,
  };
}

/** Evaluate the last two samples in a history file, or null if fewer than two. */
export function latestHistoryEvaluation(
  history: MoneroSupplyHistory,
): MoneroSupplyEvaluation | null {
  if (history.samples.length < 2) return null;
  const previous = history.samples[history.samples.length - 2]!;
  const current = history.samples[history.samples.length - 1]!;
  return evaluateMoneroSupply(
    BigInt(previous.circulationPiconero),
    BigInt(current.circulationPiconero),
  );
}

function parseEndpoint(value: string): { url: string; baseUrl: string; path: string } {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new ChainError("Monero Blockchair URL must be an absolute http(s) URL", "bad_flag");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ChainError("Monero Blockchair URL must use http or https", "bad_flag");
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    throw new ChainError("Monero Blockchair URL must not include a query or fragment", "bad_flag");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new ChainError("Monero Blockchair URL must not include credentials", "bad_flag");
  }
  let path = parsed.pathname.replace(/\/+$/, "");
  if (path === "") path = DEFAULT_STATS_PATH;
  const url = `${parsed.origin}${path}`;
  return { url, baseUrl: parsed.origin, path };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function finiteNumberOrNull(value: unknown): number | null {
  return finiteNumber(value);
}
