import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { defaultConfig } from "../src/config.ts";
import { startNode } from "../src/node.ts";
import type { QuoteOutcome, QuoteRequest, QuoteService } from "../src/quote-service.ts";
import { QuoteGuard } from "../src/quote-guard.ts";
import { QuoteMetrics } from "../src/quote-metrics.ts";
import { startQuoteServer } from "../src/quote-server.ts";
import { parseQuoteQuery } from "../src/quote-request.ts";
import { removeDir, silentLogger, tempDir, testConfig, waitFor } from "./helpers.ts";

const SUCCESS: QuoteOutcome = {
  ok: true,
  best: {
    source: "coinspot",
    venue: "coinspot",
    executable: false,
    amountIn: "100000000",
    amountOut: "8955000",
    amountOutMin: "8955000",
    amountInHuman: 1,
    amountOutHuman: 89_550,
    valueInAud: 90_000,
    valueOutAud: 89_550,
    valueInBasis: "coinspot",
    valueOutBasis: "aud",
    expiresAt: 120_001,
    rate: 89_550,
    feeUsd: 0,
    feesIncluded: false,
    durationSec: 0,
    asOf: 1,
    transactionRequest: null,
    note: "exchange reference",
  },
  bestExecutable: null,
  quotes: [],
  priceSources: ["coinspot"],
  warnings: [],
  rules: { base: "AUD", spreadBps: 50, maxAgeMs: 120_000 },
  asOf: 1,
  expiresAt: 120_001,
};

function stubService(outcome: QuoteOutcome, capture?: (request: QuoteRequest) => void): QuoteService {
  return {
    async quote(request: QuoteRequest): Promise<QuoteOutcome> {
      capture?.(request);
      return outcome;
    },
  } as unknown as QuoteService;
}

test("the fiat endpoint is off unless the node enables it", async () => {
  const config = await testConfig();
  const node = await startNode({ config, nodeId: "1111111111111111", log: silentLogger });
  try {
    const response = await fetch(
      `http://127.0.0.1:${node.ports.rpc}/api/fiat/quote?from=BTC&to=AUD&amount=100000000&fromDecimals=8&toDecimals=2`,
    );
    assert.equal(response.status, 503);
    const body = (await response.json()) as { code?: string };
    assert.equal(body.code, "fiat_disabled");
    const stats = await fetch(`http://127.0.0.1:${node.ports.rpc}/api/fiat/metrics`);
    assert.equal(stats.status, 503);
  } finally {
    await node.stop();
  }
});

test("the fiat endpoint answers through the injected service", async () => {
  const config = await testConfig({
    fiat: { ...defaultConfig().fiat, enabled: true },
  });
  const captured: { request: QuoteRequest | null } = { request: null };
  const node = await startNode({
    config,
    nodeId: "2222222222222222",
    log: silentLogger,
    quoteService: stubService(SUCCESS, (request) => {
      captured.request = request;
    }),
  });

  try {
    const response = await fetch(
      `http://127.0.0.1:${node.ports.rpc}/api/fiat/quote?from=BTC&to=AUD&amount=100000000&fromDecimals=8&toDecimals=2`,
    );
    assert.equal(response.status, 200);
    assert.match(response.headers.get("x-request-id") ?? "", /^[0-9a-f-]{36}$/);
    const body = (await response.json()) as { ok?: boolean; best?: { amountOut?: string } };
    assert.equal(body.ok, true);
    assert.equal(body.best?.amountOut, "8955000");
    const seen = captured.request;
    assert.ok(seen);
    assert.equal(seen.from.symbol, "BTC");
    assert.equal(seen.from.chain, "fiat");
    assert.equal(seen.from.decimals, 8);
    assert.equal(seen.to.symbol, "AUD");
    assert.equal(seen.to.decimals, 2);
    assert.equal(seen.amount, 100_000_000n);
    const stats = await fetch(`http://127.0.0.1:${node.ports.rpc}/api/fiat/metrics`);
    assert.equal(stats.status, 200);
    const snapshot = (await stats.json()) as { counts?: Record<string, number> };
    assert.equal(snapshot.counts?.http_quote_ok, 1);
  } finally {
    await node.stop();
  }
});

test("a malformed quote request is rejected before the service is called", async () => {
  const config = await testConfig({
    fiat: { ...defaultConfig().fiat, enabled: true },
  });
  let called = false;
  const node = await startNode({
    config,
    nodeId: "3333333333333333",
    log: silentLogger,
    quoteService: stubService(SUCCESS, () => {
      called = true;
    }),
  });

  try {
    const response = await fetch(
      `http://127.0.0.1:${node.ports.rpc}/api/fiat/quote?from=BTC&to=AUD&amount=1.5&fromDecimals=8&toDecimals=2`,
    );
    assert.equal(response.status, 400);
    assert.equal(called, false);
  } finally {
    await node.stop();
  }
});

test("no quote is a 502 with the reasons", async () => {
  const config = await testConfig({
    fiat: { ...defaultConfig().fiat, enabled: true },
  });
  const failure: QuoteOutcome = {
    ok: false,
    error: "no reliable quote is available",
    reasons: ["aggregator: no route", "prices: feed down"],
    warnings: [],
    rules: { base: "AUD", spreadBps: 50, maxAgeMs: 120_000 },
    asOf: 1,
  };
  const node = await startNode({
    config,
    nodeId: "4444444444444444",
    log: silentLogger,
    quoteService: stubService(failure),
  });

  try {
    const response = await fetch(
      `http://127.0.0.1:${node.ports.rpc}/api/fiat/quote?from=BTC&to=AUD&amount=100000000&fromDecimals=8&toDecimals=2`,
    );
    assert.equal(response.status, 502);
    const body = (await response.json()) as { code?: string; reasons?: string[] };
    assert.equal(body.code, "no_quote");
    assert.deepEqual(body.reasons, ["aggregator: no route", "prices: feed down"]);
  } finally {
    await node.stop();
  }
});

test("the standalone server answers /quote, /health and /metrics", async () => {
  const fiat = { ...defaultConfig().fiat, enabled: true };
  const metrics = new QuoteMetrics();
  const server = await startQuoteServer({
    fiat,
    port: 0,
    service: stubService(SUCCESS),
    metrics,
  });

  try {
    const quote = await fetch(
      `http://127.0.0.1:${server.port}/quote?from=BTC&to=AUD&amount=100000000&fromDecimals=8&toDecimals=2`,
    );
    assert.equal(quote.status, 200);
    assert.match(quote.headers.get("x-request-id") ?? "", /^[0-9a-f-]{36}$/);
    assert.equal(((await quote.json()) as { ok?: boolean }).ok, true);

    const health = await fetch(`http://127.0.0.1:${server.port}/health`);
    assert.equal(health.status, 200);
    const stats = await fetch(`http://127.0.0.1:${server.port}/metrics`);
    assert.equal(stats.status, 200);
    const snapshot = (await stats.json()) as {
      counts?: Record<string, number>;
      timings?: Record<string, { count: number }>;
    };
    assert.equal(snapshot.counts?.http_quote_ok, 1);
    assert.equal(snapshot.timings?.http_quote_ms?.count, 1);

    const missing = await fetch(`http://127.0.0.1:${server.port}/nope`);
    assert.equal(missing.status, 404);

    const bad = await fetch(`http://127.0.0.1:${server.port}/quote?from=BTC`);
    assert.equal(bad.status, 400);

    const unknown = await fetch(
      `http://127.0.0.1:${server.port}/quote?from=BTC&to=AUD&amount=1&fromDecimals=8&typo=1`,
    );
    assert.equal(unknown.status, 400);
    assert.match(((await unknown.json()) as { error?: string }).error ?? "", /unknown query parameter/);

    const duplicate = await fetch(
      `http://127.0.0.1:${server.port}/quote?from=BTC&from=ETH&to=AUD&amount=1&fromDecimals=8`,
    );
    assert.equal(duplicate.status, 400);
    assert.match(((await duplicate.json()) as { error?: string }).error ?? "", /must appear once/);
  } finally {
    await server.stop();
  }
});

test("the node and standalone endpoints answer the same quote body", async () => {
  const fiat = { ...defaultConfig().fiat, enabled: true };
  const config = await testConfig({ fiat });
  const node = await startNode({
    config,
    nodeId: "5555555555555555",
    log: silentLogger,
    quoteService: stubService(SUCCESS),
  });
  const standalone = await startQuoteServer({
    fiat,
    port: 0,
    service: stubService(SUCCESS),
  });
  const query = "from=BTC&to=AUD&amount=100000000&fromDecimals=8&toDecimals=2";

  try {
    const live = await fetch(`http://127.0.0.1:${node.ports.rpc}/api/fiat/quote?${query}`);
    const desk = await fetch(`http://127.0.0.1:${standalone.port}/quote?${query}`);
    assert.equal(live.status, desk.status);
    assert.equal(live.headers.get("cache-control"), "no-store");
    assert.equal(desk.headers.get("cache-control"), "no-store");
    assert.deepEqual(await live.json(), await desk.json());
  } finally {
    await standalone.stop();
    await node.stop();
  }
});

test("the standalone server applies its guard before the service", async () => {
  const fiat = { ...defaultConfig().fiat, enabled: true };
  const server = await startQuoteServer({
    fiat,
    port: 0,
    service: stubService(SUCCESS),
    guard: new QuoteGuard({ maxRequestsPerWindow: 1, windowMs: 60_000 }),
  });

  try {
    const first = await fetch(
      `http://127.0.0.1:${server.port}/quote?from=BTC&to=AUD&amount=100000000&fromDecimals=8`,
    );
    assert.equal(first.status, 200);
    assert.equal(first.headers.get("x-ratelimit-limit"), "1");
    assert.equal(first.headers.get("x-ratelimit-remaining"), "0");
    assert.match(first.headers.get("x-ratelimit-reset") ?? "", /^\d+$/);
    const second = await fetch(
      `http://127.0.0.1:${server.port}/quote?from=BTC&to=AUD&amount=100000000&fromDecimals=8`,
    );
    assert.equal(second.status, 429);
    assert.equal(((await second.json()) as { code?: string }).code, "rate_limited");
    assert.equal(second.headers.get("retry-after"), "60");
    assert.equal(second.headers.get("x-ratelimit-limit"), "1");
    assert.equal(second.headers.get("x-ratelimit-remaining"), "0");
    assert.match(second.headers.get("x-ratelimit-reset") ?? "", /^\d+$/);
    assert.match(
      second.headers.get("access-control-expose-headers") ?? "",
      /x-ratelimit-limit/,
    );
  } finally {
    await server.stop();
  }
});

test("the standalone server persists guard buckets and alerts on a 429", async () => {
  const dir = await tempDir();
  const statePath = join(dir, "quote-guard-state.json");
  const alerts: Array<{ client?: string; text?: string }> = [];
  const hook = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      try {
        alerts.push(JSON.parse(body) as { client?: string; text?: string });
      } catch {
        // Ignore a malformed alert body.
      }
      response.writeHead(200).end("ok");
    });
  });
  await new Promise<void>((resolve) => hook.listen(0, "127.0.0.1", resolve));
  const hookPort = (hook.address() as AddressInfo).port;
  const previous = process.env.ALERT_WEBHOOK_URL;
  process.env.ALERT_WEBHOOK_URL = `http://127.0.0.1:${hookPort}/hook`;
  const fiat = { ...defaultConfig().fiat, enabled: true };
  const query = "/quote?from=BTC&to=AUD&amount=100000000&fromDecimals=8";
  const first = await startQuoteServer({
    fiat,
    port: 0,
    service: stubService(SUCCESS),
    guard: new QuoteGuard({ maxRequestsPerWindow: 1, windowMs: 60_000, statePath }),
  });
  let second: Awaited<ReturnType<typeof startQuoteServer>> | null = null;
  try {
    const id = { "x-forwarded-for": "198.51.100.55" };
    const ok = await fetch(`http://127.0.0.1:${first.port}${query}`, { headers: id });
    assert.equal(ok.status, 200);
    const limited = await fetch(`http://127.0.0.1:${first.port}${query}`, { headers: id });
    assert.equal(limited.status, 429);
    await waitFor(() => alerts.length > 0, "rate-limit alert webhook");
    assert.equal(alerts[0]?.client, "198.51.100.55");
    assert.match(alerts[0]?.text ?? "", /rate limit/);
    await first.stop();

    // The saved bucket keeps the client limited after a restart, and the
    // five-minute cooldown suppresses a second alert.
    second = await startQuoteServer({
      fiat,
      port: 0,
      service: stubService(SUCCESS),
      guard: new QuoteGuard({ maxRequestsPerWindow: 1, windowMs: 60_000, statePath }),
    });
    const afterRestart = await fetch(`http://127.0.0.1:${second.port}${query}`, { headers: id });
    assert.equal(afterRestart.status, 429);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(alerts.length, 1);
  } finally {
    await second?.stop();
    await first.stop();
    if (previous === undefined) delete process.env.ALERT_WEBHOOK_URL;
    else process.env.ALERT_WEBHOOK_URL = previous;
    hook.closeAllConnections();
    await new Promise<void>((resolve) => hook.close(() => resolve()));
    await removeDir(dir);
  }
});

test("the query parser defaults AUD to the fiat book and two decimals", () => {
  const request = parseQuoteQuery(
    new URLSearchParams("from=BTC&to=AUD&amount=100000000&fromDecimals=8"),
  );
  assert.equal(request.from.chain, "fiat");
  assert.equal(request.to.chain, "fiat");
  assert.equal(request.to.decimals, 2);
  assert.equal(request.amount, 100_000_000n);

  const tokenPair = parseQuoteQuery(
    new URLSearchParams("from=USDC&to=ETH&amount=1000000&fromDecimals=6&toDecimals=18"),
  );
  assert.equal(tokenPair.from.chain, "fiat");
  assert.equal(tokenPair.to.chain, "fiat");

  assert.throws(
    () => parseQuoteQuery(new URLSearchParams("from=USDC&to=ETH&amount=1")),
    /fromDecimals is required for a fiat quote/,
  );
  assert.throws(
    () => parseQuoteQuery(new URLSearchParams("from=BTC&to=AUD&amount=1&fromDecimals=8&slippage=2")),
    /slippage/,
  );
});
