import assert from "node:assert/strict";
import { test } from "node:test";
import type { HubHealthSnapshot, HubSourceHealth } from "../src/hub-server.ts";
import { startHubServer } from "../src/hub-server.ts";
import { ChainError } from "../src/errors.ts";
import type { HubSnapshot, HubSourceName } from "../src/data-hub.ts";
import type { BisqMarketSummary } from "../src/bisq-markets.ts";

const SNAPSHOT: HubSnapshot = {
  asOf: "2026-12-02T12:00:00.000Z",
  sources: {
    bisq: { ok: true, data: [], latencyMs: 5 },
    p2pool: {
      ok: false,
      error: { code: "p2pool_unreachable", message: "p2pool is offline" },
      latencyMs: 7,
    },
    monero: { ok: true, data: { height: 3_000_000 }, latencyMs: 3 },
    moneroBlockchair: {
      ok: true,
      data: {
        ok: true,
        source: "blockchair",
        symbol: "XMR",
        name: "Monero",
        ts: 1797614376,
        stale: false,
        coin: { price: 363.46, market_cap_usd: 6849584474 },
        chain: {
          height: 3830762,
          best_block_height: 3830761,
          transactions: 66605029,
          mempool_transactions: 62,
          mempool_bytes: 130629000,
          difficulty: 758341626217,
          hashrate_24h: 6319513551,
          circulation_xmr: 18845631.389131,
          circulation_piconero: "18845631389131000000",
        },
        upstream: { api_version: "2.0.95-ie" },
      },
      latencyMs: 4,
    },
    blink: { ok: true, data: { price: 1 }, latencyMs: 2 },
  },
};

test("hub HTTP adapter exposes snapshot, source and health routes", async () => {
  let snapshots = 0;
  const captures: HubSourceName[] = [];
  const server = await startHubServer({
    hub: {
      snapshot: async () => {
        snapshots += 1;
        return SNAPSHOT;
      },
      captureSource: async <T extends HubSourceName>(source: T) => {
        captures.push(source);
        return { asOf: SNAPSHOT.asOf, result: SNAPSHOT.sources[source] };
      },
    },
    host: "127.0.0.1",
    port: 0,
  });
  const base = `http://127.0.0.1:${server.port}`;

  try {
    const root = await fetch(`${base}/`);
    assert.equal(root.status, 200);
    const rootBody = (await root.json()) as {
      service: string;
      endpoints: Record<string, string>;
    };
    assert.equal(rootBody.service, "unified-data-hub");
    assert.match(rootBody.endpoints["GET /api/hub"]!, /HubSnapshot/);

    const liveness = await fetch(`${base}/health`);
    assert.equal(liveness.status, 200);
    assert.deepEqual(await liveness.json(), { status: "ok" });

    const hub = await fetch(`${base}/api/hub`);
    assert.equal(hub.status, 200);
    assert.equal(hub.headers.get("cache-control"), "no-store");
    assert.equal(hub.headers.get("x-hub-snapshot-stale"), "false");
    assert.equal(Number(hub.headers.get("x-hub-snapshot-age-ms")) >= 0, true);
    assert.match(hub.headers.get("content-type") ?? "", /application\/json/);
    assert.deepEqual(await hub.json(), SNAPSHOT);

    const health = await fetch(`${base}/api/hub/health`);
    assert.equal(health.status, 200);
    const healthBody = (await health.json()) as HubHealthSnapshot;
    assert.deepEqual(healthBody, {
      asOf: SNAPSHOT.asOf,
      sources: {
        bisq: { ok: true, latencyMs: 5 },
        p2pool: {
          ok: false,
          latencyMs: 7,
          error: { code: "p2pool_unreachable", message: "p2pool is offline" },
        },
        monero: { ok: true, latencyMs: 3 },
        moneroBlockchair: { ok: true, latencyMs: 4 },
        blink: { ok: true, latencyMs: 2 },
      },
    });
    assert.equal("data" in healthBody.sources.monero, false);

    const moneroHealth = await fetch(`${base}/api/hub/health/monero`);
    assert.equal(moneroHealth.status, 200);
    assert.deepEqual(await moneroHealth.json(), {
      asOf: SNAPSHOT.asOf,
      source: "monero",
      ok: true,
      latencyMs: 3,
    });

    const p2poolHealth = await fetch(`${base}/api/hub/health/p2pool`);
    assert.equal(p2poolHealth.status, 200);
    const p2poolHealthBody = (await p2poolHealth.json()) as HubSourceHealth & {
      asOf: string;
      source: string;
    };
    assert.deepEqual(p2poolHealthBody, {
      asOf: SNAPSHOT.asOf,
      source: "p2pool",
      ok: false,
      latencyMs: 7,
      error: { code: "p2pool_unreachable", message: "p2pool is offline" },
    });

    const moneroSource = await fetch(`${base}/api/hub/sources/monero`);
    assert.equal(moneroSource.status, 200);
    assert.deepEqual(await moneroSource.json(), SNAPSHOT.sources.monero);

    const p2poolSource = await fetch(`${base}/api/hub/sources/p2pool`);
    assert.equal(p2poolSource.status, 200);
    assert.deepEqual(await p2poolSource.json(), SNAPSHOT.sources.p2pool);

    const missingSource = await fetch(`${base}/api/hub/sources/nope`);
    assert.equal(missingSource.status, 404);
    assert.deepEqual(await missingSource.json(), {
      error: "unknown hub source",
      code: "not_found",
      source: "nope",
    });

    const missingHealth = await fetch(`${base}/api/hub/health/nope`);
    assert.equal(missingHealth.status, 404);

    const post = await fetch(`${base}/api/hub`, { method: "POST" });
    assert.equal(post.status, 405);
    assert.deepEqual(await post.json(), {
      error: "method not allowed",
      code: "bad_request",
    });

    // The full, health and per-source routes all share the default cached capture.
    assert.equal(snapshots, 1);
    assert.deepEqual(captures, []);
  } finally {
    await server.stop();
  }
});

test("per-source routes use the cached snapshot unless fresh=1", async () => {
  let snapshots = 0;
  const captures: HubSourceName[] = [];
  const freshAsOf = "2026-12-02T12:00:01.000Z";
  const server = await startHubServer({
    hub: {
      snapshot: async () => {
        snapshots += 1;
        return SNAPSHOT;
      },
      captureSource: async <T extends HubSourceName>(source: T) => {
        captures.push(source);
        return { asOf: freshAsOf, result: SNAPSHOT.sources[source] };
      },
    },
    host: "127.0.0.1",
    port: 0,
  });
  const base = `http://127.0.0.1:${server.port}`;

  try {
    const source = await fetch(`${base}/api/hub/sources/monero`);
    assert.equal(source.status, 200);
    assert.deepEqual(await source.json(), SNAPSHOT.sources.monero);

    const health = await fetch(`${base}/api/hub/health/p2pool`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), {
      asOf: SNAPSHOT.asOf,
      source: "p2pool",
      ok: false,
      latencyMs: 7,
      error: { code: "p2pool_unreachable", message: "p2pool is offline" },
    });

    assert.equal(snapshots, 1);
    assert.deepEqual(captures, []);

    const freshSource = await fetch(`${base}/api/hub/sources/monero?fresh=1`);
    assert.equal(freshSource.status, 200);
    assert.deepEqual(await freshSource.json(), SNAPSHOT.sources.monero);

    const freshHealth = await fetch(`${base}/api/hub/health/monero?fresh=1`);
    assert.equal(freshHealth.status, 200);
    assert.deepEqual(await freshHealth.json(), {
      asOf: freshAsOf,
      source: "monero",
      ok: true,
      latencyMs: 3,
    });

    assert.equal(snapshots, 1);
    assert.deepEqual(captures, ["monero", "monero"]);
  } finally {
    await server.stop();
  }
});

test("hub HTTP adapter coalesces full and health snapshots and expires the cache", async () => {
  let snapshots = 0;
  const server = await startHubServer({
    hub: {
      snapshot: async () => {
        snapshots += 1;
        return SNAPSHOT;
      },
      captureSource: async () => {
        throw new Error("captureSource should not be called");
      },
    },
    snapshotCacheMs: 40,
    host: "127.0.0.1",
    port: 0,
  });
  const base = `http://127.0.0.1:${server.port}`;

  try {
    const [hub, health] = await Promise.all([
      fetch(`${base}/api/hub`),
      fetch(`${base}/api/hub/health`),
    ]);
    assert.equal(hub.status, 200);
    assert.equal(health.status, 200);
    assert.equal(snapshots, 1);

    await new Promise((resolve) => setTimeout(resolve, 60));
    const refreshed = await fetch(`${base}/api/hub/health`);
    assert.equal(refreshed.status, 200);
    assert.equal(snapshots, 2);
  } finally {
    await server.stop();
  }
});

test("hub HTTP adapter serves a bounded stale snapshot after a failed refresh", async () => {
  let snapshots = 0;
  let fail = false;
  const server = await startHubServer({
    hub: {
      snapshot: async () => {
        snapshots += 1;
        if (fail) throw new Error("snapshot failed");
        return SNAPSHOT;
      },
      captureSource: async () => {
        throw new Error("captureSource should not be called");
      },
    },
    snapshotCacheMs: 20,
    snapshotStaleMs: 200,
    host: "127.0.0.1",
    port: 0,
  });
  const base = `http://127.0.0.1:${server.port}`;

  try {
    const fresh = await fetch(`${base}/api/hub`);
    assert.equal(fresh.status, 200);
    assert.equal(fresh.headers.get("x-hub-snapshot-stale"), "false");

    fail = true;
    await new Promise((resolve) => setTimeout(resolve, 30));
    const stale = await fetch(`${base}/api/hub/health`);
    assert.equal(stale.status, 200);
    assert.equal(stale.headers.get("x-hub-snapshot-stale"), "true");
    assert.equal(Number(stale.headers.get("x-hub-snapshot-age-ms")) >= 20, true);
    assert.equal(((await stale.json()) as HubHealthSnapshot).asOf, SNAPSHOT.asOf);

    await new Promise((resolve) => setTimeout(resolve, 230));
    const expired = await fetch(`${base}/api/hub`);
    assert.equal(expired.status, 500);
    assert.equal(snapshots, 3);
  } finally {
    await server.stop();
  }
});

test("hub HTTP adapter reuses stale data during the refresh cooldown", async () => {
  let snapshots = 0;
  let fail = false;
  const server = await startHubServer({
    hub: {
      snapshot: async () => {
        snapshots += 1;
        if (fail) throw new Error("snapshot failed");
        return SNAPSHOT;
      },
      captureSource: async () => {
        throw new Error("captureSource should not be called");
      },
    },
    snapshotCacheMs: 20,
    snapshotStaleMs: 2_000,
    snapshotRetryCooldownMs: 300,
    host: "127.0.0.1",
    port: 0,
  });
  const base = `http://127.0.0.1:${server.port}`;

  try {
    assert.equal((await fetch(`${base}/api/hub`)).status, 200);
    fail = true;
    await new Promise((resolve) => setTimeout(resolve, 30));

    const firstStale = await fetch(`${base}/api/hub/health`);
    assert.equal(firstStale.status, 200);
    assert.equal(firstStale.headers.get("x-hub-snapshot-stale"), "true");
    assert.equal(snapshots, 2);

    for (const path of ["/api/hub", "/api/hub/health", "/api/hub/sources/monero"]) {
      const response = await fetch(`${base}${path}`);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("x-hub-snapshot-stale"), "true");
    }
    assert.equal(snapshots, 2);

    await new Promise((resolve) => setTimeout(resolve, 350));
    const afterCooldown = await fetch(`${base}/api/hub/health`);
    assert.equal(afterCooldown.status, 200);
    assert.equal(afterCooldown.headers.get("x-hub-snapshot-stale"), "true");
    assert.equal(snapshots, 3);
  } finally {
    await server.stop();
  }
});

test("hub HTTP adapter times out one hung capture for both routes without caching it", async () => {
  let snapshots = 0;
  let firstSignal: AbortSignal | undefined;
  let resolveFirst!: (value: HubSnapshot) => void;
  const first = new Promise<HubSnapshot>((resolve) => {
    resolveFirst = resolve;
  });
  const server = await startHubServer({
    hub: {
      snapshot: async (signal) => {
        snapshots += 1;
        if (snapshots === 1) firstSignal = signal;
        return snapshots <= 2 ? first : SNAPSHOT;
      },
      captureSource: async () => {
        throw new Error("captureSource should not be called");
      },
    },
    snapshotCacheMs: 1_000,
    snapshotStaleMs: 0,
    snapshotTimeoutMs: 20,
    host: "127.0.0.1",
    port: 0,
  });
  const base = `http://127.0.0.1:${server.port}`;

  try {
    const requests = ["/api/hub", "/api/hub/health"].map((path) =>
      fetch(`${base}${path}`, { signal: AbortSignal.timeout(1_000) }),
    );
    const responses = await Promise.all(requests);
    assert.deepEqual(responses.map((response) => response.status), [500, 500]);
    assert.ok(snapshots <= 2);
    assert.equal(firstSignal?.aborted, true);
    assert.equal((firstSignal?.reason as ChainError).code, "hub_snapshot_timeout");

    // The abandoned capture resolving later must not populate the cache.
    resolveFirst(SNAPSHOT);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const retry = await fetch(`${base}/api/hub`);
    assert.equal(retry.status, 200);
    assert.deepEqual(await retry.json(), SNAPSHOT);
    assert.equal(snapshots, 3);
  } finally {
    await server.stop();
  }
});

function bisqMarket(pair: string, quote: string, bid: number, ask: number): BisqMarketSummary {
  return {
    market: pair,
    name: pair.toUpperCase(),
    base: { symbol: "BTC", name: "Bitcoin", type: "crypto", precision: 8 },
    quote: { symbol: quote, name: quote, type: "fiat", precision: 2 },
    last: (bid + ask) / 2,
    bid,
    ask,
    high: ask,
    low: bid,
    baseVolume: 1,
    quoteVolume: 10,
    spreadBps: 50,
    twoSided: true,
  };
}

const MARKET_SNAPSHOT: HubSnapshot = {
  ...SNAPSHOT,
  sources: {
    ...SNAPSHOT.sources,
    bisq: {
      ok: true,
      data: [
        bisqMarket("btc_usd", "USD", 60_000, 60_100),
        bisqMarket("btc_aud", "AUD", 90_000, 90_200),
      ],
      latencyMs: 5,
    },
  },
};

test("hub HTTP adapter exposes bounded Bisq markets from the cached snapshot", async () => {
  let snapshots = 0;
  const server = await startHubServer({
    hub: {
      snapshot: async () => {
        snapshots += 1;
        return MARKET_SNAPSHOT;
      },
      captureSource: async () => {
        throw new Error("captureSource should not be called");
      },
    },
    host: "127.0.0.1",
    port: 0,
  });
  const base = `http://127.0.0.1:${server.port}`;

  try {
    const all = await fetch(`${base}/api/hub/markets`);
    assert.equal(all.status, 200);
    const allBody = (await all.json()) as {
      asOf: string;
      currency: string | null;
      limit: number;
      markets: { market: string; quote: string }[];
      source: { ok: boolean; latencyMs: number };
    };
    assert.equal(allBody.asOf, MARKET_SNAPSHOT.asOf);
    assert.equal(allBody.currency, null);
    assert.equal(allBody.limit, 25);
    assert.equal(allBody.markets.length, 2);
    assert.deepEqual(allBody.source, { ok: true, latencyMs: 5 });

    const usd = await fetch(`${base}/api/hub/markets?currency=usd&limit=1`);
    assert.equal(usd.status, 200);
    const usdBody = (await usd.json()) as {
      currency: string;
      markets: { market: string; quote: string }[];
    };
    assert.equal(usdBody.currency, "USD");
    assert.deepEqual(usdBody.markets.map((market) => market.market), ["btc_usd"]);

    for (const query of ["limit=0", "limit=501", "limit=x", "currency=!"] ) {
      const response = await fetch(`${base}/api/hub/markets?${query}`);
      assert.equal(response.status, 400, query);
    }
    assert.equal(snapshots, 1);
  } finally {
    await server.stop();
  }
});

test("hub HTTP adapter reports failed snapshots without caching them", async () => {
  let snapshots = 0;
  const server = await startHubServer({
    hub: {
      snapshot: async () => {
        snapshots += 1;
        throw new Error("snapshot failed");
      },
      captureSource: async () => {
        throw new Error("captureSource should not be called");
      },
    },
    host: "127.0.0.1",
    port: 0,
  });
  const base = `http://127.0.0.1:${server.port}`;

  try {
    for (const path of ["/api/hub", "/api/hub/health"]) {
      const response = await fetch(`${base}${path}`);
      assert.equal(response.status, 500);
      assert.deepEqual(await response.json(), {
        error: "internal error",
        code: "internal_error",
      });
    }
    assert.equal(snapshots, 2);
  } finally {
    await server.stop();
  }
});
