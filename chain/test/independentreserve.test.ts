import assert from "node:assert/strict";
import { test } from "node:test";
import type { FetchLike } from "../src/fetch.ts";
import { fetchIndependentReservePrices } from "../src/independentreserve.ts";

const AVAX = {
  PrimaryCurrencyCode: "Avax",
  CurrentHighestBidPrice: 9.73,
  CurrentLowestOfferPrice: 9.92,
  LastPrice: 9.82,
  CreatedTimestampUtc: "1970-01-01T00:00:00.500Z",
};

const ETH = {
  PrimaryCurrencyCode: "Eth",
  CurrentHighestBidPrice: 4200,
  CurrentLowestOfferPrice: 4220,
};

function stub(responses: Record<string, unknown>): { calls: string[]; fetchImpl: FetchLike } {
  const calls: string[] = [];
  const fetchImpl: FetchLike = async (input) => {
    const url = String(input);
    calls.push(url);
    const symbol = new URL(url).searchParams.get("primaryCurrencyCode") ?? "";
    const body = responses[symbol];
    if (body === undefined) return new Response("not found", { status: 404 });
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  return { calls, fetchImpl };
}

test("loads configured AUD symbols with Independent Reserve timestamps", async () => {
  const { calls, fetchImpl } = stub({ avax: AVAX });
  const book = await fetchIndependentReservePrices({
    baseUrl: "https://api.independentreserve.test/",
    symbols: ["avax"],
    fetchImpl,
    now: () => 1_000,
  });

  assert.deepEqual(book.get("avax"), [
    { bid: 9.73, ask: 9.92, last: 9.82, source: "independentreserve", asOf: 500 },
  ]);
  assert.equal(calls.length, 1);
  assert.match(calls[0]!, /GetMarketSummary\?primaryCurrencyCode=avax&secondaryCurrencyCode=aud/);
});

test("maps XBT to BTC and drops a one-sided summary", async () => {
  const { fetchImpl } = stub({
    xbt: {
      PrimaryCurrencyCode: "Xbt",
      CurrentHighestBidPrice: 90000,
      CurrentLowestOfferPrice: 90100,
      LastPrice: 90050,
    },
    avax: { ...AVAX, CurrentLowestOfferPrice: 0 },
  });
  const book = await fetchIndependentReservePrices({
    baseUrl: "https://api.independentreserve.test",
    symbols: ["xbt", "avax"],
    fetchImpl,
    now: () => 1_000,
  });

  assert.equal(book.has("xbt"), false);
  assert.equal(book.get("btc")?.[0]?.ask, 90100);
  assert.equal(book.has("avax"), false);
});

test("one failed symbol does not hide another", async () => {
  const fetchImpl: FetchLike = async (input) => {
    const url = new URL(String(input));
    if (url.searchParams.get("primaryCurrencyCode") === "avax") {
      return new Response("down", { status: 503 });
    }
    return new Response(JSON.stringify(ETH), { status: 200 });
  };
  const book = await fetchIndependentReservePrices({
    baseUrl: "https://api.independentreserve.test",
    symbols: ["avax", "eth"],
    fetchImpl,
    now: () => 1_000,
  });

  assert.equal(book.has("avax"), false);
  assert.deepEqual(book.get("eth")?.[0], {
    bid: 4200,
    ask: 4220,
    last: 4210,
    source: "independentreserve",
    asOf: 1_000,
  });
});

test("all symbols failing is an error with the underlying reason", async () => {
  await assert.rejects(
    fetchIndependentReservePrices({
      baseUrl: "https://api.independentreserve.test",
      symbols: ["avax"],
      fetchImpl: async () => new Response("down", { status: 503 }),
    }),
    /no usable AUD quotes.*HTTP 503/s,
  );

  await assert.rejects(
    fetchIndependentReservePrices({
      baseUrl: "https://api.independentreserve.test",
      symbols: [],
      fetchImpl: async () => new Response("unused"),
    }),
    /no configured symbols/,
  );
});
