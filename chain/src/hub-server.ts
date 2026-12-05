/**
 * Read-only HTTP adapter for the unified data hub.
 *
 * The adapter exposes the same snapshot the `hub` CLI command prints. It only
 * reads from the existing source clients: no request can sign, broadcast,
 * submit shares, mutate an index or touch a wallet.
 */

import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { createDataHub, HUB_SOURCE_NAMES } from "./data-hub.ts";
import type {
  DataHub,
  HubResult,
  HubSnapshot,
  HubSourceName,
  HubSourceResults,
} from "./data-hub.ts";
import { ChainError, errorMessage } from "./errors.ts";
import type { HubStore } from "./hub-store.ts";
import { loggerFor } from "./log.ts";
import type { Logger } from "./log.ts";

const DEFAULT_SNAPSHOT_CACHE_MS = 5_000;
const DEFAULT_SNAPSHOT_STALE_MS = 30_000;
const DEFAULT_SNAPSHOT_TIMEOUT_MS = 20_000;
const DEFAULT_SNAPSHOT_RETRY_COOLDOWN_MS = 1_000;
const DEFAULT_STORE_INTERVAL_MS = 15 * 60_000;
const DEFAULT_MARKETS_LIMIT = 25;
const MAX_MARKETS_LIMIT = 500;
const MARKET_CURRENCY = /^[A-Z0-9]{2,16}$/;

interface SnapshotRead {
  value: HubSnapshot;
  ageMs: number;
  stale: boolean;
}

interface SnapshotMetadata {
  ageMs: number;
  stale: boolean;
}

export type HubSourceHealth =
  | { ok: true; latencyMs: number }
  | {
      ok: false;
      latencyMs: number;
      error: { code: string; message: string };
    };

export interface HubHealthSnapshot {
  asOf: string;
  sources: Record<HubSourceName, HubSourceHealth>;
}

export interface HubServerOptions {
  /** Injectable for tests or a deployment with its own hub instance. */
  hub?: Pick<DataHub, "snapshot" | "captureSource">;
  /** Reuse one full snapshot for this many milliseconds; 0 disables cached reuse. */
  snapshotCacheMs?: number;
  /** After expiry, serve the last snapshot for at most this long if refresh fails. */
  snapshotStaleMs?: number;
  /** Abandon one full snapshot capture after this many milliseconds. */
  snapshotTimeoutMs?: number;
  /** Wait this long after a failed refresh while stale data is usable. */
  snapshotRetryCooldownMs?: number;
  /** Optional projection store for successful full captures. */
  store?: HubStore;
  /**
   * Minimum time between store writes. The HTTP cache refreshes every few
   * seconds, so persisting every capture would grow D1/MySQL for no benefit.
   * Defaults to fifteen minutes; 0 persists every successful capture.
   */
  storeIntervalMs?: number;
  host?: string;
  port?: number;
  env?: NodeJS.ProcessEnv;
  feeBlocks?: number;
  bisqLimit?: number;
  log?: Logger;
}

export interface RunningHubServer {
  port: number;
  stop(): Promise<void>;
}

function json(
  response: ServerResponse,
  status: number,
  payload: unknown,
  headers: Readonly<Record<string, string>> = {},
): void {
  const body = Buffer.from(`${JSON.stringify(payload)}\n`, "utf8");
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(body.length),
    "cache-control": "no-store",
    "access-control-allow-origin": "*",
    "access-control-expose-headers": "x-request-id, x-hub-snapshot-age-ms, x-hub-snapshot-stale",
    "x-content-type-options": "nosniff",
    ...headers,
  });
  response.end(body);
}

function snapshotHeaders(metadata: SnapshotMetadata): Record<string, string> {
  return {
    "x-hub-snapshot-age-ms": String(metadata.ageMs),
    "x-hub-snapshot-stale": metadata.stale ? "true" : "false",
  };
}

function isHubSourceName(value: string): value is HubSourceName {
  return (HUB_SOURCE_NAMES as readonly string[]).includes(value);
}

function healthOf(result: HubResult<unknown>): HubSourceHealth {
  if (result.ok) {
    return { ok: true, latencyMs: result.latencyMs };
  }
  return {
    ok: false,
    latencyMs: result.latencyMs,
    error: result.error,
  };
}

function healthSnapshot(snapshot: HubSnapshot): HubHealthSnapshot {
  const sources = Object.fromEntries(
    HUB_SOURCE_NAMES.map((name) => [name, healthOf(snapshot.sources[name])]),
  ) as Record<HubSourceName, HubSourceHealth>;
  return { asOf: snapshot.asOf, sources };
}

function decodeSource(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

export async function startHubServer(
  options: HubServerOptions = {},
): Promise<RunningHubServer> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 8700;
  const log = options.log ?? loggerFor("hub-server");
  const snapshotCacheMs = options.snapshotCacheMs ?? DEFAULT_SNAPSHOT_CACHE_MS;
  const snapshotStaleMs = Math.max(0, options.snapshotStaleMs ?? DEFAULT_SNAPSHOT_STALE_MS);
  const snapshotTimeoutMs = options.snapshotTimeoutMs ?? DEFAULT_SNAPSHOT_TIMEOUT_MS;
  const snapshotRetryCooldownMs = Math.max(
    0,
    options.snapshotRetryCooldownMs ?? DEFAULT_SNAPSHOT_RETRY_COOLDOWN_MS,
  );
  const requestedStoreInterval = options.storeIntervalMs ?? DEFAULT_STORE_INTERVAL_MS;
  if (!Number.isFinite(snapshotTimeoutMs) || snapshotTimeoutMs <= 0) {
    throw new ChainError("snapshotTimeoutMs must be a positive number", "bad_flag");
  }
  if (!Number.isFinite(snapshotRetryCooldownMs)) {
    throw new ChainError("snapshotRetryCooldownMs must be a non-negative number", "bad_flag");
  }
  if (!Number.isFinite(requestedStoreInterval) || requestedStoreInterval < 0) {
    throw new ChainError("storeIntervalMs must be a non-negative number", "bad_flag");
  }
  const storeIntervalMs = requestedStoreInterval;
  const hub =
    options.hub ??
    createDataHub(options.env ?? process.env, {
      feeBlocks: options.feeBlocks,
      bisqLimit: options.bisqLimit,
    });
  let cachedSnapshot: { capturedAt: number; expiresAt: number; value: HubSnapshot } | undefined;
  let pendingSnapshot: Promise<SnapshotRead> | undefined;
  let refreshCooldownUntil = 0;
  let lastPersistedAt = 0;

  // Persistence is an optional projection, never a reason to fail a read. A
  // failed write is logged and retried on the next successful capture instead
  // of holding the snapshot back or advancing the interval as if it worked.
  const persistSnapshot = async (value: HubSnapshot, capturedAt: number): Promise<void> => {
    const store = options.store;
    if (!store) return;
    if (storeIntervalMs > 0 && lastPersistedAt > 0 && capturedAt - lastPersistedAt < storeIntervalMs) {
      return;
    }
    lastPersistedAt = capturedAt;
    try {
      await store.saveSnapshot(value);
    } catch (error) {
      lastPersistedAt = 0;
      log.warn("hub snapshot persistence failed", { reason: errorMessage(error) });
    }
  };

  const staleRead = (now: number): SnapshotRead | undefined => {
    if (!cachedSnapshot || snapshotCacheMs <= 0 || snapshotStaleMs <= 0) return undefined;
    const ageMs = now - cachedSnapshot.capturedAt;
    if (ageMs > snapshotCacheMs + snapshotStaleMs) return undefined;
    return { value: cachedSnapshot.value, ageMs, stale: true };
  };

  const readSnapshot = (): Promise<SnapshotRead> => {
    const now = Date.now();
    if (cachedSnapshot && cachedSnapshot.expiresAt > now) {
      return Promise.resolve({
        value: cachedSnapshot.value,
        ageMs: now - cachedSnapshot.capturedAt,
        stale: false,
      });
    }
    if (refreshCooldownUntil > now) {
      const stale = staleRead(now);
      if (stale) return Promise.resolve(stale);
    }
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cancellation = new AbortController();
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        const error = new ChainError(
          `hub snapshot capture timed out after ${snapshotTimeoutMs} ms`,
          "hub_snapshot_timeout",
        );
        cancellation.abort(error);
        reject(error);
      }, snapshotTimeoutMs);
    });
    const capture = Promise.resolve()
      .then(() => hub.snapshot(cancellation.signal))
      .then(async (value) => {
        if (!timedOut) {
          const capturedAt = Date.now();
          cachedSnapshot = { capturedAt, expiresAt: capturedAt + snapshotCacheMs, value };
          refreshCooldownUntil = 0;
          await persistSnapshot(value, capturedAt);
        }
        return { value, ageMs: 0, stale: false };
      });
    pendingSnapshot = Promise.race([capture, timeout])
      .catch((error: unknown) => {
        const failedAt = Date.now();
        const stale = staleRead(failedAt);
        if (stale) {
          refreshCooldownUntil = failedAt + snapshotRetryCooldownMs;
          log.warn("hub snapshot refresh failed; serving stale snapshot", {
            ageMs: stale.ageMs,
            reason: errorMessage(error),
          });
          return stale;
        }
        throw error;
      })
      .finally(() => {
        if (timer !== undefined) clearTimeout(timer);
        pendingSnapshot = undefined;
      });
    return pendingSnapshot;
  };

  const readSource = async <T extends HubSourceName>(
    source: T,
    fresh: boolean,
  ): Promise<{ asOf: string; result: HubSourceResults[T]; ageMs: number; stale: boolean }> => {
    if (fresh) {
      const captured = await hub.captureSource(source);
      return { ...captured, ageMs: 0, stale: false };
    }
    const read = await readSnapshot();
    return {
      asOf: read.value.asOf,
      result: read.value.sources[source],
      ageMs: read.ageMs,
      stale: read.stale,
    };
  };

  const handle = async (
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> => {
    const requestId = randomUUID();
    response.setHeader("x-request-id", requestId);

    let url: URL;
    try {
      url = new URL(request.url ?? "/", "http://hub.local");
    } catch {
      json(response, 400, {
        error: "request target is not a valid URL",
        code: "bad_request",
      });
      return;
    }
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const method = request.method ?? "GET";
    const fresh = url.searchParams.get("fresh") === "1";

    if (method === "OPTIONS") {
      response.writeHead(204, {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, OPTIONS",
        "access-control-allow-headers": "content-type",
      });
      response.end();
      return;
    }

    try {
      if (method !== "GET") {
        json(response, 405, {
          error: "method not allowed",
          code: "bad_request",
        });
        return;
      }

      if (path === "/health") {
        json(response, 200, { status: "ok" });
        return;
      }

      if (path === "/") {
        json(response, 200, {
          service: "unified-data-hub",
          endpoints: {
            "GET /api/hub": "Full read-only HubSnapshot.",
            "GET /api/hub/health": "Per-source health without source data.",
            "GET /api/hub/markets": "Bisq markets from the cached snapshot; optional currency and limit.",
            "GET /api/hub/health/:source":
              "Health for one source from the cached snapshot; ?fresh=1 captures it live.",
            "GET /api/hub/sources/:source":
              "One source result from the cached snapshot; ?fresh=1 captures it live.",
            "GET /health": "Liveness.",
          },
        });
        return;
      }

      if (path === "/api/hub") {
        const read = await readSnapshot();
        json(response, 200, read.value, snapshotHeaders(read));
        return;
      }

      if (path === "/api/hub/health") {
        const read = await readSnapshot();
        json(response, 200, healthSnapshot(read.value), snapshotHeaders(read));
        return;
      }

      if (path === "/api/hub/markets") {
        const rawCurrency = url.searchParams.get("currency");
        const currency = rawCurrency === null ? null : rawCurrency.trim().toUpperCase();
        if (currency !== null && !MARKET_CURRENCY.test(currency)) {
          json(response, 400, {
            error: "currency must be a 2-16 character code",
            code: "bad_request",
          });
          return;
        }
        const rawLimit = url.searchParams.get("limit");
        const limit = rawLimit === null ? DEFAULT_MARKETS_LIMIT : Number(rawLimit);
        if (
          (rawLimit !== null && !/^\d+$/.test(rawLimit)) ||
          !Number.isInteger(limit) ||
          limit < 1 ||
          limit > MAX_MARKETS_LIMIT
        ) {
          json(response, 400, {
            error: `limit must be an integer from 1 to ${MAX_MARKETS_LIMIT}`,
            code: "bad_request",
          });
          return;
        }
        const read = await readSnapshot();
        const bisq = read.value.sources.bisq;
        if (!bisq.ok) {
          json(
            response,
            200,
            {
              asOf: read.value.asOf,
              currency,
              limit,
              markets: [],
              source: { ok: false, error: bisq.error, latencyMs: bisq.latencyMs },
            },
            snapshotHeaders(read),
          );
          return;
        }
        const markets = bisq.data
          .filter((market) => currency === null || market.quote.symbol.toUpperCase() === currency)
          .slice(0, limit)
          .map((market) => ({
            market: market.market,
            name: market.name,
            quote: market.quote.symbol.toUpperCase(),
            last: market.last,
            bid: market.bid,
            ask: market.ask,
            spreadBps: market.spreadBps,
            quoteVolume: market.quoteVolume,
            twoSided: market.twoSided,
          }));
        json(
          response,
          200,
          {
            asOf: read.value.asOf,
            currency,
            limit,
            markets,
            source: { ok: true, latencyMs: bisq.latencyMs },
          },
          snapshotHeaders(read),
        );
        return;
      }

      const healthMatch = /^\/api\/hub\/health\/([^/]+)$/.exec(path);
      if (healthMatch) {
        const source = decodeSource(healthMatch[1]!);
        if (source === null) {
          json(response, 400, {
            error: "malformed source name",
            code: "bad_request",
          });
          return;
        }
        if (!isHubSourceName(source)) {
          json(response, 404, {
            error: "unknown hub source",
            code: "not_found",
            source,
          });
          return;
        }
        const read = await readSource(source, fresh);
        json(
          response,
          200,
          {
            asOf: read.asOf,
            source,
            ...healthOf(read.result),
          },
          snapshotHeaders(read),
        );
        return;
      }

      const sourceMatch = /^\/api\/hub\/sources\/([^/]+)$/.exec(path);
      if (sourceMatch) {
        const source = decodeSource(sourceMatch[1]!);
        if (source === null) {
          json(response, 400, {
            error: "malformed source name",
            code: "bad_request",
          });
          return;
        }
        if (!isHubSourceName(source)) {
          json(response, 404, {
            error: "unknown hub source",
            code: "not_found",
            source,
          });
          return;
        }
        const read = await readSource(source, fresh);
        json(response, 200, read.result, snapshotHeaders(read));
        return;
      }

      json(response, 404, {
        error: "not found",
        path,
        code: "not_found",
      });
    } catch (error) {
      if (response.writableEnded || response.destroyed) return;
      log.warn("hub request failed", {
        requestId,
        path,
        reason: errorMessage(error),
      });
      json(response, 500, {
        error: "internal error",
        code: "internal_error",
      });
    }
  };

  const server: Server = createServer((request, response) => {
    void handle(request, response).catch((error: unknown) => {
      log.error("unhandled hub error", { reason: errorMessage(error) });
      if (!response.headersSent) {
        json(response, 500, {
          error: "internal error",
          code: "internal_error",
        });
      } else {
        response.destroy();
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });

  const address = server.address();
  const actualPort = typeof address === "object" && address ? address.port : port;
  log.info("hub server listening", { host, port: actualPort });

  return {
    port: actualPort,
    async stop(): Promise<void> {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
