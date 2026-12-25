import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultConfig } from "../src/config.ts";
import { startNode } from "../src/node.ts";
import { QuoteGuard } from "../src/quote-guard.ts";
import { startQuoteServer } from "../src/quote-server.ts";
import type { QuoteService } from "../src/quote-service.ts";
import { RedisRateLimitBackend } from "../src/rate-limit-store.ts";
import { RedisClient } from "../src/redis-client.ts";
import { FakeRedis } from "./fake-redis.ts";
import { silentLogger, testConfig } from "./helpers.ts";

const refusingService = {
  quote: async () => {
    throw new Error("quote service must not run for an invalid query");
  },
} as unknown as QuoteService;

test("RedisClient authenticates and selects the database from the URL", async () => {
  const redis = new FakeRedis({ username: "loveriver", password: "s3cret", requiredDb: 2 });
  await redis.start();
  const client = new RedisClient(redis.url({ username: "loveriver", password: "s3cret", db: 2 }));
  try {
    assert.equal(await client.command(["PING"]), "PONG");
    assert.ok(
      redis.commands.some(
        (command) => command[0] === "AUTH" && command[1] === "loveriver" && command[2] === "s3cret",
      ),
    );
    assert.ok(redis.commands.some((command) => command[0] === "SELECT" && command[1] === "2"));
  } finally {
    client.close();
    await redis.close();
  }
});

test("two quote guards share one Redis window and fall back locally when it fails", async () => {
  const redis = new FakeRedis();
  await redis.start();
  const url = redis.url();
  const backendA = new RedisRateLimitBackend({ url, namespace: "quote" });
  const backendB = new RedisRateLimitBackend({ url, namespace: "quote" });
  try {
    const guardA = new QuoteGuard({ maxRequestsPerWindow: 2, shared: backendA, log: silentLogger });
    const guardB = new QuoteGuard({ maxRequestsPerWindow: 2, shared: backendB, log: silentLogger });
    assert.equal(await guardA.run("a", async () => "one"), "one");
    assert.equal(await guardA.run("a", async () => "two"), "two");
    await assert.rejects(guardB.run("a", async () => "three"), /too many quote requests/);
    const status = await guardB.rateLimitStatus("a");
    assert.equal(status.limit, 2);
    assert.equal(status.remaining, 0);
    assert.ok(status.reset > Math.floor(Date.now() / 1000));
    assert.equal(await guardB.run("b", async () => "other"), "other");
  } finally {
    backendA.close();
    backendB.close();
    await redis.close();
  }

  // When the shared store fails, the guard still enforces its local window.
  const guard = new QuoteGuard({
    maxRequestsPerWindow: 1,
    log: silentLogger,
    shared: {
      hit: async () => {
        throw new Error("redis down");
      },
      peek: async () => {
        throw new Error("redis down");
      },
    },
  });
  assert.equal(await guard.run("c", async () => "local"), "local");
  await assert.rejects(guard.run("c", async () => "again"), /too many quote requests/);
});

test("shared rate limits hold across two nodes and two quote servers", async () => {
  const redis = new FakeRedis();
  await redis.start();
  const previous = process.env.CHAIN_RATE_LIMIT_REDIS_URL;
  process.env.CHAIN_RATE_LIMIT_REDIS_URL = redis.url();
  const fiat = { ...defaultConfig().fiat, enabled: true, rateLimitPerMinute: 1 };
  const configA = await testConfig({ fiat });
  const configB = await testConfig({ fiat });
  const nodeA = await startNode({
    config: configA,
    mine: false,
    nodeId: "dddddddddddddddd",
    log: silentLogger,
    quoteService: refusingService,
  });
  const nodeB = await startNode({
    config: configB,
    mine: false,
    nodeId: "eeeeeeeeeeeeeeee",
    log: silentLogger,
    quoteService: refusingService,
  });
  let standaloneA: Awaited<ReturnType<typeof startQuoteServer>> | null = null;
  let standaloneB: Awaited<ReturnType<typeof startQuoteServer>> | null = null;
  try {
    // Quote limit: one node spends the bucket, the other node refuses the next call.
    const quotePath = "/api/fiat/quote?from=BTC&to=AUD&amount=1";
    const quoteId = { "x-forwarded-for": "203.0.113.50" };
    const firstQuote = await fetch(`http://127.0.0.1:${nodeA.ports.rpc}${quotePath}`, {
      headers: quoteId,
    });
    assert.equal(firstQuote.status, 400);
    const secondQuote = await fetch(`http://127.0.0.1:${nodeB.ports.rpc}${quotePath}`, {
      headers: quoteId,
    });
    assert.equal(secondQuote.status, 429);
    assert.equal(secondQuote.headers.get("x-ratelimit-limit"), "1");
    assert.equal(secondQuote.headers.get("x-ratelimit-remaining"), "0");
    const otherQuote = await fetch(`http://127.0.0.1:${nodeB.ports.rpc}${quotePath}`, {
      headers: { "x-forwarded-for": "203.0.113.51" },
    });
    assert.equal(otherQuote.status, 400);

    // Write limit: 120 requests spread over both nodes, then one more is refused.
    const writeId = { "x-forwarded-for": "203.0.113.60" };
    for (let index = 0; index < 120; index += 1) {
      const port = index % 2 === 0 ? nodeA.ports.rpc : nodeB.ports.rpc;
      const response = await fetch(`http://127.0.0.1:${port}/api/tx`, {
        method: "POST",
        headers: { "content-type": "application/json", ...writeId },
        body: "{}",
      });
      assert.equal(response.status, 400);
    }
    const writeLimited = await fetch(`http://127.0.0.1:${nodeB.ports.rpc}/api/tx`, {
      method: "POST",
      headers: { "content-type": "application/json", ...writeId },
      body: "{}",
    });
    assert.equal(writeLimited.status, 429);
    assert.equal(writeLimited.headers.get("x-ratelimit-limit"), "120");
    assert.equal(writeLimited.headers.get("x-ratelimit-remaining"), "0");
    const writeOther = await fetch(`http://127.0.0.1:${nodeB.ports.rpc}/api/tx`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.61" },
      body: "{}",
    });
    assert.equal(writeOther.status, 400);

    // Standalone quote servers use the same Redis quote namespace.
    standaloneA = await startQuoteServer({ fiat, port: 0, service: refusingService, log: silentLogger });
    standaloneB = await startQuoteServer({ fiat, port: 0, service: refusingService, log: silentLogger });
    const standaloneId = { "x-forwarded-for": "203.0.113.70" };
    const firstStandalone = await fetch(`http://127.0.0.1:${standaloneA.port}/quote?from=BTC`, {
      headers: standaloneId,
    });
    assert.equal(firstStandalone.status, 400);
    const secondStandalone = await fetch(`http://127.0.0.1:${standaloneB.port}/quote?from=BTC`, {
      headers: standaloneId,
    });
    assert.equal(secondStandalone.status, 429);
    assert.equal(secondStandalone.headers.get("x-ratelimit-limit"), "1");
    assert.equal(secondStandalone.headers.get("x-ratelimit-remaining"), "0");
  } finally {
    await standaloneB?.stop();
    await standaloneA?.stop();
    await nodeB.stop();
    await nodeA.stop();
    if (previous === undefined) delete process.env.CHAIN_RATE_LIMIT_REDIS_URL;
    else process.env.CHAIN_RATE_LIMIT_REDIS_URL = previous;
    await redis.close();
  }
});

test("a node falls back to local limits when Redis is unreachable", async () => {
  const redis = new FakeRedis();
  await redis.start();
  const deadUrl = redis.url();
  await redis.close();
  const previous = process.env.CHAIN_RATE_LIMIT_REDIS_URL;
  process.env.CHAIN_RATE_LIMIT_REDIS_URL = deadUrl;
  const config = await testConfig({
    fiat: { ...defaultConfig().fiat, enabled: true, rateLimitPerMinute: 1 },
  });
  const node = await startNode({
    config,
    mine: false,
    nodeId: "ffffffffffffffff",
    log: silentLogger,
    quoteService: refusingService,
  });
  try {
    const url = `http://127.0.0.1:${node.ports.rpc}/api/fiat/quote?from=BTC&to=AUD&amount=1`;
    const id = { "x-forwarded-for": "203.0.113.80" };
    const first = await fetch(url, { headers: id });
    assert.equal(first.status, 400);
    const second = await fetch(url, { headers: id });
    assert.equal(second.status, 429);
    assert.equal(second.headers.get("x-ratelimit-limit"), "1");
  } finally {
    await node.stop();
    if (previous === undefined) delete process.env.CHAIN_RATE_LIMIT_REDIS_URL;
    else process.env.CHAIN_RATE_LIMIT_REDIS_URL = previous;
  }
});
