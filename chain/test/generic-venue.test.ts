import assert from "node:assert/strict";
import { test } from "node:test";
import type { FetchLike } from "../src/fetch.ts";
import { fetchGenericPrices } from "../src/generic-venue.ts";

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("maps an object price map with configured fields", async () => {
  const fetchImpl: FetchLike = async () =>
    response({
      data: {
        btc: { buy: "90000.00", sell: "90100.00", last: "90050.00" },
        eth: { buy: "2500.00", sell: "2510.00" },
      },
    });

  const book = await fetchGenericPrices({
    source: "alpha",
    url: "https://alpha.test/ticker",
    mapping: { prices: "data", bid: "buy", ask: "sell", last: "last" },
    fetchImpl,
    now: () => 1_000,
  });

  assert.deepEqual(book.get("btc"), [
    { bid: 90_000, ask: 90_100, last: 90_050, source: "alpha", asOf: 1_000 },
  ]);
  assert.deepEqual(book.get("eth"), [
    { bid: 2_500, ask: 2_510, last: 2_505, source: "alpha", asOf: 1_000 },
  ]);
});

test("maps an array of quotes using a code path", async () => {
  const fetchImpl: FetchLike = async () =>
    response({
      result: [
        { symbol: "BTC", bid: "90000", ask: "90100", last: "90050" },
        { symbol: "ETH", bid: "2500", ask: "2510", last: "2505" },
      ],
    });

  const book = await fetchGenericPrices({
    source: "beta",
    url: "https://beta.test/ticker",
    mapping: { prices: "result", code: "symbol" },
    fetchImpl,
    now: () => 2_000,
  });

  assert.equal(book.get("btc")?.[0]?.source, "beta");
  assert.equal(book.get("btc")?.[0]?.bid, 90_000);
  assert.equal(book.get("eth")?.[0]?.ask, 2_510);
});

test("strips a configured quote suffix and applies raw symbol aliases", async () => {
  const fetchImpl: FetchLike = async () =>
    response({
      data: {
        "BTC/AUD": { bid: "90000", ask: "90100" },
        "XBT/AUD": { bid: "89900", ask: "90000" },
      },
    });

  const book = await fetchGenericPrices({
    source: "alpaca",
    url: "https://alpaca.test/ticker",
    mapping: { prices: "data", quoteSuffix: "/AUD", aliases: { XBT: "BTC" } },
    fetchImpl,
    now: () => 3_000,
  });

  assert.equal(book.has("xbt"), false);
  assert.deepEqual(
    book.get("btc")?.map((price) => price.bid),
    [90_000, 89_900],
  );
  assert.ok(book.get("btc")?.every((price) => price.source === "alpaca"));
});

test("strips a configured quote prefix for quote-first pair keys", async () => {
  const fetchImpl: FetchLike = async () =>
    response({ data: { "AUD/ETH": { bid: "2500", ask: "2510" } } });

  const book = await fetchGenericPrices({
    source: "prefix-venue",
    url: "https://prefix.test/ticker",
    mapping: { prices: "data", quotePrefix: "AUD/" },
    fetchImpl,
  });

  assert.equal(book.has("aud/eth"), false);
  assert.equal(book.get("eth")?.[0]?.bid, 2_500);
});

test("drops one-sided quotes instead of inventing a side", async () => {
  const fetchImpl: FetchLike = async () =>
    response({
      prices: {
        btc: { bid: "90000" },
        eth: { bid: "2500", ask: "2510" },
      },
    });

  const book = await fetchGenericPrices({
    source: "gamma",
    url: "https://gamma.test/ticker",
    mapping: { prices: "prices" },
    fetchImpl,
  });

  assert.equal(book.has("btc"), false);
  assert.equal(book.get("eth")?.[0]?.bid, 2_500);
});

test("a response with no usable quotes is an error", async () => {
  const fetchImpl: FetchLike = async () => response({ prices: {} });

  await assert.rejects(
    fetchGenericPrices({
      source: "delta",
      url: "https://delta.test/ticker",
      fetchImpl,
    }),
    /no usable quotes/,
  );
});

test("HTTP and JSON failures name the feed's problem", async () => {
  await assert.rejects(
    fetchGenericPrices({
      source: "epsilon",
      url: "https://epsilon.test/ticker",
      fetchImpl: async () => response({}, 503),
    }),
    /returned HTTP 503/,
  );
  await assert.rejects(
    fetchGenericPrices({
      source: "zeta",
      url: "https://zeta.test/ticker",
      fetchImpl: async () => new Response("not json", { status: 200 }),
    }),
    /not JSON/,
  );
});
