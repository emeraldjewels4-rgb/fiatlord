import assert from "node:assert/strict";
import { test } from "node:test";
import type { FetchLike } from "../src/fetch.ts";
import { fetchKrakenPrices } from "../src/kraken.ts";

const ASSET_PAIRS = {
  error: [],
  result: {
    XBTAUD: { base: "XXBT", quote: "ZAUD", wsname: "XBT/AUD" },
    ETHAUD: { base: "XETH", quote: "ZAUD", wsname: "ETH/AUD" },
    USDTAUD: { base: "USDT", quote: "ZAUD", wsname: "USDT/AUD" },
    ADAAUD: { base: "ADA", quote: "ZAUD", wsname: "ADA/AUD" },
    EURAUD: { base: "ZEUR", quote: "ZAUD", wsname: "EUR/AUD" },
    XBTUSD: { base: "XXBT", quote: "ZUSD", wsname: "XBT/USD" },
  },
};

const TICKERS = {
  error: [],
  result: {
    XBTAUD: { a: ["92075.0", "1", "1"], b: ["91984.4", "1", "1"], c: ["92046.3", "0.09"] },
    ETHAUD: { a: ["2570.0", "3", "3"], b: ["2566.0", "1", "1"], c: ["2568.0", "0.1"] },
    USDTAUD: { a: ["1.5013", "6801", "6801"], b: ["1.5012", "1136", "1136"], c: ["1.5011", "50"] },
    ADAAUD: { a: ["0.5000", "1", "1"], b: ["0.4000", "1", "1"], c: ["0.4500", "1"] },
  },
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function stub(responses: unknown[]): { calls: string[]; fetchImpl: FetchLike } {
  const calls: string[] = [];
  let index = 0;
  const fetchImpl: FetchLike = async (input) => {
    calls.push(String(input));
    const next = responses[index];
    index += 1;
    if (next === undefined) throw new Error("unexpected fetch");
    return next instanceof Response ? next : json(next);
  };
  return { calls, fetchImpl };
}

test("reads every fresh, two-sided AUD pair from Kraken", async () => {
  const { calls, fetchImpl } = stub([ASSET_PAIRS, TICKERS]);
  const book = await fetchKrakenPrices({
    baseUrl: "https://kraken.test/0/public",
    fetchImpl,
    now: () => 1_000,
  });

  assert.equal(book.get("btc")?.[0]?.bid, 91_984.4);
  assert.equal(book.get("btc")?.[0]?.ask, 92_075);
  assert.equal(book.get("btc")?.[0]?.source, "kraken");
  assert.equal(book.get("eth")?.[0]?.bid, 2_566);
  assert.equal(book.get("usdt")?.[0]?.ask, 1.5013);
  assert.equal(book.get("ada")?.[0]?.last, 0.45);
  assert.equal(book.has("eur"), false);
  assert.equal(calls.length, 2);
  assert.match(calls[1]!, /pair=ADAAUD%2CXBTAUD%2CETHAUD%2CUSDTAUD/);
  assert.doesNotMatch(calls[1]!, /EURAUD|XBTUSD/);
});

test("a pair without both sides is dropped, not filled in from its last trade", async () => {
  const broken = {
    error: [],
    result: { ...TICKERS.result, ETHAUD: { a: ["2570.0"], b: [], c: ["2568.0"] } },
  };
  const { fetchImpl } = stub([ASSET_PAIRS, broken]);
  const book = await fetchKrakenPrices({
    baseUrl: "https://kraken.test/0/public",
    fetchImpl,
  });

  assert.equal(book.has("eth"), false);
  assert.equal(book.has("btc"), true);
});

test("Kraken API errors are reported instead of returning an empty book", async () => {
  const { fetchImpl } = stub([{ error: ["EAPI:Invalid key"], result: {} }]);
  await assert.rejects(
    fetchKrakenPrices({ baseUrl: "https://kraken.test/0/public", fetchImpl }),
    /EAPI:Invalid key/,
  );
});

test("an HTTP failure is reported with its status", async () => {
  const { fetchImpl } = stub([json({ error: [] }, 503)]);
  await assert.rejects(
    fetchKrakenPrices({ baseUrl: "https://kraken.test/0/public", fetchImpl }),
    /HTTP 503/,
  );
});

test("a feed with no usable quotes is an error", async () => {
  const empty = { error: [], result: { XBTAUD: { a: [], b: [], c: [] } } };
  const { fetchImpl } = stub([ASSET_PAIRS, empty]);
  await assert.rejects(
    fetchKrakenPrices({ baseUrl: "https://kraken.test/0/public", fetchImpl }),
    /no usable AUD quotes/,
  );
});
