import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultConfig } from "../src/config.ts";
import type { FiatConfig } from "../src/config.ts";
import type { FiatPriceBook } from "../src/fiat.ts";
import type { FetchLike } from "../src/fetch.ts";
import { fiatPriceSource, mergePriceBooks } from "../src/prices.ts";
import type { FiatPriceResult } from "../src/prices.ts";
import { QuoteMetrics } from "../src/quote-metrics.ts";

function resultOf(result: FiatPriceBook | FiatPriceResult): FiatPriceResult {
  if (result instanceof Map) assert.fail("fiatPriceSource returned a bare book");
  return result;
}

const COINSPOT = {
  status: "ok",
  prices: {
    btc: { bid: "92000.00", ask: "92100.00", last: "92050.00" },
    eth: { bid: "2560.00", ask: "2570.00", last: "2565.00" },
  },
};

const ASSET_PAIRS = {
  error: [],
  result: {
    XBTAUD: { base: "XXBT", quote: "ZAUD", wsname: "XBT/AUD" },
    ETHAUD: { base: "XETH", quote: "ZAUD", wsname: "ETH/AUD" },
  },
};

const TICKERS = {
  error: [],
  result: {
    XBTAUD: { a: ["91900.0"], b: ["91800.0"], c: ["91850.0"] },
    ETHAUD: { a: ["2555.0"], b: ["2550.0"], c: ["2552.0"] },
  },
};

function book(entries: Array<{ code: string; source: string; bid: number; ask: number }>): FiatPriceBook {
  const result: FiatPriceBook = new Map();
  for (const entry of entries) {
    const prices = result.get(entry.code) ?? [];
    prices.push({
      bid: entry.bid,
      ask: entry.ask,
      last: (entry.bid + entry.ask) / 2,
      source: entry.source,
      asOf: 1_000,
    });
    result.set(entry.code, prices);
  }
  return result;
}

function config(overrides: Partial<FiatConfig> = {}): FiatConfig {
  const fiat = defaultConfig().fiat;
  return {
    ...fiat,
    pricesUrl: "https://coinspot.test/latest",
    krakenUrl: "https://kraken.test/0/public",
    ...overrides,
  };
}

test("merging keeps every venue's quote for a shared code", () => {
  const first = book([{ code: "btc", source: "coinspot", bid: 92_000, ask: 92_100 }]);
  const second = book([{ code: "btc", source: "kraken", bid: 91_800, ask: 91_900 }]);
  const merged = mergePriceBooks([first, second]);

  assert.equal(merged.get("btc")?.length, 2);
  assert.deepEqual(merged.get("btc")?.map((price) => price.source), ["coinspot", "kraken"]);
  assert.equal(first.get("btc")?.length, 1, "the input book is not mutated");
});

test("one venue failing does not suppress the other", async () => {
  const fetchImpl: FetchLike = async (input) => {
    const url = String(input);
    if (url.includes("coinspot.test")) {
      return new Response("down", { status: 500 });
    }
    if (url.includes("AssetPairs")) {
      return new Response(JSON.stringify(ASSET_PAIRS), { status: 200 });
    }
    if (url.includes("Ticker")) {
      return new Response(JSON.stringify(TICKERS), { status: 200 });
    }
    if (url.includes("/v3/markets/tickers")) {
      return new Response(
        JSON.stringify([{ marketId: "BTC-AUD", bestBid: "91800", bestAsk: "91900", lastPrice: "91850" }]),
        { status: 200 },
      );
    }
    if (url.includes("/v3/markets")) {
      return new Response(
        JSON.stringify([{ marketId: "BTC-AUD", baseAssetName: "BTC", quoteAssetName: "AUD" }]),
        { status: 200 },
      );
    }
    if (url.includes("GetMarketSummary")) {
      return new Response(
        JSON.stringify({
          PrimaryCurrencyCode: "Avax",
          CurrentHighestBidPrice: 9.7,
          CurrentLowestOfferPrice: 9.95,
          LastPrice: 9.8,
        }),
        { status: 200 },
      );
    }
    throw new Error(`unexpected ${url}`);
  };

  const source = fiatPriceSource(config(), fetchImpl, () => 1_000);
  const outcome = resultOf(await source());
  const merged = outcome.book;
  assert.equal(merged.get("btc")?.[0]?.source, "kraken");
  assert.equal(merged.get("btc")?.[0]?.bid, 91_800);
  assert.equal(merged.has("eth"), true);
  assert.equal(outcome.warnings.length, 1);
  assert.match(outcome.warnings[0]!, /coinspot: .*HTTP 500/);
});

test("the configured venue list drives the merged book", async () => {
  const fetchImpl: FetchLike = async (input) => {
    const url = String(input);
    if (url.includes("alpha.test")) {
      return new Response(JSON.stringify(COINSPOT), { status: 200 });
    }
    if (url.includes("/AssetPairs")) {
      return new Response(JSON.stringify(ASSET_PAIRS), { status: 200 });
    }
    if (url.includes("/Ticker")) {
      return new Response(JSON.stringify(TICKERS), { status: 200 });
    }
    throw new Error(`unexpected ${url}`);
  };

  const source = fiatPriceSource(
    config({
      venues: [
        { name: "alpha", kind: "coinspot", url: "https://alpha.test/latest" },
        { name: "beta", kind: "kraken", url: "https://beta.test/0/public" },
      ],
    }),
    fetchImpl,
    () => 1_000,
  );
  const outcome = resultOf(await source());
  assert.deepEqual(
    outcome.book.get("btc")?.map((price) => price.source),
    ["alpha", "beta"],
  );
  assert.deepEqual(outcome.warnings, []);
});

test("a generic JSON venue participates without a code change", async () => {
  const fetchImpl: FetchLike = async (input) => {
    assert.match(String(input), /gamma\.test/);
    return new Response(
      JSON.stringify({ data: { btc: { buy: "90000", sell: "90100" } } }),
      { status: 200 },
    );
  };

  const source = fiatPriceSource(
    config({
      venues: [
        {
          name: "gamma",
          kind: "generic",
          url: "https://gamma.test/ticker",
          mapping: { prices: "data", bid: "buy", ask: "sell" },
        },
      ],
    }),
    fetchImpl,
    () => 1_000,
  );
  const outcome = resultOf(await source());
  assert.equal(outcome.book.get("btc")?.[0]?.source, "gamma");
  assert.equal(outcome.book.get("btc")?.[0]?.bid, 90_000);
});

test("a failing custom venue warns with its configured name", async () => {
  const fetchImpl: FetchLike = async (input) => {
    if (String(input).includes("alpha.test")) {
      return new Response(JSON.stringify(COINSPOT), { status: 200 });
    }
    return new Response("{}", { status: 503 });
  };

  const source = fiatPriceSource(
    config({
      venues: [
        { name: "alpha", kind: "coinspot", url: "https://alpha.test/latest" },
        { name: "beta", kind: "generic", url: "https://beta.test/ticker" },
      ],
    }),
    fetchImpl,
    () => 1_000,
  );

  const result = await source();
  assert.ok(!(result instanceof Map));
  assert.deepEqual(result.warnings, ["beta: price feed returned HTTP 503"]);
  assert.deepEqual(
    new Set([...result.book.values()].flat().map((price) => price.source)),
    new Set(["alpha"]),
  );
});

test("removing a venue removes only that feed", async () => {
  const fetchImpl: FetchLike = async (input) => {
    assert.match(String(input), /alpha\.test/);
    return new Response(JSON.stringify(COINSPOT), { status: 200 });
  };

  const source = fiatPriceSource(
    config({ venues: [{ name: "alpha", kind: "coinspot", url: "https://alpha.test/latest" }] }),
    fetchImpl,
    () => 1_000,
  );
  const outcome = resultOf(await source());
  assert.deepEqual([...outcome.book.keys()].sort(), ["btc", "eth"]);
  assert.deepEqual(
    new Set([...outcome.book.values()].flat().map((price) => price.source)),
    new Set(["alpha"]),
  );
});

test("a failed venue is not fetched again during its backoff", async () => {
  let calls = 0;
  const fetchImpl: FetchLike = async () => {
    calls += 1;
    return new Response("down", { status: 503 });
  };
  const source = fiatPriceSource(
    config({ venues: [{ name: "only", kind: "generic", url: "https://only.test/ticker" }] }),
    fetchImpl,
    () => 1_000,
  );

  await assert.rejects(source(), /no fiat price feed/);
  await assert.rejects(source(), /no fiat price feed/);
  assert.equal(calls, 1);
});

test("a failed refresh serves the last still-fresh book with a warning", async () => {
  let clock = 1_000;
  let calls = 0;
  const fetchImpl: FetchLike = async () => {
    calls += 1;
    if (calls === 1) {
      return new Response(
        JSON.stringify({ btc: { bid: "90000", ask: "90100", last: "90050" } }),
        { status: 200 },
      );
    }
    return new Response("down", { status: 503 });
  };
  const source = fiatPriceSource(
    config({
      venues: [{
        name: "only",
        kind: "generic",
        url: "https://only.test/ticker",
        mapping: { prices: "", bid: "bid", ask: "ask", last: "last" },
      }],
    }),
    fetchImpl,
    () => clock,
  );

  const first = resultOf(await source());
  assert.equal(first.book.get("btc")?.[0]?.bid, 90_000);

  clock += 11_000; // past the 10s success cache, still inside the 120s max age
  const stale = resultOf(await source());
  assert.equal(stale.book.get("btc")?.[0]?.bid, 90_000);
  assert.match(stale.warnings.join(" "), /only: .*HTTP 503; using the last fresh quote/);

  // The failure backoff must keep serving the same still-fresh book, not
  // replace it with an error one millisecond later.
  const duringBackoff = resultOf(await source());
  assert.equal(duringBackoff.book.get("btc")?.[0]?.bid, 90_000);
  assert.match(duringBackoff.warnings.join(" "), /using the last fresh quote/);
});

test("one caller's disconnect does not cancel another caller's shared feed", async () => {
  let calls = 0;
  const fetchImpl: FetchLike = async () => {
    calls += 1;
    await new Promise((resolve) => setTimeout(resolve, 20));
    return new Response(
      JSON.stringify({ btc: { bid: "90000", ask: "90100", last: "90050" } }),
      { status: 200 },
    );
  };
  const source = fiatPriceSource(
    config({
      venues: [{
        name: "only",
        kind: "generic",
        url: "https://only.test/ticker",
        mapping: { prices: "", bid: "bid", ask: "ask", last: "last" },
      }],
    }),
    fetchImpl,
    () => 1_000,
  );
  const first = new AbortController();
  const firstPending = source(first.signal);
  const secondPending = source();
  first.abort();

  await assert.rejects(firstPending, /aborted/);
  const second = resultOf(await secondPending);
  assert.equal(second.book.get("btc")?.[0]?.bid, 90_000);
  assert.equal(calls, 1, "the shared fetch ran once");
});

test("a disconnected caller aborts the in-flight feed request", async () => {
  let seen: AbortSignal | undefined;
  const fetchImpl: FetchLike = async (_input, init) => {
    seen = init?.signal ?? undefined;
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
  };
  const source = fiatPriceSource(
    config({ venues: [{ name: "only", kind: "generic", url: "https://only.test/ticker" }] }),
    fetchImpl,
    () => 1_000,
  );
  const controller = new AbortController();
  const pending = source(controller.signal);
  controller.abort();
  await assert.rejects(pending, /aborted/);
  assert.equal(seen?.aborted, true);
});

test("a venue that never answers is cut off by the per-feed timeout", async () => {
  const fetchImpl: FetchLike = async () => new Promise<Response>(() => {});
  const source = fiatPriceSource(
    config({
      fetchTimeoutMs: 20,
      venues: [{ name: "slow", kind: "generic", url: "https://slow.test/ticker" }],
    }),
    fetchImpl,
    () => 1_000,
  );
  await assert.rejects(source(), /slow timed out after 20 ms/);
});

test("every venue failing is an error with both reasons", async () => {
  const fetchImpl: FetchLike = async () => new Response("down", { status: 503 });
  const source = fiatPriceSource(config(), fetchImpl, () => 1_000);

  await assert.rejects(
    source(),
    /no fiat price feed is available.*coinspot.*kraken.*btcmarkets.*independentreserve/s,
  );
});

test("AVAX falls back to Independent Reserve when BTC Markets is down", async () => {
  const fetchImpl: FetchLike = async (input) => {
    const url = String(input);
    if (url.includes("coinspot.test")) {
      return new Response(JSON.stringify(COINSPOT), { status: 200 });
    }
    if (url.includes("AssetPairs")) {
      return new Response(JSON.stringify(ASSET_PAIRS), { status: 200 });
    }
    if (url.includes("Ticker")) {
      return new Response(JSON.stringify(TICKERS), { status: 200 });
    }
    if (url.includes("btcmarkets.net")) {
      return new Response("down", { status: 503 });
    }
    if (url.includes("GetMarketSummary")) {
      return new Response(
        JSON.stringify({
          PrimaryCurrencyCode: "Avax",
          CurrentHighestBidPrice: 9.84,
          CurrentLowestOfferPrice: 9.99,
          LastPrice: 9.9,
        }),
        { status: 200 },
      );
    }
    throw new Error(`unexpected ${url}`);
  };

  const source = fiatPriceSource(config(), fetchImpl, () => 1_000);
  const outcome = resultOf(await source());

  assert.equal(outcome.book.get("avax")?.[0]?.source, "independentreserve");
  assert.equal(outcome.book.get("avax")?.[0]?.ask, 9.99);
  assert.match(outcome.warnings.join(" "), /btcmarkets: .*HTTP 503/);
});

test("feed failures and negative-cache backoff are counted", async () => {
  const metrics = new QuoteMetrics();
  let calls = 0;
  const source = fiatPriceSource(
    config({ venues: [{ name: "only", kind: "generic", url: "https://only.test/ticker" }] }),
    async () => {
      calls += 1;
      return new Response("down", { status: 503 });
    },
    () => 1_000,
    undefined,
    metrics,
  );

  await assert.rejects(source(), /no fiat price feed/);
  await assert.rejects(source(), /no fiat price feed/);
  assert.equal(calls, 1);
  const counts = metrics.snapshot().counts;
  assert.equal(counts.fiat_feed_failure, 2);
  assert.equal(counts.fiat_feed_backoff, 1);
  assert.equal(counts.fiat_all_failed, 2);
});
