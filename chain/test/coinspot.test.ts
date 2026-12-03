import assert from "node:assert/strict";
import { test } from "node:test";
import { fetchCoinSpotPrices } from "../src/coinspot.ts";
import type { FetchLike } from "../src/fetch.ts";

const BODY = {
  status: "ok",
  prices: {
    btc: { bid: "92000.00", ask: "92100.00", last: "92050.00" },
    oneSided: { bid: "", ask: "1.50", last: "1.50" },
    otherSided: { bid: "1.20", ask: "", last: "1.20" },
    crossed: { bid: "2.00", ask: "1.00", last: "1.50" },
    lastOnly: { last: "1.00" },
    noLast: { bid: "1.00", ask: "1.10" },
  },
};

function stub(body: unknown, status = 200): FetchLike {
  return async () => new Response(JSON.stringify(body), { status });
}

test("reads two-sided coins and drops every one-sided or crossed entry", async () => {
  const book = await fetchCoinSpotPrices({
    url: "https://coinspot.test/latest",
    fetchImpl: stub(BODY),
    now: () => 1_000,
  });

  assert.equal(book.get("btc")?.[0]?.bid, 92_000);
  assert.equal(book.get("btc")?.[0]?.ask, 92_100);
  assert.equal(book.get("btc")?.[0]?.source, "coinspot");
  assert.equal(book.has("onesided"), false);
  assert.equal(book.has("otherside"), false);
  assert.equal(book.has("crossed"), false);
  assert.equal(book.has("lastonly"), false);
  // A missing last is filled from the two-sided quote, not the reverse.
  assert.equal(book.get("nolast")?.[0]?.last, 1.05);
});

test("drops CoinSpot's non-AUD underscore markets instead of quoting them as AUD", async () => {
  const book = await fetchCoinSpotPrices({
    url: "https://coinspot.test/latest",
    fetchImpl: stub({
      status: "ok",
      prices: {
        btc: { bid: "92000.00", ask: "92100.00", last: "92050.00" },
        btc_usdt: { bid: "59100.00", ask: "61061.00", last: "58000.00" },
      },
    }),
    now: () => 1_000,
  });

  assert.equal(book.get("btc")?.[0]?.bid, 92_000);
  assert.equal(book.has("btc_usdt"), false);
});

test("an HTTP failure is reported with its status", async () => {
  await assert.rejects(
    fetchCoinSpotPrices({ url: "https://coinspot.test/latest", fetchImpl: stub({}, 503) }),
    /HTTP 503/,
  );
});

test("a feed with no usable quotes is an error", async () => {
  await assert.rejects(
    fetchCoinSpotPrices({
      url: "https://coinspot.test/latest",
      fetchImpl: stub({ status: "ok", prices: { x: { last: "1" } } }),
    }),
    /no usable quotes/,
  );
});
