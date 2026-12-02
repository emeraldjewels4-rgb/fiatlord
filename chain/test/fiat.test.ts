import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applySpread,
  applySpreadUnits,
  bestAsk,
  bestBid,
  outlierWarnings,
  quoteFiatSwap,
} from "../src/fiat.ts";
import type { FiatPriceBook, FiatRules } from "../src/fiat.ts";

const NOW = 1_000_000;
const RULES: FiatRules = { base: "AUD", spreadBps: 50, maxAgeMs: 60_000 };

function priceBook(entries: {
  code: string;
  bid: number;
  ask: number;
  last: number;
  source?: string;
  asOf?: number;
}[]): FiatPriceBook {
  const book: FiatPriceBook = new Map();
  for (const entry of entries) {
    const list = book.get(entry.code) ?? [];
    list.push({
      bid: entry.bid,
      ask: entry.ask,
      last: entry.last,
      source: entry.source ?? "test",
      asOf: entry.asOf ?? NOW,
    });
    book.set(entry.code, list);
  }
  return book;
}

test("a sale takes the highest bid across sources", () => {
  const book = priceBook([
    { code: "btc", bid: 90_000, ask: 90_100, last: 90_050, source: "slow" },
    { code: "btc", bid: 91_000, ask: 91_200, last: 91_100, source: "best" },
  ]);
  const best = bestBid(book, "BTC", RULES, NOW);
  assert.equal(best?.bid, 91_000);
  assert.equal(best?.source, "best");
});

test("a purchase takes the lowest ask across sources", () => {
  const book = priceBook([
    { code: "eth", bid: 2_500, ask: 2_520, last: 2_510, source: "cheap" },
    { code: "eth", bid: 2_510, ask: 2_530, last: 2_520, source: "dear" },
  ]);
  const best = bestAsk(book, "eth", RULES, NOW);
  assert.equal(best?.ask, 2_520);
  assert.equal(best?.source, "cheap");
});

test("an outlier print is ignored when three sources quote the same asset", () => {
  const book = priceBook([
    { code: "btc", bid: 90_000, ask: 90_100, last: 90_050, source: "one" },
    { code: "btc", bid: 90_200, ask: 90_300, last: 90_250, source: "two" },
    { code: "btc", bid: 200_000, ask: 200_100, last: 200_050, source: "bad" },
  ]);
  const best = bestBid(book, "btc", RULES, NOW);
  assert.equal(best?.source, "two");
  assert.equal(best?.bid, 90_200);
  const warnings = outlierWarnings(book, "btc", RULES, NOW);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /^bad: BTC quote is \d+ bps from the cross-venue median; ignored$/);
});

test("an outlier guard with fewer than three sources has no median to trust", () => {
  const book = priceBook([
    { code: "btc", bid: 90_000, ask: 90_100, last: 90_050, source: "one" },
    { code: "btc", bid: 200_000, ask: 200_100, last: 200_050, source: "two" },
  ]);
  assert.equal(bestBid(book, "btc", RULES, NOW)?.source, "two");
});

test("the outlier guard can be disabled", () => {
  const book = priceBook([
    { code: "btc", bid: 90_000, ask: 90_100, last: 90_050, source: "one" },
    { code: "btc", bid: 90_200, ask: 90_300, last: 90_250, source: "two" },
    { code: "btc", bid: 200_000, ask: 200_100, last: 200_050, source: "bad" },
  ]);
  const best = bestBid(book, "btc", { ...RULES, maxSourceDeviationBps: 0 }, NOW);
  assert.equal(best?.source, "bad");
});

test("a stale price is not quoted", () => {
  const book = priceBook([
    { code: "btc", bid: 90_000, ask: 90_100, last: 90_050, asOf: NOW - 60_001 },
  ]);
  assert.equal(bestBid(book, "btc", RULES, NOW), null);
  assert.equal(bestAsk(book, "btc", RULES, NOW), null);
});

test("an inverted or missing side is not quoted", () => {
  const book = priceBook([
    { code: "bad", bid: 10, ask: 9, last: 9 },
    { code: "missing", bid: 0, ask: 0, last: 9 },
  ]);
  assert.equal(bestBid(book, "bad", RULES, NOW), null);
  assert.equal(bestBid(book, "missing", RULES, NOW), null);
});

test("BTC into AUD sells at the bid and pays the desk spread", () => {
  const book = priceBook([{ code: "btc", bid: 90_000, ask: 90_100, last: 90_050 }]);
  const quote = quoteFiatSwap({ from: "BTC", to: "AUD", amount: 2, book, rules: RULES, now: NOW });
  assert.ok(quote);
  assert.equal(quote.amountIn, 2);
  assert.ok(Math.abs(quote.amountOut - 179_100) < 1e-9);
  assert.equal(quote.from.price, 90_000);
  assert.equal(quote.from.source, "test");
});

test("AUD into BTC buys at the ask and pays the desk spread", () => {
  const book = priceBook([{ code: "btc", bid: 90_000, ask: 100_000, last: 95_000 }]);
  const quote = quoteFiatSwap({ from: "AUD", to: "BTC", amount: 100_000, book, rules: RULES, now: NOW });
  assert.ok(quote);
  assert.ok(Math.abs(quote.amountOut - 0.995) < 1e-12);
  assert.equal(quote.to.price, 100_000);
});

test("a crypto-to-crypto quote crosses through AUD at bid and ask", () => {
  const book = priceBook([
    { code: "eth", bid: 3_000, ask: 3_010, last: 3_005 },
    { code: "btc", bid: 99_000, ask: 100_000, last: 99_500 },
  ]);
  const quote = quoteFiatSwap({ from: "ETH", to: "BTC", amount: 10, book, rules: RULES, now: NOW });
  assert.ok(quote);
  // 10 ETH * 3,000 = 30,000 AUD, less 0.5%, at BTC's ask of 100,000.
  assert.ok(Math.abs(quote.amountOut - 0.2985) < 1e-12);
});

test("a missing leg returns no quote instead of half a price", () => {
  const book = priceBook([{ code: "btc", bid: 90_000, ask: 90_100, last: 90_050 }]);
  assert.equal(
    quoteFiatSwap({ from: "BTC", to: "ETH", amount: 1, book, rules: RULES, now: NOW }),
    null,
  );
  assert.equal(
    quoteFiatSwap({ from: "AUD", to: "ETH", amount: 1, book, rules: RULES, now: NOW }),
    null,
  );
});

test("the fiat spread is floored in integer units", () => {
  assert.equal(applySpreadUnits(10_000n, 50), 9_950n);
  assert.equal(applySpreadUnits(1n, 50), 0n);
  assert.equal(applySpreadUnits(10_000n, 0), 10_000n);
  assert.ok(Math.abs(applySpread(100, 50) - 99.5) < 1e-12);
});
