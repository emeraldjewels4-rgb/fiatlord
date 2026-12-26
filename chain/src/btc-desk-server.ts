/**
 * Small loopback HTTP server for the NIGHTOWL BTC desk prototype.
 *
 * Routes:
 *   GET  /health
 *   POST /quote                    { nightowlAddress, nightowlUnits }
 *   GET  /orders/:orderId          order status, refreshing the read-only BTC watcher
 *   POST /orders/:orderId/payout   requires x-operator-signature HMAC
 *
 * The operator secret is read from NIGHTOWL_BTC_DESK_OPERATOR_SECRET at start.
 * There is no built-in secret and no key file. The payout function and BTC
 * watcher are injected, so this server never sends real BTC or NIGHTOWL.
 */

import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { BtcDesk, readOperatorSecret } from "./btc-desk.ts";
import type { BtcAddressProvider, BtcWatcher, PayoutNightowl } from "./btc-desk.ts";
import {
  createWatchOnlyAddressProvider,
  WATCH_ONLY_XPUB_ENV,
} from "./bitcoin-watch-only.ts";
import {
  checkWatchOnlyAddress,
  createWatchOnlySmokeClient,
} from "./bitcoin-watch-only-smoke.ts";
import type { WatchOnlySmokeClient } from "./bitcoin-watch-only-smoke.ts";
import { ChainError, errorCode, errorMessage } from "./errors.ts";

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 8610;
const MAX_BODY_BYTES = 16_384;

export interface BtcDeskServerOptions {
  host?: string;
  port?: number;
  env?: NodeJS.ProcessEnv;
  priceSatsPerNightowl: bigint;
  maxSatsPerOrder: number;
  watcher: BtcWatcher;
  payout: PayoutNightowl;
  minConfirmations?: number;
  quoteTtlMs?: number;
  now?: () => number;
  newOrderId?: () => string;
  /** Custom address provider; receives every address already in saved orders. */
  newBtcAddress?: BtcAddressProvider;
  /** Watch-only native SegWit account xpub or zpub for fresh per-order addresses. */
  watchOnlyXpub?: string;
  /** Run the read-only xpub smoke check before creating the listener. */
  smokeCheck?: boolean;
  /** Injectable smoke-check client for tests; defaults to the env Electrum client. */
  smokeClient?: WatchOnlySmokeClient;
  statePath?: string;
}

export interface RunningBtcDeskServer {
  port: number;
  desk: BtcDesk;
  stop(): Promise<void>;
}

function json(response: ServerResponse, status: number, payload: unknown): void {
  const body = Buffer.from(`${JSON.stringify(payload)}\n`, "utf8");
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(body.length),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end(body);
}

function statusFor(error: unknown): number {
  switch (errorCode(error)) {
    case "bad_request":
    case "bad_address":
    case "bad_amount":
    case "below_dust":
    case "over_limit":
    case "duplicate_order":
    case "duplicate_btc_address":
      return 400;
    case "invalid_operator_authorization":
      return 401;
    case "order_not_found":
      return 404;
    case "order_not_paid":
      return 409;
    case "payout_failed":
    case "bad_payout_receipt":
      return 502;
    default:
      return 500;
  }
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buffer.length;
    if (total > MAX_BODY_BYTES) {
      throw new ChainError(`request body exceeds ${MAX_BODY_BYTES} bytes`, "bad_request");
    }
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (text === "") {
    throw new ChainError("request body must be JSON", "bad_request");
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ChainError("request body is not valid JSON", "bad_request");
  }
}

function headerValue(request: IncomingMessage, name: string): string {
  const value = request.headers[name];
  if (Array.isArray(value)) return value.join(",");
  return value ?? "";
}

function decodeOrderId(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new ChainError("malformed order ID", "bad_request");
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function startBtcDeskServer(
  options: BtcDeskServerOptions,
): Promise<RunningBtcDeskServer> {
  const host = options.host ?? DEFAULT_HOST;
  const port = options.port ?? DEFAULT_PORT;
  const env = options.env ?? process.env;
  const operatorSecret = readOperatorSecret(env);
  const watchOnlyXpub = (options.watchOnlyXpub ?? env[WATCH_ONLY_XPUB_ENV] ?? "").trim();
  if (options.newBtcAddress !== undefined && watchOnlyXpub !== "") {
    throw new ChainError(
      "provide either newBtcAddress or watchOnlyXpub, not both",
      "bad_config",
    );
  }
  if (options.smokeCheck === true) {
    if (watchOnlyXpub === "") {
      throw new ChainError(
        "smokeCheck requires watchOnlyXpub or NIGHTOWL_BTC_DESK_BTC_XPUB",
        "bad_config",
      );
    }
    await checkWatchOnlyAddress({
      xpub: watchOnlyXpub,
      index: 0,
      client: options.smokeClient ?? createWatchOnlySmokeClient(env),
    });
  }
  const newBtcAddress =
    options.newBtcAddress ??
    (watchOnlyXpub !== "" ? createWatchOnlyAddressProvider(watchOnlyXpub) : undefined);
  const desk = new BtcDesk({
    operatorSecret,
    priceSatsPerNightowl: options.priceSatsPerNightowl,
    maxSatsPerOrder: options.maxSatsPerOrder,
    watcher: options.watcher,
    payout: options.payout,
    minConfirmations: options.minConfirmations,
    quoteTtlMs: options.quoteTtlMs,
    now: options.now,
    newOrderId: options.newOrderId,
    newBtcAddress,
    statePath: options.statePath,
  });

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    try {
      const url = new URL(request.url ?? "/", "http://btc-desk.local");
      const path = url.pathname.replace(/\/+$/, "") || "/";
      const method = request.method ?? "GET";

      if (path === "/health") {
        if (method !== "GET") {
          json(response, 405, { error: "method not allowed", code: "bad_request" });
          return;
        }
        json(response, 200, { status: "ok" });
        return;
      }

      if (path === "/") {
        if (method !== "GET") {
          json(response, 405, { error: "method not allowed", code: "bad_request" });
          return;
        }
        json(response, 200, {
          service: "nightowl-btc-desk",
          endpoints: {
            "GET /health": "Liveness.",
            "POST /quote":
              "Create a NIGHTOWL quote and BTC order from JSON { nightowlAddress, nightowlUnits }.",
            "GET /orders/:orderId": "Read order status and refresh the read-only BTC payment check.",
            "POST /orders/:orderId/payout":
              "Operator-only payout. Send x-operator-signature: HMAC-SHA256 hex of nightowl-btc-desk/payout:<orderId>.",
          },
        });
        return;
      }

      if (path === "/quote") {
        if (method !== "POST") {
          json(response, 405, { error: "method not allowed", code: "bad_request" });
          return;
        }
        const body = await readJsonBody(request);
        if (!isRecord(body)) {
          throw new ChainError("request body must be a JSON object", "bad_request");
        }
        const order = desk.createOrder({
          nightowlAddress: body.nightowlAddress as string,
          nightowlUnits: body.nightowlUnits as string | bigint,
        });
        json(response, 200, order);
        return;
      }

      const payoutMatch = /^\/orders\/([^/]+)\/payout$/.exec(path);
      if (payoutMatch) {
        if (method !== "POST") {
          json(response, 405, { error: "method not allowed", code: "bad_request" });
          return;
        }
        const orderId = decodeOrderId(payoutMatch[1]!);
        const result = await desk.payout(orderId, headerValue(request, "x-operator-signature"));
        json(response, 200, result);
        return;
      }

      const orderMatch = /^\/orders\/([^/]+)$/.exec(path);
      if (orderMatch) {
        if (method !== "GET") {
          json(response, 405, { error: "method not allowed", code: "bad_request" });
          return;
        }
        const orderId = decodeOrderId(orderMatch[1]!);
        const order = await desk.checkPayment(orderId);
        json(response, 200, order);
        return;
      }

      json(response, 404, { error: "not found", code: "not_found", path });
    } catch (error) {
      if (response.writableEnded || response.destroyed) return;
      if (error instanceof ChainError) {
        json(response, statusFor(error), {
          error: errorMessage(error),
          code: errorCode(error),
        });
        return;
      }
      json(response, 500, { error: "internal error", code: "internal_error" });
    }
  };

  const server: Server = createServer((request, response) => {
    void handle(request, response).catch(() => {
      if (!response.headersSent) {
        json(response, 500, { error: "internal error", code: "internal_error" });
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

  return {
    port: actualPort,
    desk,
    async stop(): Promise<void> {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
