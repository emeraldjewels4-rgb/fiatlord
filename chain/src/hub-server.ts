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
import { errorMessage } from "./errors.ts";
import { loggerFor } from "./log.ts";
import type { Logger } from "./log.ts";

const DEFAULT_SNAPSHOT_CACHE_MS = 5_000;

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

function json(response: ServerResponse, status: number, payload: unknown): void {
  const body = Buffer.from(`${JSON.stringify(payload)}\n`, "utf8");
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(body.length),
    "cache-control": "no-store",
    "access-control-allow-origin": "*",
    "access-control-expose-headers": "x-request-id",
    "x-content-type-options": "nosniff",
  });
  response.end(body);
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
  const hub =
    options.hub ??
    createDataHub(options.env ?? process.env, {
      feeBlocks: options.feeBlocks,
      bisqLimit: options.bisqLimit,
    });
  let cachedSnapshot: { expiresAt: number; value: HubSnapshot } | undefined;
  let pendingSnapshot: Promise<HubSnapshot> | undefined;

  const readSnapshot = (): Promise<HubSnapshot> => {
    if (cachedSnapshot && cachedSnapshot.expiresAt > Date.now()) {
      return Promise.resolve(cachedSnapshot.value);
    }
    pendingSnapshot ??= hub
      .snapshot()
      .then((value) => {
        cachedSnapshot = { expiresAt: Date.now() + snapshotCacheMs, value };
        return value;
      })
      .finally(() => {
        pendingSnapshot = undefined;
      });
    return pendingSnapshot;
  };

  const readSource = async <T extends HubSourceName>(
    source: T,
    fresh: boolean,
  ): Promise<{ asOf: string; result: HubSourceResults[T] }> => {
    if (fresh) return hub.captureSource(source);
    const snapshot = await readSnapshot();
    return { asOf: snapshot.asOf, result: snapshot.sources[source] };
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
        json(response, 200, await readSnapshot());
        return;
      }

      if (path === "/api/hub/health") {
        json(response, 200, healthSnapshot(await readSnapshot()));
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
        const { asOf, result } = await readSource(source, fresh);
        json(response, 200, {
          asOf,
          source,
          ...healthOf(result),
        });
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
        const { result } = await readSource(source, fresh);
        json(response, 200, result);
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
