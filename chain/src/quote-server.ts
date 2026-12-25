/**
 * The standalone quote service.
 *
 * It runs without a chain: a caller asks /quote and gets the same desk answer
 * the node would give. Keeping it separate means a market maker or a front end
 * can use the rules without running a full node, and a node that does not want
 * outbound calls can leave `fiat.enabled` off and still host nothing.
 */

import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { clientIp } from "./client-ip.ts";
import { configuredFiatVenues } from "./config.ts";
import type { FiatConfig, FeesConfig } from "./config.ts";
import { ChainError, errorCode, errorMessage } from "./errors.ts";
import { loggerFor } from "./log.ts";
import type { Logger } from "./log.ts";
import { QuoteGuard } from "./quote-guard.ts";
import { createSharedRateLimiter } from "./rate-limit-store.ts";
import { QuoteMetrics } from "./quote-metrics.ts";
import { quoteHttpResponse } from "./quote-http.ts";
import { createQuoteService } from "./quote-service.ts";
import type { QuoteService } from "./quote-service.ts";
import { parseQuoteQuery } from "./quote-request.ts";

export interface QuoteServerOptions {
  fiat: FiatConfig;
  fees?: FeesConfig;
  host?: string;
  port?: number;
  service?: QuoteService;
  guard?: QuoteGuard;
  metrics?: QuoteMetrics;
  log?: Logger;
  statePath?: string;
}

export interface RunningQuoteServer {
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
    "access-control-expose-headers": "x-request-id, retry-after, x-ratelimit-limit, x-ratelimit-remaining, x-ratelimit-reset",
    "x-content-type-options": "nosniff",
  });
  response.end(body);
}

function statusFor(error: unknown): number {
  const code = errorCode(error);
  if (code === "bad_request") return 400;
  if (code === "rate_limited") return 429;
  if (code === "timeout") return 504;
  return 500;
}

let lastRateLimitAlertAt = 0;

async function maybeAlertRateLimit(webhook: string | undefined, client: string, reason: string): Promise<void> {
  if (!webhook) return;
  const now = Date.now();
  if (now - lastRateLimitAlertAt < 300_000) return;
  lastRateLimitAlertAt = now;
  try {
    await fetch(webhook, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        text: `Quote server rate limit: client ${client} was limited (${reason})`,
        client,
        reason,
        at: new Date(now).toISOString(),
      }),
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    /* alerts must never break a request */
  }
}

export async function startQuoteServer(options: QuoteServerOptions): Promise<RunningQuoteServer> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 8600;
  const log = options.log ?? loggerFor("quote");
  const metrics = options.metrics ?? new QuoteMetrics();
  const service =
    options.service ?? createQuoteService(options.fiat, { log, metrics, fees: options.fees });
  const guard =
    options.guard ?? new QuoteGuard({
      maxRequestsPerWindow: options.fiat.rateLimitPerMinute,
      maxConcurrent: options.fiat.maxConcurrentQuotes,
      requestTimeoutMs: options.fiat.requestTimeoutMs,
      maxUrlLength: options.fiat.maxUrlLength,
      statePath: options.statePath,
      shared: createSharedRateLimiter("quote", log) ?? undefined,
      log,
    });

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const requestId = randomUUID();
    response.setHeader("x-request-id", requestId);
    try {
      guard.checkUrlLength(request.url);
    } catch (error) {
      json(response, statusFor(error), {
        ok: false,
        error: errorMessage(error),
        code: errorCode(error),
      });
      return;
    }
    let url: URL;
    try {
      url = new URL(request.url ?? "/", "http://quote.local");
    } catch {
      json(response, 400, {
        ok: false,
        error: "request target is not a valid URL",
        code: "bad_request",
      });
      return;
    }
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const method = request.method ?? "GET";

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
      if (method !== "GET" && method !== "HEAD") {
        json(response, 405, { ok: false, error: "method not allowed", code: "bad_request" });
        return;
      }

      if (path === "/health") {
        json(response, 200, { status: "ok" });
        return;
      }

      if (path === "/metrics") {
        json(response, 200, metrics.snapshot());
        return;
      }

      if (path === "/quote") {
        const started = Date.now();
        const controller = new AbortController();
        response.on("close", () => {
          if (!response.writableEnded) controller.abort();
        });
        // Parse inside the guard so a malformed request still spends a rate
        // slot and cannot bypass the public admission limits.
        const ip = clientIp(request);
        const outcome = await guard.run(
          ip,
          (signal) => service.quote(parseQuoteQuery(url.searchParams), { signal }),
          controller.signal,
        );
        const mapped = quoteHttpResponse(outcome);
        metrics.record(outcome.ok ? "http_quote_ok" : "http_quote_failure");
        metrics.observe("http_quote_ms", Date.now() - started);
        const rateLimit = await guard.rateLimitStatus(ip);
        response.setHeader("x-ratelimit-limit", String(rateLimit.limit));
        response.setHeader("x-ratelimit-remaining", String(rateLimit.remaining));
        response.setHeader("x-ratelimit-reset", String(rateLimit.reset));
        log.info("quote answered", {
          requestId,
          status: mapped.status,
          durationMs: Date.now() - started,
          ok: outcome.ok,
          quotes: outcome.ok ? outcome.quotes.length : 0,
          source: outcome.ok ? outcome.best.source : null,
          fxBridge: outcome.ok ? outcome.best.fxBridge ?? null : null,
          warnings: outcome.warnings,
          reasons: outcome.ok ? [] : outcome.reasons,
        });
        json(response, mapped.status, mapped.body);
        return;
      }

      if (path === "/") {
        json(response, 200, {
          service: "fiat-quotes",
          base: options.fiat.base,
          venues: configuredFiatVenues(options.fiat).map((venue) => venue.name),
          spreadBps: options.fiat.spreadBps,
          maxAgeMs: options.fiat.maxAgeMs,
          endpoints: {
            "GET /quote": "from, to, amount, fromChain, toChain, fromToken, toToken, fromDecimals, toDecimals, fromAddress, toAddress, slippage",
            "GET /health": "liveness",
            "GET /metrics": "process-lifetime quote, cache and feed counters",
          },
        });
        return;
      }

      json(response, 404, { ok: false, error: "not found", path, code: "not_found" });
    } catch (error) {
      if (response.writableEnded || response.destroyed) return;
      metrics.record("http_error");
      if (!(error instanceof ChainError) || error.code !== "bad_request") {
        log.warn("quote request failed", { requestId, reason: errorMessage(error), path });
      }
      const status = statusFor(error);
      if (status === 429) {
        response.setHeader("retry-after", "60");
        const ip = clientIp(request);
        const rateLimit = await guard.rateLimitStatus(ip);
        response.setHeader("x-ratelimit-limit", String(rateLimit.limit));
        response.setHeader("x-ratelimit-remaining", "0");
        response.setHeader("x-ratelimit-reset", String(rateLimit.reset));
        metrics.record("rate_limited");
        void maybeAlertRateLimit(process.env.ALERT_WEBHOOK_URL, ip, errorMessage(error));
      }
      json(response, status, { ok: false, error: errorMessage(error), code: errorCode(error) });
    }
  };

  const server: Server = createServer((request, response) => {
    void handle(request, response).catch((error: unknown) => {
      log.error("unhandled quote error", { reason: errorMessage(error) });
      if (!response.headersSent) {
        json(response, 500, { ok: false, error: "internal error", code: "internal_error" });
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
  log.info("quote server listening", { host, port: actualPort, base: options.fiat.base });

  return {
    port: actualPort,
    async stop(): Promise<void> {
      guard.close();
      // Terminate idle and in-flight sockets before waiting for close; the
      // other order can leave a keep-alive client holding shutdown open.
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
