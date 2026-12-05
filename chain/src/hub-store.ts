/**
 * Persistence boundary for the unified hub snapshot.
 *
 * The HTTP and CLI paths can keep working without persistence. A store is an
 * optional projection layer: the raw snapshot is retained for replay, while
 * source health and Bisq markets are queryable without parsing the full JSON.
 */

import { HUB_SOURCE_NAMES } from "./data-hub.ts";
import type { HubSnapshot, HubSourceName } from "./data-hub.ts";

export const DEFAULT_HUB_MARKET_LIMIT = 25;
export const MAX_HUB_MARKET_LIMIT = 500;

export interface HubMarketQuery {
  /** Quote code such as USD; case-insensitive. */
  currency?: string;
  /** Defaults to 25 and is capped at 500. */
  limit?: number;
}

export interface HubSourceHealthRow {
  snapshotId: string;
  source: HubSourceName;
  ok: boolean;
  latencyMs: number;
  errorCode: string | null;
  errorMessage: string | null;
}

export interface HubMarketRow {
  snapshotId: string;
  market: string;
  quote: string;
  bid: number | null;
  ask: number | null;
  spreadBps: number | null;
  quoteVolume: number | null;
  twoSided: boolean;
}

export interface HubStore {
  saveSnapshot(snapshot: HubSnapshot): Promise<void>;
  latestSnapshot(): Promise<HubSnapshot | null>;
  sourceHealth(limit?: number): Promise<HubSourceHealthRow[]>;
  markets(query?: HubMarketQuery): Promise<HubMarketRow[]>;
}

/** Structural D1 surface; avoids adding a Cloudflare types dependency. */
export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  run(): Promise<unknown>;
  first?<T = Record<string, unknown>>(): Promise<T | null>;
  all?<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
}

export interface D1DatabaseLike {
  prepare(sql: string): D1PreparedStatementLike;
  batch?(statements: D1PreparedStatementLike[]): Promise<unknown>;
}

/** Structural MySQL/MariaDB surface; the caller supplies its own driver. */
export interface MySqlClientLike {
  execute(sql: string, values?: readonly unknown[]): Promise<unknown>;
  query<T = Record<string, unknown>>(
    sql: string,
    values?: readonly unknown[],
  ): Promise<T[]>;
}

function snapshotId(snapshot: HubSnapshot): string {
  return snapshot.asOf;
}

function healthRows(snapshot: HubSnapshot): HubSourceHealthRow[] {
  const id = snapshotId(snapshot);
  return HUB_SOURCE_NAMES.map((source) => {
    const result = snapshot.sources[source];
    return {
      snapshotId: id,
      source,
      ok: result.ok,
      latencyMs: result.latencyMs,
      errorCode: result.ok ? null : result.error.code,
      errorMessage: result.ok ? null : result.error.message,
    };
  });
}

function marketRows(snapshot: HubSnapshot): HubMarketRow[] {
  const result = snapshot.sources.bisq;
  if (!result.ok) return [];
  const id = snapshotId(snapshot);
  return result.data.map((market) => ({
    snapshotId: id,
    market: market.market,
    quote: market.quote.symbol.toUpperCase(),
    bid: market.bid,
    ask: market.ask,
    spreadBps: market.spreadBps,
    quoteVolume: market.quoteVolume,
    twoSided: market.twoSided,
  }));
}

function normalizeQuery(query: HubMarketQuery = {}): {
  currency: string | null;
  limit: number;
} {
  const currency = query.currency?.trim().toUpperCase() || null;
  if (currency !== null && !/^[A-Z0-9]{2,16}$/.test(currency)) {
    throw new Error(`invalid quote currency: ${JSON.stringify(query.currency)}`);
  }
  const requested = query.limit ?? DEFAULT_HUB_MARKET_LIMIT;
  if (!Number.isInteger(requested) || requested < 1) {
    throw new Error(`market limit must be a positive integer, got ${requested}`);
  }
  return { currency, limit: Math.min(requested, MAX_HUB_MARKET_LIMIT) };
}

export class MemoryStore implements HubStore {
  // Only the newest snapshot is ever read, so keeping the whole history is a
  // leak in a long-running hub server. Keep the latest by asOf and drop the
  // older capture; D1Store and MySqlStore retain their rows for projections.
  private latest: HubSnapshot | null = null;

  async saveSnapshot(snapshot: HubSnapshot): Promise<void> {
    if (!this.latest || snapshot.asOf >= this.latest.asOf) this.latest = snapshot;
  }

  async latestSnapshot(): Promise<HubSnapshot | null> {
    return this.latest;
  }

  async sourceHealth(limit = MAX_HUB_MARKET_LIMIT): Promise<HubSourceHealthRow[]> {
    const snapshot = await this.latestSnapshot();
    if (!snapshot) return [];
    return healthRows(snapshot).slice(0, Math.max(0, limit));
  }

  async markets(query: HubMarketQuery = {}): Promise<HubMarketRow[]> {
    const { currency, limit } = normalizeQuery(query);
    const snapshot = await this.latestSnapshot();
    if (!snapshot) return [];
    return marketRows(snapshot)
      .filter((row) => currency === null || row.quote === currency)
      .sort((a, b) => a.market.localeCompare(b.market))
      .slice(0, limit);
  }
}

export class D1Store implements HubStore {
  private readonly db: D1DatabaseLike;

  constructor(db: D1DatabaseLike) {
    this.db = db;
  }

  async saveSnapshot(snapshot: HubSnapshot): Promise<void> {
    const id = snapshotId(snapshot);
    const created = new Date().toISOString();
    const statements: D1PreparedStatementLike[] = [
      this.db
        .prepare(
          "INSERT INTO hub_snapshots (id, as_of, payload_json, created_at) VALUES (?, ?, ?, ?) " +
            "ON CONFLICT(id) DO UPDATE SET as_of=excluded.as_of, payload_json=excluded.payload_json, created_at=excluded.created_at",
        )
        .bind(id, snapshot.asOf, JSON.stringify(snapshot), created),
      ...healthRows(snapshot).map((row) =>
        this.db
          .prepare(
            "INSERT INTO hub_source_status (snapshot_id, source, ok, latency_ms, error_code, error_message) " +
              "VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(snapshot_id, source) DO UPDATE SET ok=excluded.ok, latency_ms=excluded.latency_ms, error_code=excluded.error_code, error_message=excluded.error_message",
          )
          .bind(
            row.snapshotId,
            row.source,
            row.ok ? 1 : 0,
            row.latencyMs,
            row.errorCode,
            row.errorMessage,
          ),
      ),
      ...marketRows(snapshot).map((row) =>
        this.db
          .prepare(
            "INSERT INTO bisq_markets (snapshot_id, market, quote, bid, ask, spread_bps, quote_volume, two_sided) " +
              "VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(snapshot_id, market) DO UPDATE SET quote=excluded.quote, bid=excluded.bid, ask=excluded.ask, spread_bps=excluded.spread_bps, quote_volume=excluded.quote_volume, two_sided=excluded.two_sided",
          )
          .bind(
            row.snapshotId,
            row.market,
            row.quote,
            row.bid,
            row.ask,
            row.spreadBps,
            row.quoteVolume,
            row.twoSided ? 1 : 0,
          ),
      ),
    ];
    if (this.db.batch) {
      await this.db.batch(statements);
      return;
    }
    for (const statement of statements) await statement.run();
  }

  async latestSnapshot(): Promise<HubSnapshot | null> {
    const statement = this.db.prepare(
      "SELECT payload_json FROM hub_snapshots ORDER BY as_of DESC LIMIT 1",
    );
    if (!statement.first) return null;
    const record = await statement.first<{ payload_json?: unknown }>();
    const payload = record?.payload_json;
    return typeof payload === "string" ? (JSON.parse(payload) as HubSnapshot) : null;
  }

  async sourceHealth(limit = 500): Promise<HubSourceHealthRow[]> {
    const statement = this.db
      .prepare(
        "SELECT snapshot_id, source, ok, latency_ms, error_code, error_message " +
          "FROM hub_source_status WHERE snapshot_id = (SELECT id FROM hub_snapshots ORDER BY as_of DESC LIMIT 1) " +
          "ORDER BY source LIMIT ?",
      )
      .bind(Math.max(0, limit));
    if (!statement.all) return [];
    const { results: rows } = await statement.all<Record<string, unknown>>();
    return rows.map((row) => ({
      snapshotId: String(row.snapshot_id),
      source: String(row.source) as HubSourceName,
      ok: Number(row.ok) === 1,
      latencyMs: Number(row.latency_ms),
      errorCode: row.error_code === null ? null : String(row.error_code),
      errorMessage: row.error_message === null ? null : String(row.error_message),
    }));
  }

  async markets(query: HubMarketQuery = {}): Promise<HubMarketRow[]> {
    const { currency, limit } = normalizeQuery(query);
    const statement = this.db
      .prepare(
        "SELECT snapshot_id, market, quote, bid, ask, spread_bps, quote_volume, two_sided " +
          "FROM bisq_markets WHERE snapshot_id = (SELECT id FROM hub_snapshots ORDER BY as_of DESC LIMIT 1) " +
          (currency ? "AND quote = ? " : "") +
          "ORDER BY market LIMIT ?",
      )
      .bind(...(currency ? [currency, limit] : [limit]));
    if (!statement.all) return [];
    const { results: rows } = await statement.all<Record<string, unknown>>();
    return rows.map((row) => ({
      snapshotId: String(row.snapshot_id),
      market: String(row.market),
      quote: String(row.quote),
      bid: row.bid === null ? null : Number(row.bid),
      ask: row.ask === null ? null : Number(row.ask),
      spreadBps: row.spread_bps === null ? null : Number(row.spread_bps),
      quoteVolume: row.quote_volume === null ? null : Number(row.quote_volume),
      twoSided: Number(row.two_sided) === 1,
    }));
  }
}

export class MySqlStore implements HubStore {
  private readonly client: MySqlClientLike;

  constructor(client: MySqlClientLike) {
    this.client = client;
  }

  async saveSnapshot(snapshot: HubSnapshot): Promise<void> {
    const id = snapshotId(snapshot);
    const created = new Date().toISOString();
    await this.client.execute(
      "INSERT INTO hub_snapshots (id, as_of, payload_json, created_at) VALUES (?, ?, ?, ?) " +
        "ON DUPLICATE KEY UPDATE as_of=VALUES(as_of), payload_json=VALUES(payload_json), created_at=VALUES(created_at)",
      [id, snapshot.asOf, JSON.stringify(snapshot), created],
    );
    await this.client.execute("DELETE FROM hub_source_status WHERE snapshot_id = ?", [id]);
    for (const row of healthRows(snapshot)) {
      await this.client.execute(
        "INSERT INTO hub_source_status (snapshot_id, source, ok, latency_ms, error_code, error_message) VALUES (?, ?, ?, ?, ?, ?)",
        [
          row.snapshotId,
          row.source,
          row.ok ? 1 : 0,
          row.latencyMs,
          row.errorCode,
          row.errorMessage,
        ],
      );
    }
    await this.client.execute("DELETE FROM bisq_markets WHERE snapshot_id = ?", [id]);
    for (const row of marketRows(snapshot)) {
      await this.client.execute(
        "INSERT INTO bisq_markets (snapshot_id, market, quote, bid, ask, spread_bps, quote_volume, two_sided) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        [
          row.snapshotId,
          row.market,
          row.quote,
          row.bid,
          row.ask,
          row.spreadBps,
          row.quoteVolume,
          row.twoSided ? 1 : 0,
        ],
      );
    }
  }

  async latestSnapshot(): Promise<HubSnapshot | null> {
    const rows = await this.client.query<{ payload_json: string }>(
      "SELECT payload_json FROM hub_snapshots ORDER BY as_of DESC LIMIT 1",
    );
    const payload = rows[0]?.payload_json;
    return typeof payload === "string" ? (JSON.parse(payload) as HubSnapshot) : null;
  }

  async sourceHealth(limit = 500): Promise<HubSourceHealthRow[]> {
    const rows = await this.client.query<Record<string, unknown>>(
      "SELECT snapshot_id, source, ok, latency_ms, error_code, error_message FROM hub_source_status " +
        "WHERE snapshot_id = (SELECT id FROM hub_snapshots ORDER BY as_of DESC LIMIT 1) " +
        "ORDER BY source LIMIT ?",
      [Math.max(0, limit)],
    );
    return rows.map((row) => ({
      snapshotId: String(row.snapshot_id),
      source: String(row.source) as HubSourceName,
      ok: Number(row.ok) === 1,
      latencyMs: Number(row.latency_ms),
      errorCode: row.error_code === null ? null : String(row.error_code),
      errorMessage: row.error_message === null ? null : String(row.error_message),
    }));
  }

  async markets(query: HubMarketQuery = {}): Promise<HubMarketRow[]> {
    const { currency, limit } = normalizeQuery(query);
    const rows = await this.client.query<Record<string, unknown>>(
      "SELECT snapshot_id, market, quote, bid, ask, spread_bps, quote_volume, two_sided FROM bisq_markets " +
        "WHERE snapshot_id = (SELECT id FROM hub_snapshots ORDER BY as_of DESC LIMIT 1) " +
        (currency ? "AND quote = ? " : "") +
        "ORDER BY market LIMIT ?",
      currency ? [currency, limit] : [limit],
    );
    return rows.map((row) => ({
      snapshotId: String(row.snapshot_id),
      market: String(row.market),
      quote: String(row.quote),
      bid: row.bid === null ? null : Number(row.bid),
      ask: row.ask === null ? null : Number(row.ask),
      spreadBps: row.spread_bps === null ? null : Number(row.spread_bps),
      quoteVolume: row.quote_volume === null ? null : Number(row.quote_volume),
      twoSided: Number(row.two_sided) === 1,
    }));
  }
}
