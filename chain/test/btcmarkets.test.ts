import assert from "node:assert/strict";
import { test } from "node:test";
import { fetchBtcMarketsPrices } from "../src/btcmarkets.ts";
import type { FetchLike } from "../src/fetch.ts";

const MARKETS = [
  { marketId: "AVAX-AUD", baseAssetName: "AVAX", quoteAssetName: "AUD", status: "Online" },
  { marketId: "BTC-AUD", baseAssetName: "BTC", quoteAssetName: "AUD", status: "Online" },
  { marketId: "RNDR-AUD", baseAssetName: "RNDR", quoteAssetName: "AUD", status: "Offline" },
  { marketId: "ETH-USD", baseAssetName: "ETH", quoteAssetName: "USD", status: "Online" },
];

const TICKERS = [
  {
    marketId: "AVAX-AUD",
    bestBid: "9.8",
    bestAsk: "9.92",
    lastPrice: "9.82",
    timestamp: "1970-01-01T00:00:00.500Z",
  },
  {
    marketId: "BTC-AUD",
    bestBid: "90804",
    bestAsk: "90904.65",
    lastPrice: "90947.94",
  },
  {
    marketId: "RNDR-AUD",
    bestBid: "1",
    bestAsk: "1.1",
    lastPrice: "1.05",
  },
  {
    marketId: "ETH-USD",
    bestBid: "2500",
    bestAsk: "2510",
    lastPrice: "2505",
  },
];

function stub(
  markets: unknown,
  tickers: unknown,
): { calls: string[]; fetchImpl: FetchLike } {
  const calls: string[] = [];
  const fetchImpl: FetchLike = async (input) => {
    const url = String(input);
    calls.push(url);
    const body = url.includes("/v3/markets/tickers") ? tickers : markets;
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  return { calls, fetchImpl };
}

test("loads every two-sided AUD market, including AVAX", async () => {
  const { calls, fetchImpl } = stub(MARKETS, TICKERS);
  const book = await fetchBtcMarketsPrices({
    baseUrl: "https://api.btcmarkets.test/",
    source: "btcmarkets",
    fetchImpl,
    now: () => 1_000,
  });

  assert.deepEqual(book.get("avax"), [
    { bid: 9.8, ask: 9.92, last: 9.82, source: "btcmarkets", asOf: 500 },
  ]);
  // A ticker timestamp is used, not the local fetch time, when it is valid.
  assert.equal(book.get("avax")?.[0]?.asOf, 500);
  assert.equal(book.get("btc")?.[0]?.asOf, 1_000);
  assert.equal(book.get("btc")?.[0]?.ask, 90_904.65);
  assert.equal(book.has("rndr"), false);
  assert.equal(book.has("eth"), false);
  assert.equal(calls.length, 2);
  assert.match(calls[1]!, /\/v3\/markets\/tickers\?/);
  assert.match(calls[1]!, /marketId=AVAX-AUD%2CBTC-AUD/);
});

test("drops a market without both sides", async () => {
  const { fetchImpl } = stub(MARKETS, [
    { marketId: "AVAX-AUD", bestBid: "9.8", lastPrice: "9.82" },
    { marketId: "BTC-AUD", bestBid: "90804", bestAsk: "90904.65" },
  ]);
  const book = await fetchBtcMarketsPrices({
    baseUrl: "https://api.btcmarkets.test",
    fetchImpl,
    now: () => 1_000,
  });

  assert.equal(book.has("avax"), false);
  assert.equal(book.get("btc")?.[0]?.last, 90_854.325);
});

test("a market list with no AUD markets is an error", async () => {
  const { fetchImpl } = stub(
    [{ marketId: "ETH-USD", baseAssetName: "ETH", quoteAssetName: "USD" }],
    [],
  );
  await assert.rejects(
    fetchBtcMarketsPrices({ baseUrl: "https://api.btcmarkets.test", fetchImpl }),
    /lists no AUD markets/,
  );
});

test("HTTP and non-array failures are reported", async () => {
  await assert.rejects(
    fetchBtcMarketsPrices({
      baseUrl: "https://api.btcmarkets.test",
      fetchImpl: async () => new Response("down", { status: 503 }),
    }),
    /HTTP 503/,
  );

  await assert.rejects(
    fetchBtcMarketsPrices({
      baseUrl: "https://api.btcmarkets.test",
      fetchImpl: stub({ markets: [] }, []).fetchImpl,
    }),
    /markets response is not an array/,
  );

  await assert.rejects(
    fetchBtcMarketsPrices({
      baseUrl: "https://api.btcmarkets.test",
      fetchImpl: stub(MARKETS, { not: "an array" }).fetchImpl,
    }),
    /tickers response is not an array/,
  );
});
