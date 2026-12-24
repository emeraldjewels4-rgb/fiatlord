/**
 * Durable faucet abuse-protection state.
 *
 * The faucet limits used to live only in memory, so a node restart (or a
 * crash) erased every cooldown, refill window and idempotency key. This module
 * reads and writes a small JSON snapshot under the chain data directory with
 * an atomic rename, and prunes entries that can no longer affect a decision.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** One idempotent faucet response kept for replay. */
export interface IdempotencyRecord {
  /** recipient + amount; a different request with the same key is a conflict. */
  fingerprint: string;
  status: number;
  body: unknown;
  /** ms since epoch */
  at: number;
}

export interface FaucetStateData {
  version: 1;
  /** recipient address -> last dispense time (ms) */
  cooldowns: Record<string, number>;
  /** IP -> faucet request times inside the 60 s window */
  rateLimits: Record<string, number[]>;
  /** IP -> write request times inside the 60 s window */
  writeRateLimits: Record<string, number[]>;
  /** IP -> refill times inside the 1 h window */
  refillByIp: Record<string, number[]>;
  /** refill times inside the 1 h global window */
  refillGlobal: number[];
  /** last global refill time (ms), for the global refill cooldown */
  lastGlobalRefill: number;
  /** recipient address -> dispense times inside the 24 h window */
  recipientDispenses: Record<string, number[]>;
  /** dispense times inside the 24 h global window */
  dispenseGlobal: number[];
  /** idempotency key -> stored response */
  idempotency: Record<string, IdempotencyRecord>;
}

export const FAUCET_WINDOW_MS = 60_000;
export const FAUCET_REFILL_WINDOW_MS = 3_600_000;
export const FAUCET_DAY_MS = 86_400_000;
export const FAUCET_IDEMPOTENCY_TTL_MS = 86_400_000;
/** Upper bound on keys kept per map, so a flood cannot grow memory or disk without limit. */
const MAX_TRACKED_KEYS = 10_000;

export interface FaucetPruneOptions {
  idempotencyTtlMs?: number;
  recipientWindowMs?: number;
  globalWindowMs?: number;
}

export function emptyFaucetState(): FaucetStateData {
  return {
    version: 1,
    cooldowns: {},
    rateLimits: {},
    writeRateLimits: {},
    refillByIp: {},
    refillGlobal: [],
    lastGlobalRefill: 0,
    recipientDispenses: {},
    dispenseGlobal: [],
    idempotency: {},
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readNumberArray(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  const out: number[] = [];
  for (const entry of value) {
    if (typeof entry === "number" && Number.isFinite(entry)) out.push(entry);
  }
  return out;
}

function readNumberMap(value: unknown): Record<string, number[]> {
  const out: Record<string, number[]> = {};
  if (!isRecord(value)) return out;
  for (const [key, entry] of Object.entries(value)) {
    const list = readNumberArray(entry);
    if (list.length > 0) out[key] = list;
  }
  return out;
}

/**
 * Drops entries outside their window and trims the largest maps to the newest
 * `MAX_TRACKED_KEYS` keys. Mutates `data` in place and returns it.
 */
export function pruneFaucetState(
  data: FaucetStateData,
  now = Date.now(),
  options: FaucetPruneOptions = {},
): FaucetStateData {
  const idempotencyTtlMs = options.idempotencyTtlMs ?? FAUCET_IDEMPOTENCY_TTL_MS;
  const recipientWindowMs = options.recipientWindowMs ?? FAUCET_DAY_MS;
  const globalWindowMs = options.globalWindowMs ?? FAUCET_DAY_MS;

  for (const [address, at] of Object.entries(data.cooldowns)) {
    if (typeof at !== "number" || !Number.isFinite(at) || now - at >= FAUCET_WINDOW_MS) {
      delete data.cooldowns[address];
    }
  }
  for (const [address, entries] of Object.entries(data.recipientDispenses)) {
    const live = entries.filter((t) => now - t < recipientWindowMs);
    if (live.length === 0) delete data.recipientDispenses[address];
    else data.recipientDispenses[address] = live;
  }
  data.dispenseGlobal = data.dispenseGlobal.filter((t) => now - t < globalWindowMs);

  for (const map of [data.rateLimits, data.writeRateLimits]) {
    for (const [ip, entries] of Object.entries(map)) {
      const live = entries.filter((t) => now - t < FAUCET_WINDOW_MS);
      if (live.length === 0) delete map[ip];
      else map[ip] = live;
    }
  }
  for (const [ip, entries] of Object.entries(data.refillByIp)) {
    const live = entries.filter((t) => now - t < FAUCET_REFILL_WINDOW_MS);
    if (live.length === 0) delete data.refillByIp[ip];
    else data.refillByIp[ip] = live;
  }
  data.refillGlobal = data.refillGlobal.filter((t) => now - t < FAUCET_REFILL_WINDOW_MS);
  if (data.lastGlobalRefill > now || now - data.lastGlobalRefill >= FAUCET_REFILL_WINDOW_MS) {
    data.lastGlobalRefill = 0;
  }
  for (const [key, record] of Object.entries(data.idempotency)) {
    if (!isRecord(record) || typeof record.at !== "number" || now - record.at >= idempotencyTtlMs) {
      delete data.idempotency[key];
    }
  }

  trimByAge(data.cooldowns, (v) => v);
  trimByAge(data.rateLimits, (v) => v[v.length - 1] ?? 0);
  trimByAge(data.writeRateLimits, (v) => v[v.length - 1] ?? 0);
  trimByAge(data.refillByIp, (v) => v[v.length - 1] ?? 0);
  trimByAge(data.recipientDispenses, (v) => v[v.length - 1] ?? 0);
  trimByAge(data.idempotency, (v) => v.at);
  return data;
}

function trimByAge<T>(map: Record<string, T>, newest: (value: T) => number): void {
  const keys = Object.keys(map);
  if (keys.length <= MAX_TRACKED_KEYS) return;
  keys.sort((a, b) => newest(map[b]!) - newest(map[a]!));
  for (const key of keys.slice(MAX_TRACKED_KEYS)) delete map[key];
}

export class FaucetStateStore {
  private readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  /** Reads the snapshot. A missing or corrupt file yields empty state. */
  load(now = Date.now(), options: FaucetPruneOptions = {}): FaucetStateData {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(this.path, "utf8"));
    } catch {
      return emptyFaucetState();
    }
    if (!isRecord(raw)) return emptyFaucetState();

    const data = emptyFaucetState();
    if (isRecord(raw.cooldowns)) {
      for (const [address, at] of Object.entries(raw.cooldowns)) {
        if (typeof at === "number" && Number.isFinite(at)) data.cooldowns[address] = at;
      }
    }
    data.rateLimits = readNumberMap(raw.rateLimits);
    data.writeRateLimits = readNumberMap(raw.writeRateLimits);
    data.refillByIp = readNumberMap(raw.refillByIp);
    data.refillGlobal = readNumberArray(raw.refillGlobal);
    data.lastGlobalRefill =
      typeof raw.lastGlobalRefill === "number" && Number.isFinite(raw.lastGlobalRefill)
        ? raw.lastGlobalRefill
        : 0;
    data.recipientDispenses = readNumberMap(raw.recipientDispenses);
    data.dispenseGlobal = readNumberArray(raw.dispenseGlobal);
    if (isRecord(raw.idempotency)) {
      for (const [key, entry] of Object.entries(raw.idempotency)) {
        if (
          isRecord(entry) &&
          typeof entry.fingerprint === "string" &&
          typeof entry.status === "number" &&
          typeof entry.at === "number" &&
          Number.isFinite(entry.at)
        ) {
          data.idempotency[key] = {
            fingerprint: entry.fingerprint,
            status: entry.status,
            body: entry.body,
            at: entry.at,
          };
        }
      }
    }
    return pruneFaucetState(data, now, options);
  }

  /** Writes the snapshot atomically (temp file + rename), pruning first. */
  save(data: FaucetStateData, now = Date.now(), options: FaucetPruneOptions = {}): void {
    pruneFaucetState(data, now, options);
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(data), { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, this.path);
  }

  get filePath(): string {
    return this.path;
  }
}
