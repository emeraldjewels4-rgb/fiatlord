/**
 * The standalone quote service.
 *
 * It runs without a chain: a caller asks /quote and gets the same desk answer
 * the node would give. Keeping it separate means a market maker or a front end
 * can use the rules without running a full node, and a node that does not want
 * outbound calls can leave `fiat.enabled` off and still host nothing.
 */

import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { configuredFiatVenues } from "./config.ts";
import type { FiatConfig } from "./config.ts";
import { ChainError, errorCode, errorMessage } from "./errors.ts";
import { loggerFor } from "./log.ts";
import type { Logger } from "./log.ts";
import { createQuoteService } from "./quote-service.ts";
import type { QuoteService } from "./quote-service.ts";
import { parseQuoteQuery } from "./quote-request.ts";

export interface QuoteServerOptions {
  fiat: FiatConfig;
  host?: string;
  port?: number;
  service?: QuoteService;
  log?: Logger;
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
    "x-content-type-options": "nosniff",
  });
  response.end(body);
}

function statusFor(error: unknown): number {
  return errorCode(error) === "bad_request" ? 400 : 500;
}

export async function startQuoteServer(options: QuoteServerOptions): Promise<RunningQuoteServer> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 8600;
  const log = options.log ?? loggerFor("quote");
  const service = options.service ?? createQuoteService(options.fiat);

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const url = new URL(request.url ?? "/", "http://quote.local");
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

      if (path === "/quote") {
        const parsed = parseQuoteQuery(url.searchParams);
        const outcome = await service.quote(parsed);
        if (!outcome.ok) {
          json(response, 502, { ...outcome, code: "no_quote" });
          return;
        }
        json(response, 200, outcome);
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
          },
        });
        return;
      }

      json(response, 404, { ok: false, error: "not found", path, code: "not_found" });
    } catch (error) {
      if (!(error instanceof ChainError) || error.code !== "bad_request") {
        log.warn("quote request failed", { reason: errorMessage(error), path });
      }
      json(response, statusFor(error), { ok: false, error: errorMessage(error), code: errorCode(error) });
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
      await new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
    },
  };
}
