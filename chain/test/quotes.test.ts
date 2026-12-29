import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultConfig } from "../src/config.ts";
import type { FiatPriceBook, FiatRules } from "../src/fiat.ts";
import type { Aggregator, AggregatorQuote } from "../src/lifi.ts";
import { fiatPriceSource } from "../src/prices.ts";
import { parseQuoteQuery } from "../src/quote-request.ts";
import { QuoteService, createQuoteService } from "../src/quote-service.ts";
import type { QuoteRequest } from "../src/quote-service.ts";

const NOW = 1_000_000;
const RULES: FiatRules = { base: "AUD", spreadBps: 50, maxAgeMs: 60_000 };

function book(
  entries: {
    code: string;
    bid: number;
    ask: number;
    last: number;
    asOf?: number;
    source?: string;
  }[],
): FiatPriceBook {
  const prices: FiatPriceBook = new Map();
  for (const entry of entries) {
    const list = prices.get(entry.code) ?? [];
    list.push({
      bid: entry.bid,
      ask: entry.ask,
      last: entry.last,
      source: entry.source ?? "coinspot",
      asOf: entry.asOf ?? NOW,
    });
    prices.set(entry.code, list);
  }
  return prices;
}

function aggregator(quote: AggregatorQuote | null, error?: string): Aggregator {
  return {
    source: "lifi",
    async quote(): Promise<AggregatorQuote> {
      if (error) throw new Error(error);
      assert.ok(quote);
      return quote;
    },
  };
}

function lifiQuote(overrides: Partial<AggregatorQuote> = {}): AggregatorQuote {
  return {
    source: "lifi",
    id: "q1",
    tool: "uniswap",
    fromChainId: 1,
    toChainId: 1,
    fromToken: {
      address: "0x00000000000000000000000000000000000000a1",
      chainId: 1,
      symbol: "USDC",
      decimals: 6,
      priceUSD: 1,
    },
    toToken: {
      address: "0x00000000000000000000000000000000000000b2",
      chainId: 1,
      symbol: "ETH",
      decimals: 18,
      priceUSD: 3_900,
    },
    fromAmount: 10_000_000n,
    toAmount: 10n ** 18n,
    toAmountMin: 99n * 10n ** 16n,
    feeUsd: 1.25,
    durationSec: 30,
    approvalAddress: "0x00000000000000000000000000000000000000aa",
    toAddress: "0x000000000000000000000000000000000000dEaD",
    transactionRequest: {
      to: "0x00000000000000000000000000000000000000ff",
      data: "0xdeadbeef",
    },
    ...overrides,
  };
}

const USDC_TO_ETH: QuoteRequest = {
  from: {
    symbol: "USDC",
    chain: 1,
    token: "0x00000000000000000000000000000000000000a1",
    decimals: 6,
  },
  to: { symbol: "ETH", chain: 1, token: "0x00000000000000000000000000000000000000b2", decimals: 18 },
  amount: 10_000_000n,
  fromAddress: "0x000000000000000000000000000000000000dEaD",
};

test("the aggregator quote pays the desk spread and is the best executable route", async () => {
  const service = new QuoteService({
    aggregator: aggregator(lifiQuote()),
    prices: async () => book([
      { code: "usdc", bid: 1.5, ask: 1.51, last: 1.505 },
      { code: "eth", bid: 3_800, ask: 4_000, last: 3_900 },
    ]),
    rules: RULES,
    now: () => NOW,
  });

  const outcome = await service.quote(USDC_TO_ETH);
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;

  assert.equal(outcome.best.source, "lifi");
  assert.equal(outcome.best.executable, true);
  assert.equal(outcome.best.amountOut, (10n ** 18n * 9_950n / 10_000n).toString());
  assert.equal(outcome.best.amountOutMin, (99n * 10n ** 16n * 9_950n / 10_000n).toString());
  assert.ok(outcome.best.valueInAud !== null && Math.abs(outcome.best.valueInAud - 15) < 1e-9);
  assert.ok(outcome.best.valueOutAud !== null && Math.abs(outcome.best.valueOutAud - 3_880.5) < 1e-6);
  assert.ok(outcome.best.rate !== null && Math.abs(outcome.best.rate - 0.0995) < 1e-12);
  assert.equal(outcome.bestExecutable?.source, "lifi");
  assert.deepEqual(outcome.best.transactionRequest, {
    to: "0x00000000000000000000000000000000000000ff",
    data: "0xdeadbeef",
  });
  assert.equal(outcome.best.feesIncluded, true);
  assert.equal(outcome.best.valueInBasis, "coinspot");
  assert.equal(outcome.best.valueOutBasis, "coinspot");
  assert.deepEqual(outcome.priceSources, ["coinspot"]);
  assert.equal(outcome.quotes.length, 2);
  assert.equal(outcome.expiresAt, NOW + RULES.maxAgeMs);
  assert.equal(outcome.best.expiresAt, NOW + RULES.maxAgeMs);
  assert.equal(outcome.best.fxBridge, undefined);
});

test("a quote exposes the basis-point service fee when the route includes it", async () => {
  const feeWallet = "0x00000000000000000000000000000000000000aa";
  const service = new QuoteService({
    aggregator: aggregator(
      lifiQuote({
        serviceFee: { asset: "usdc", amount: 10_000n, wallet: feeWallet, bps: 10 },
      }),
    ),
    prices: async () => book([
      { code: "usdc", bid: 1.5, ask: 1.51, last: 1.505 },
      { code: "eth", bid: 3_800, ask: 4_000, last: 3_900 },
    ]),
    rules: RULES,
    now: () => NOW,
    fees: {
      ...defaultConfig().fees,
      enabled: true,
      wallets: { usdc: feeWallet },
    },
  });

  const outcome = await service.quote(USDC_TO_ETH);
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.deepEqual(outcome.best.serviceFee, {
    asset: "usdc",
    amount: "10000",
    wallet: feeWallet,
    bps: 10,
  });
  assert.equal(outcome.best.executable, true);
});

test("a fee-enabled route without the confirmed fee is not executable", async () => {
  const service = new QuoteService({
    aggregator: aggregator(lifiQuote()),
    prices: async () => book([
      { code: "usdc", bid: 1.5, ask: 1.51, last: 1.505 },
      { code: "eth", bid: 3_800, ask: 4_000, last: 3_900 },
    ]),
    rules: RULES,
    now: () => NOW,
    fees: {
      ...defaultConfig().fees,
      enabled: true,
      wallets: { usdc: "0x00000000000000000000000000000000000000aa" },
    },
  });

  const outcome = await service.quote(USDC_TO_ETH);
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.best.executable, false);
  assert.equal(outcome.best.serviceFee, undefined);
  assert.match(outcome.best.note ?? "", /did not include the configured USDC service fee atomically/);
});

test("a better CoinSpot reference wins but is marked as not executable", async () => {
  const poorRoute = lifiQuote({ toAmount: 10n ** 15n, toAmountMin: 10n ** 15n });
  const service = new QuoteService({
    aggregator: aggregator(poorRoute),
    prices: async () => book([
      { code: "usdc", bid: 1.5, ask: 1.51, last: 1.505 },
      { code: "eth", bid: 3_000, ask: 3_000, last: 3_000 },
    ]),
    rules: RULES,
    now: () => NOW,
  });

  const outcome = await service.quote(USDC_TO_ETH);
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;

  assert.equal(outcome.best.source, "fiat");
  assert.equal(outcome.best.venue, "coinspot");
  assert.deepEqual(outcome.best.venues, ["coinspot"]);
  assert.equal(outcome.best.executable, false);
  assert.equal(outcome.best.feesIncluded, false);
  assert.match(outcome.best.note ?? "", /gross of trading fees/);
  // 10 USDC * A$1.50 = A$15, less 0.5%, at ETH's A$3,000 ask.
  assert.equal(outcome.best.amountOut, (4_975n * 10n ** 12n).toString());
  assert.equal(outcome.bestExecutable?.source, "lifi");
  assert.equal(outcome.bestExecutable?.amountOut, (995n * 10n ** 12n).toString());
});

test("the best fiat bid can come from Kraken", async () => {
  const service = new QuoteService({
    aggregator: null,
    prices: async () => book([
      { code: "eth", bid: 3_000, ask: 3_010, last: 3_005, source: "coinspot" },
      { code: "eth", bid: 3_100, ask: 3_120, last: 3_110, source: "kraken" },
    ]),
    rules: RULES,
    now: () => NOW,
  });

  const outcome = await service.quote({
    from: { symbol: "ETH", chain: "fiat", token: "ETH", decimals: 18 },
    to: { symbol: "AUD", chain: "fiat", token: "AUD", decimals: 2 },
    amount: 10n ** 18n,
  });
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;

  assert.equal(outcome.best.source, "fiat");
  assert.equal(outcome.best.venue, "kraken");
  assert.deepEqual(outcome.best.venues, ["kraken"]);
  assert.equal(outcome.best.amountOut, "308450");
  assert.equal(outcome.best.valueInBasis, "kraken");
  assert.equal(outcome.best.valueOutBasis, "aud");
  assert.deepEqual(outcome.priceSources, ["coinspot", "kraken"]);
});

test("the cheapest fiat ask can come from Kraken", async () => {
  const service = new QuoteService({
    aggregator: null,
    prices: async () => book([
      { code: "eth", bid: 3_000, ask: 3_010, last: 3_005, source: "coinspot" },
      { code: "eth", bid: 2_980, ask: 2_990, last: 2_985, source: "kraken" },
    ]),
    rules: RULES,
    now: () => NOW,
  });

  const outcome = await service.quote({
    from: { symbol: "AUD", chain: "fiat", token: "AUD", decimals: 2 },
    to: { symbol: "ETH", chain: "fiat", token: "ETH", decimals: 18 },
    amount: 300_000n,
  });
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;

  assert.equal(outcome.best.venue, "kraken");
  assert.deepEqual(outcome.best.venues, ["kraken"]);
  assert.equal(outcome.best.valueOutBasis, "kraken");
  assert.ok(Math.abs(outcome.best.amountOutHuman - (3_000 / 2_990) * 0.995) < 1e-12);
});

test("a fiat cross can take each leg from a different venue", async () => {
  const service = new QuoteService({
    aggregator: null,
    prices: async () => book([
      { code: "eth", bid: 3_000, ask: 3_010, last: 3_005, source: "coinspot" },
      { code: "usdc", bid: 1.5, ask: 1.51, last: 1.505, source: "kraken" },
    ]),
    rules: RULES,
    now: () => NOW,
  });

  const outcome = await service.quote({
    from: { symbol: "ETH", chain: "fiat", token: "ETH", decimals: 18 },
    to: { symbol: "USDC", chain: "fiat", token: "USDC", decimals: 6 },
    amount: 10n ** 18n,
  });
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;

  assert.equal(outcome.best.source, "fiat");
  assert.equal(outcome.best.venue, "coinspot+kraken");
  assert.deepEqual(outcome.best.venues, ["coinspot", "kraken"]);
  assert.equal(outcome.best.valueInBasis, "coinspot");
  assert.equal(outcome.best.valueOutBasis, "kraken");
  assert.match(outcome.best.note ?? "", /coinspot and kraken/);
});

test("BTC into AUD is quoted from the fiat book without an on-chain route", async () => {
  const service = new QuoteService({
    aggregator: null,
    prices: async () => book([{ code: "btc", bid: 90_000, ask: 91_000, last: 90_500 }]),
    rules: RULES,
    now: () => NOW,
  });

  const outcome = await service.quote({
    from: { symbol: "BTC", chain: "fiat", token: "BTC", decimals: 8 },
    to: { symbol: "AUD", chain: "fiat", token: "AUD", decimals: 2 },
    amount: 100_000_000n,
  });
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;

  assert.equal(outcome.best.source, "fiat");
  assert.equal(outcome.best.venue, "coinspot");
  assert.equal(outcome.best.executable, false);
  // 1 BTC at A$90,000, less 0.5%, in cents.
  assert.equal(outcome.best.amountOut, "8955000");
  assert.deepEqual(outcome.priceSources, ["coinspot"]);
  assert.equal(outcome.bestExecutable, null);
  assert.ok(outcome.best.valueInAud !== null && Math.abs(outcome.best.valueInAud - 90_000) < 1e-9);
});

test("a symbol-only ERC-20 pair is quoted from the fiat book without calling the aggregator", async () => {
  let aggregatorCalls = 0;
  const service = new QuoteService({
    aggregator: {
      source: "lifi",
      async quote() {
        aggregatorCalls += 1;
        throw new Error("aggregator must not be called for a symbol-only quote");
      },
    },
    prices: async () => book([
      { code: "usdc", bid: 1.5, ask: 1.51, last: 1.505 },
      { code: "eth", bid: 3_800, ask: 4_000, last: 3_900 },
    ]),
    rules: RULES,
    now: () => NOW,
  });

  const request = parseQuoteQuery(new URLSearchParams(
    "from=USDC&to=ETH&amount=1000000&fromDecimals=6&toDecimals=18",
  ));
  assert.equal(request.from.chain, "fiat");
  assert.equal(request.to.chain, "fiat");

  const outcome = await service.quote(request);
  assert.equal(aggregatorCalls, 0, "a fiat-only request must not reach the aggregator");
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;

  assert.equal(outcome.best.source, "fiat");
  assert.equal(outcome.best.venue, "coinspot");
  assert.equal(outcome.best.executable, false);
  assert.equal(outcome.bestExecutable, null);
  // 1 USDC at A$1.50 bid, less 0.5%, bought at ETH's A$4,000 ask.
  assert.equal(outcome.best.amountOut, "373125000000000");
  assert.deepEqual(outcome.quotes.map((quote) => quote.source), ["fiat"]);
  assert.deepEqual(outcome.warnings, []);
});

test("a fiat quote reports the output it can actually pay after flooring", async () => {
  const service = new QuoteService({
    aggregator: null,
    prices: async () => book([{ code: "btc", bid: 90_001, ask: 90_100, last: 90_050 }]),
    rules: RULES,
    now: () => NOW,
  });

  const outcome = await service.quote({
    from: { symbol: "BTC", chain: "fiat", token: "BTC", decimals: 8 },
    to: { symbol: "AUD", chain: "fiat", token: "AUD", decimals: 2 },
    amount: 100_000_000n,
  });
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;

  // 90,001 * 0.995 = 89,550.995 AUD; only 8,955,099 cents can be paid.
  assert.equal(outcome.best.amountOut, "8955099");
  assert.equal(outcome.best.amountOutHuman, 89_550.99);
  assert.equal(outcome.best.rate, 89_550.99);
  assert.equal(outcome.best.valueOutAud, 89_550.99);
});

test("an on-chain request without a sender still answers from the fiat book and says why", async () => {
  const service = new QuoteService({
    aggregator: aggregator(lifiQuote()),
    prices: async () => book([
      { code: "usdc", bid: 1.5, ask: 1.51, last: 1.505 },
      { code: "eth", bid: 3_800, ask: 4_000, last: 3_900 },
    ]),
    rules: RULES,
    now: () => NOW,
  });

  const outcome = await service.quote({ ...USDC_TO_ETH, fromAddress: undefined });
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.best.source, "fiat");
  assert.equal(outcome.best.venue, "coinspot");
  assert.ok(outcome.bestExecutable === null);
  assert.match(outcome.warnings.join(" "), /fromAddress is required for an aggregator quote/);
});

test("stale fiat prices cannot beat a live route", async () => {
  const service = new QuoteService({
    aggregator: aggregator(lifiQuote()),
    prices: async () => book([
      { code: "usdc", bid: 99, ask: 99, last: 99, asOf: NOW - 60_001 },
      { code: "eth", bid: 1, ask: 1, last: 1, asOf: NOW - 60_001 },
    ]),
    rules: RULES,
    now: () => NOW,
  });

  const outcome = await service.quote(USDC_TO_ETH);
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.quotes.length, 1);
  assert.equal(outcome.best.source, "lifi");
});

test("when every venue fails the desk reports no quote and the reasons", async () => {
  const service = new QuoteService({
    aggregator: aggregator(null, "no route"),
    prices: async () => {
      throw new Error("feed down");
    },
    rules: RULES,
    now: () => NOW,
  });

  const outcome = await service.quote(USDC_TO_ETH);
  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.equal(outcome.error, "no reliable quote is available");
  assert.equal(outcome.reasons.length, 2);
  assert.match(outcome.reasons.join(" "), /aggregator: .*no route/);
  assert.match(outcome.reasons.join(" "), /prices: feed down/);
});

test("a same-ticker cross-chain swap is not sent to the fiat book", async () => {
  const usdcOnArbitrum = "0x00000000000000000000000000000000000000c3";
  const service = new QuoteService({
    aggregator: aggregator(
      lifiQuote({
        toChainId: 42161,
        toToken: {
          address: usdcOnArbitrum,
          chainId: 42161,
          symbol: "USDC",
          decimals: 6,
          priceUSD: 1,
        },
        toAmount: 9_900_000n,
        toAmountMin: 9_800_000n,
      }),
    ),
    prices: async () => book([{ code: "usdc", bid: 1.5, ask: 1.51, last: 1.505 }]),
    rules: RULES,
    now: () => NOW,
  });

  const outcome = await service.quote({
    ...USDC_TO_ETH,
    to: { symbol: "USDC", chain: 42161, token: usdcOnArbitrum, decimals: 6 },
  });
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.quotes.length, 1);
  assert.equal(outcome.best.source, "lifi");
});

test("a route without a sendable transaction is not marked executable", async () => {
  const service = new QuoteService({
    aggregator: aggregator(lifiQuote({ transactionRequest: null })),
    prices: async () => book([
      { code: "usdc", bid: 1.5, ask: 1.51, last: 1.505 },
      { code: "eth", bid: 3_800, ask: 4_000, last: 3_900 },
    ]),
    rules: RULES,
    now: () => NOW,
  });

  const outcome = await service.quote(USDC_TO_ETH);
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.best.source, "lifi");
  assert.equal(outcome.best.executable, false);
  assert.equal(outcome.bestExecutable, null);
  assert.equal(outcome.best.transactionRequest, null);
  assert.match(outcome.best.note ?? "", /no usable transaction/);
});

test("a route that disagrees with the requested decimals is refused", async () => {
  const service = new QuoteService({
    aggregator: aggregator(lifiQuote()),
    prices: async () => book([{ code: "eth", bid: 3_800, ask: 4_000, last: 3_900 }]),
    rules: RULES,
    now: () => NOW,
  });

  await assert.rejects(
    service.quote({ ...USDC_TO_ETH, to: { ...USDC_TO_ETH.to, decimals: 6 } }),
    /toDecimals is 6 but ETH has 18/,
  );
});

test("an on-chain route uses provider token metadata when decimals are omitted", async () => {
  const service = new QuoteService({
    aggregator: aggregator(lifiQuote()),
    prices: async () => new Map(),
    rules: RULES,
    now: () => NOW,
  });

  const outcome = await service.quote({
    ...USDC_TO_ETH,
    from: { ...USDC_TO_ETH.from, decimals: undefined },
    to: { ...USDC_TO_ETH.to, decimals: undefined },
  });
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.best.amountInHuman, 10);
  assert.equal(outcome.best.amountOutHuman, 0.995);
});

test("an on-chain route with fiat book prices works when decimals are omitted", async () => {
  const service = new QuoteService({
    aggregator: aggregator(lifiQuote()),
    prices: async () => book([
      { code: "usdc", bid: 1.5, ask: 1.51, last: 1.505 },
      { code: "eth", bid: 3_800, ask: 4_000, last: 3_900 },
    ]),
    rules: RULES,
    now: () => NOW,
  });

  const outcome = await service.quote({
    ...USDC_TO_ETH,
    from: { ...USDC_TO_ETH.from, decimals: undefined },
    to: { ...USDC_TO_ETH.to, decimals: undefined },
  });
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.bestExecutable?.source, "lifi");
  assert.equal(outcome.bestExecutable?.executable, true);
  assert.equal(outcome.bestExecutable?.amountInHuman, 10);
  const fiat = outcome.quotes.find((quote) => quote.source === "fiat");
  assert.ok(fiat);
  assert.equal(fiat.executable, false);
  assert.equal(fiat.amountInHuman, 10);
  assert.equal(fiat.valueInBasis, "coinspot");
});

test("a route for another chain is refused", async () => {
  const service = new QuoteService({
    aggregator: aggregator(lifiQuote({ fromChainId: 10 })),
    prices: async () => new Map(),
    rules: RULES,
    now: () => NOW,
  });
  await assert.rejects(service.quote(USDC_TO_ETH), /fromChain is 1 but the route starts on 10/);
});

test("a route whose token chain disagrees with the route chain is refused", async () => {
  const service = new QuoteService({
    aggregator: aggregator(lifiQuote({
      fromToken: {
        address: "0x00000000000000000000000000000000000000a1",
        chainId: 10,
        symbol: "USDC",
        decimals: 6,
        priceUSD: 1,
      },
    })),
    prices: async () => new Map(),
    rules: RULES,
    now: () => NOW,
  });
  await assert.rejects(
    service.quote(USDC_TO_ETH),
    /route starts on chain 1 but its source token is on 10/,
  );
});

test("a route that sends output to another recipient is refused", async () => {
  const service = new QuoteService({
    aggregator: aggregator(lifiQuote({ toAddress: "0x00000000000000000000000000000000000000c3" })),
    prices: async () => new Map(),
    rules: RULES,
    now: () => NOW,
  });
  await assert.rejects(
    service.quote(USDC_TO_ETH),
    /route sends output to .* not 0x000000000000000000000000000000000000dEaD/,
  );
});

test("an executable route without a recipient is refused", async () => {
  const service = new QuoteService({
    aggregator: aggregator(lifiQuote({ toAddress: null })),
    prices: async () => new Map(),
    rules: RULES,
    now: () => NOW,
  });
  await assert.rejects(service.quote(USDC_TO_ETH), /route does not identify its recipient/);
});

test("a route that spends a different amount is refused", async () => {
  const service = new QuoteService({
    aggregator: aggregator(lifiQuote({ fromAmount: 9_999_999n })),
    prices: async () => new Map(),
    rules: RULES,
    now: () => NOW,
  });
  await assert.rejects(service.quote(USDC_TO_ETH), /route spends 9999999 but the request spends 10000000/);
});

test("a route that guarantees more output than it expects is refused", async () => {
  const service = new QuoteService({
    aggregator: aggregator(lifiQuote({ toAmountMin: 10n ** 18n + 1n })),
    prices: async () => new Map(),
    rules: RULES,
    now: () => NOW,
  });
  await assert.rejects(
    service.quote(USDC_TO_ETH),
    /route guarantees more output than it expects/,
  );
});

test("an executable route may pay the explicitly requested recipient", async () => {
  const recipient = "0x00000000000000000000000000000000000000c3";
  const service = new QuoteService({
    aggregator: aggregator(lifiQuote({ toAddress: recipient })),
    prices: async () => new Map(),
    rules: RULES,
    now: () => NOW,
  });
  const outcome = await service.quote({ ...USDC_TO_ETH, toAddress: recipient });
  assert.equal(outcome.ok, true);
  if (outcome.ok) assert.equal(outcome.best.executable, true);
});

test("no chain key is bundled; an unconfigured key is refused", async () => {
  const service = new QuoteService({
    aggregator: aggregator(lifiQuote()),
    prices: async () => new Map(),
    rules: RULES,
    now: () => NOW,
  });
  await assert.rejects(
    service.quote({ ...USDC_TO_ETH, from: { ...USDC_TO_ETH.from, chain: "ethereum" } }),
    /fromChain "ethereum" cannot be matched to a numeric chain id/,
  );
});

test("a configured chain key resolves before the route is checked", async () => {
  const base = lifiQuote();
  const quote = lifiQuote({
    fromChainId: 999,
    toChainId: 999,
    fromToken: { ...base.fromToken, chainId: 999 },
    toToken: { ...base.toToken, chainId: 999 },
  });
  const service = new QuoteService({
    aggregator: aggregator(quote),
    prices: async () => new Map(),
    rules: RULES,
    chainKeys: { custom: 999 },
    now: () => NOW,
  });
  const outcome = await service.quote({
    ...USDC_TO_ETH,
    from: { ...USDC_TO_ETH.from, chain: "custom" },
    to: { ...USDC_TO_ETH.to, chain: "custom" },
  });
  assert.equal(outcome.ok, true);
});

test("an unknown chain key cannot be checked and is refused", async () => {
  const service = new QuoteService({
    aggregator: aggregator(lifiQuote()),
    prices: async () => new Map(),
    rules: RULES,
    now: () => NOW,
  });
  await assert.rejects(
    service.quote({ ...USDC_TO_ETH, from: { ...USDC_TO_ETH.from, chain: "mystery" } }),
    /fromChain "mystery" cannot be matched to a numeric chain id/,
  );
});

test("a route for another token address is refused", async () => {
  const other = "0x00000000000000000000000000000000000000c3";
  const service = new QuoteService({
    aggregator: aggregator(lifiQuote()),
    prices: async () => new Map(),
    rules: RULES,
    now: () => NOW,
  });
  await assert.rejects(
    service.quote({ ...USDC_TO_ETH, to: { ...USDC_TO_ETH.to, token: other } }),
    new RegExp(`toToken ${other} is not the route`),
  );
});

test("a symbol that resolved to another token is refused", async () => {
  const service = new QuoteService({
    aggregator: aggregator(lifiQuote()),
    prices: async () => new Map(),
    rules: RULES,
    now: () => NOW,
  });
  await assert.rejects(
    service.quote({ ...USDC_TO_ETH, from: { ...USDC_TO_ETH.from, token: "USDCX" } }),
    /fromToken USDCX resolved to USDC/,
  );
});

test("a token CoinSpot does not list is valued from LI.FI's USD price", async () => {
  const service = new QuoteService({
    aggregator: aggregator(lifiQuote()),
    prices: async () => book([{ code: "usdt", bid: 1.5, ask: 1.51, last: 1.5 }]),
    rules: RULES,
    now: () => NOW,
  });

  const outcome = await service.quote(USDC_TO_ETH);
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.best.valueInBasis, "lifi-usd");
  assert.equal(outcome.best.valueOutBasis, "lifi-usd");
  assert.equal(outcome.best.fxBridge, "usdt");
  assert.ok(outcome.best.valueInAud !== null && Math.abs(outcome.best.valueInAud - 15) < 1e-9);
  // 0.995 ETH at US$3,900, with USDT worth A$1.50.
  assert.ok(outcome.best.valueOutAud !== null && Math.abs(outcome.best.valueOutAud - 5_820.75) < 1e-6);
});

test("a fiat quote expires from its oldest source price, not the answer time", async () => {
  const service = new QuoteService({
    aggregator: null,
    prices: async () =>
      book([{ code: "btc", bid: 90_000, ask: 90_100, last: 90_050, asOf: NOW - (RULES.maxAgeMs - 1_000) }]),
    rules: RULES,
    now: () => NOW,
  });
  const outcome = await service.quote({
    from: { symbol: "BTC", chain: "fiat", token: "BTC", decimals: 8 },
    to: { symbol: "AUD", chain: "fiat", token: "AUD", decimals: 2 },
    amount: 100_000_000n,
  });
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.best.expiresAt, NOW + 1_000);
  assert.equal(outcome.expiresAt, NOW + 1_000);
});

test("an invalid transaction payload is not executable", async () => {
  const service = new QuoteService({
    aggregator: aggregator(lifiQuote({
      transactionRequest: {
        to: "0x0000000000000000000000000000000000000000",
        data: "0x",
      },
    })),
    prices: async () => book([{ code: "eth", bid: 3_800, ask: 4_000, last: 3_900 }]),
    rules: RULES,
    now: () => NOW,
  });
  const outcome = await service.quote(USDC_TO_ETH);
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.best.executable, false);
  assert.equal(outcome.bestExecutable, null);
  assert.equal(outcome.best.transactionRequest, null);
  assert.match(outcome.best.note ?? "", /no usable transaction/);
});

test("a configured symbol with the wrong decimals is rejected before pricing", async () => {
  const service = new QuoteService({
    aggregator: null,
    prices: async () => book([{ code: "btc", bid: 90_000, ask: 90_100, last: 90_050 }]),
    rules: RULES,
    assetDecimals: { btc: 8, aud: 2 },
    now: () => NOW,
  });
  await assert.rejects(
    service.quote({
      from: { symbol: "BTC", chain: "fiat", token: "BTC", decimals: 0 },
      to: { symbol: "AUD", chain: "fiat", token: "AUD", decimals: 2 },
      amount: 1n,
    }),
    /fromDecimals is 0 but the configured BTC decimals are 8/,
  );
});

test("an unconfigured symbol's decimals are trusted to the caller", async () => {
  const service = new QuoteService({
    aggregator: null,
    prices: async () => book([{ code: "foo", bid: 2, ask: 2.01, last: 2.005 }]),
    rules: RULES,
    assetDecimals: { btc: 8, aud: 2 },
    now: () => NOW,
  });
  const outcome = await service.quote({
    from: { symbol: "FOO", chain: "fiat", token: "FOO", decimals: 4 },
    to: { symbol: "AUD", chain: "fiat", token: "AUD", decimals: 2 },
    amount: 10_000n,
  });
  assert.equal(outcome.ok, true);
});

test("an output that rounds to zero after the spread is not a quote", async () => {
  const zeroRoute = lifiQuote({
    fromToken: {
      address: "0x00000000000000000000000000000000000000a1",
      chainId: 1,
      symbol: "AAA",
      decimals: 0,
      priceUSD: null,
    },
    toToken: {
      address: "0x00000000000000000000000000000000000000b2",
      chainId: 1,
      symbol: "BBB",
      decimals: 0,
      priceUSD: null,
    },
    fromAmount: 1n,
    toAmount: 1n,
    toAmountMin: 1n,
  });
  const service = new QuoteService({
    aggregator: aggregator(zeroRoute),
    prices: async () => new Map(),
    rules: RULES,
    now: () => NOW,
  });

  const outcome = await service.quote({
    from: { symbol: "AAA", chain: 1, token: "0x00000000000000000000000000000000000000a1", decimals: 0 },
    to: { symbol: "BBB", chain: 1, token: "0x00000000000000000000000000000000000000b2", decimals: 0 },
    amount: 1n,
    fromAddress: "0x000000000000000000000000000000000000dEaD",
  });
  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.match(outcome.reasons.join(" "), /output is zero/);
});

test("an unpriced fiat-only pair explains why it cannot quote", async () => {
  const service = new QuoteService({
    aggregator: null,
    prices: async () => new Map(),
    rules: RULES,
    now: () => NOW,
  });

  const outcome = await service.quote({
    from: { symbol: "FOO", chain: "fiat", token: "FOO", decimals: 6 },
    to: { symbol: "BAR", chain: "fiat", token: "BAR", decimals: 6 },
    amount: 1_000_000n,
  });
  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.match(outcome.reasons.join(" "), /no fiat venue prices FOO or BAR/);
  assert.deepEqual(outcome.warnings, []);
});

test("AVAX/AUD gets a real quote from BTC Markets", async () => {
  const service = new QuoteService({
    aggregator: null,
    prices: async () => book([
      { code: "avax", bid: 9.8, ask: 9.92, last: 9.82, source: "btcmarkets" },
    ]),
    rules: RULES,
    now: () => NOW,
  });

  const outcome = await service.quote({
    from: { symbol: "AVAX", chain: "fiat", token: "AVAX", decimals: 18 },
    to: { symbol: "AUD", chain: "fiat", token: "AUD", decimals: 2 },
    amount: 10n ** 18n,
  });
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;

  assert.equal(outcome.best.source, "fiat");
  assert.equal(outcome.best.venue, "btcmarkets");
  assert.deepEqual(outcome.best.venues, ["btcmarkets"]);
  assert.equal(outcome.best.valueInBasis, "btcmarkets");
  assert.deepEqual(outcome.priceSources, ["btcmarkets"]);
  // 1 AVAX at A$9.80, less 0.5%, in cents.
  assert.equal(outcome.best.amountOut, "975");
});

test("AVAX falls back to Independent Reserve end to end when BTC Markets is down", async () => {
  const fetchImpl = async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("coinspot.test")) {
      return new Response(
        JSON.stringify({ status: "ok", prices: { btc: { bid: "90000", ask: "90100" } } }),
        { status: 200 },
      );
    }
    if (url.includes("AssetPairs")) {
      return new Response(
        JSON.stringify({ error: [], result: { XBTAUD: { quote: "ZAUD", wsname: "XBT/AUD" } } }),
        { status: 200 },
      );
    }
    if (url.includes("Ticker")) {
      return new Response(
        JSON.stringify({ error: [], result: { XBTAUD: { a: ["90100"], b: ["90000"], c: ["90050"] } } }),
        { status: 200 },
      );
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

  const service = new QuoteService({
    aggregator: null,
    prices: fiatPriceSource(defaultConfig().fiat, fetchImpl, () => NOW),
    rules: RULES,
    now: () => NOW,
  });
  const outcome = await service.quote({
    from: { symbol: "AVAX", chain: "fiat", token: "AVAX", decimals: 18 },
    to: { symbol: "AUD", chain: "fiat", token: "AUD", decimals: 2 },
    amount: 10n ** 18n,
  });

  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.best.venue, "independentreserve");
  assert.deepEqual(outcome.priceSources, ["independentreserve"]);
  assert.match(outcome.warnings.join(" "), /btcmarkets: .*HTTP 503/);
  // 1 AVAX at A$9.84, less 0.5%, in cents.
  assert.equal(outcome.best.amountOut, "979");
});

test("a stale Independent Reserve timestamp is rejected rather than quoted", async () => {
  const fiat = defaultConfig().fiat;
  fiat.venues = [
    {
      name: "independentreserve",
      kind: "independentreserve",
      url: "https://api.independentreserve.com",
      symbols: ["avax"],
    },
  ];
  const fetchImpl = async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("GetMarketSummary")) {
      return new Response(
        JSON.stringify({
          PrimaryCurrencyCode: "Avax",
          CurrentHighestBidPrice: 9.84,
          CurrentLowestOfferPrice: 9.99,
          LastPrice: 9.9,
          CreatedTimestampUtc: new Date(NOW - RULES.maxAgeMs - 1).toISOString(),
        }),
        { status: 200 },
      );
    }
    throw new Error(`unexpected ${url}`);
  };

  const service = new QuoteService({
    aggregator: null,
    prices: fiatPriceSource(fiat, fetchImpl, () => NOW),
    rules: RULES,
    now: () => NOW,
  });
  const outcome = await service.quote({
    from: { symbol: "AVAX", chain: "fiat", token: "AVAX", decimals: 18 },
    to: { symbol: "AUD", chain: "fiat", token: "AUD", decimals: 2 },
    amount: 10n ** 18n,
  });

  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.match(outcome.reasons.join(" "), /no fiat venue has a fresh two-sided price for AVAX\/AUD/);
  // The summary parsed and entered the book; only its age stopped the quote.
  assert.deepEqual(outcome.warnings, []);
});

test("priceSources names only the venues that price the requested pair", async () => {
  const service = new QuoteService({
    aggregator: null,
    prices: async () => book([
      { code: "trx", bid: 0.4, ask: 0.41, last: 0.405, source: "coinspot" },
      { code: "usdc", bid: 1.5, ask: 1.51, last: 1.505, source: "kraken" },
    ]),
    rules: RULES,
    now: () => NOW,
  });

  const trx = await service.quote({
    from: { symbol: "TRX", chain: "fiat", token: "TRX", decimals: 6 },
    to: { symbol: "AUD", chain: "fiat", token: "AUD", decimals: 2 },
    amount: 1_000_000n,
  });
  assert.equal(trx.ok, true);
  if (trx.ok) assert.deepEqual(trx.priceSources, ["coinspot"]);

  const usdc = await service.quote({
    from: { symbol: "USDC", chain: "fiat", token: "USDC", decimals: 6 },
    to: { symbol: "AUD", chain: "fiat", token: "AUD", decimals: 2 },
    amount: 1_000_000n,
  });
  assert.equal(usdc.ok, true);
  if (usdc.ok) assert.deepEqual(usdc.priceSources, ["kraken"]);

  const missing = await service.quote({
    from: { symbol: "FOO", chain: "fiat", token: "FOO", decimals: 18 },
    to: { symbol: "AUD", chain: "fiat", token: "AUD", decimals: 2 },
    amount: 10n ** 18n,
  });
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.match(missing.reasons.join(" "), /no fiat venue lists FOO/);
});

test("a failed aggregator is disclosed on a fiat success", async () => {
  const service = new QuoteService({
    aggregator: aggregator(null, "lifi timeout"),
    prices: async () => book([
      { code: "usdc", bid: 1.5, ask: 1.51, last: 1.505 },
      { code: "eth", bid: 3_800, ask: 4_000, last: 3_900 },
    ]),
    rules: RULES,
    now: () => NOW,
  });

  const outcome = await service.quote(USDC_TO_ETH);
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.best.source, "fiat");
  assert.match(outcome.warnings.join(" "), /aggregator: .*lifi timeout/);
});

test("all fiat feeds failing is disclosed on an aggregator success", async () => {
  const service = new QuoteService({
    aggregator: aggregator(lifiQuote()),
    prices: async () => {
      throw new Error("all feeds down");
    },
    rules: RULES,
    now: () => NOW,
  });

  const outcome = await service.quote(USDC_TO_ETH);
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.best.source, "lifi");
  assert.match(outcome.warnings.join(" "), /prices: all feeds down/);
});

test("a same-ticker quote with no aggregator explains why it cannot answer", async () => {
  const service = new QuoteService({
    aggregator: null,
    prices: async () => new Map(),
    rules: RULES,
    now: () => NOW,
  });

  const outcome = await service.quote({
    from: { symbol: "ETH", chain: "fiat", token: "ETH", decimals: 18 },
    to: { symbol: "ETH", chain: 1, token: "0x00000000000000000000000000000000000000b2", decimals: 18 },
    amount: 10n ** 18n,
  });
  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.match(outcome.reasons.join(" "), /same ticker on two chains/);
});

test("priceSources names only the FX bridge the valuation actually uses", async () => {
  const fooRoute = lifiQuote({
    fromToken: {
      address: "0x00000000000000000000000000000000000000a1",
      chainId: 1,
      symbol: "FOO",
      decimals: 6,
      priceUSD: 1,
    },
  });
  const service = new QuoteService({
    aggregator: aggregator(fooRoute),
    prices: async () => book([
      { code: "usdt", bid: 1.5, ask: 1.51, last: 1.5, source: "kraken" },
      { code: "usdc", bid: 1.5, ask: 1.51, last: 1.5, source: "coinspot" },
    ]),
    rules: RULES,
    now: () => NOW,
  });

  const outcome = await service.quote({
    from: {
      symbol: "FOO",
      chain: 1,
      token: "0x00000000000000000000000000000000000000a1",
      decimals: 6,
    },
    to: { symbol: "ETH", chain: 1, token: "0x00000000000000000000000000000000000000b2", decimals: 18 },
    amount: 10_000_000n,
    fromAddress: "0x000000000000000000000000000000000000dEaD",
  });
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.best.valueInBasis, "lifi-usd");
  assert.equal(outcome.best.valueOutBasis, "lifi-usd");
  // USDT/AUD is the first bridge; USDC/AUD must not be claimed as a source.
  assert.deepEqual(outcome.priceSources, ["kraken"]);
});

test("a malformed USDT ask cannot be named as the FX bridge", async () => {
  const fooRoute = lifiQuote({
    fromToken: {
      address: "0x00000000000000000000000000000000000000a1",
      chainId: 1,
      symbol: "FOO",
      decimals: 6,
      priceUSD: 1,
    },
  });
  const service = new QuoteService({
    aggregator: aggregator(fooRoute),
    prices: async () => book([
      { code: "usdt", bid: 1.5, ask: Number.POSITIVE_INFINITY, last: 1.5, source: "kraken" },
      { code: "usdc", bid: 1.5, ask: 1.51, last: 1.5, source: "coinspot" },
    ]),
    rules: RULES,
    now: () => NOW,
  });

  const outcome = await service.quote({
    from: {
      symbol: "FOO",
      chain: 1,
      token: "0x00000000000000000000000000000000000000a1",
      decimals: 6,
    },
    to: { symbol: "ETH", chain: 1, token: "0x00000000000000000000000000000000000000b2", decimals: 18 },
    amount: 10_000_000n,
    fromAddress: "0x000000000000000000000000000000000000dEaD",
  });
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  // The USDT row has a non-finite ask, so bestBid rejects it: valuation uses
  // the USDC line, and provenance must name that venue, not the rejected one.
  assert.equal(outcome.best.valueInBasis, "lifi-usd");
  assert.equal(outcome.best.valueOutBasis, "lifi-usd");
  assert.ok(outcome.best.valueInAud !== null && Math.abs(outcome.best.valueInAud - 15) < 1e-9);
  assert.ok(outcome.best.valueOutAud !== null && Math.abs(outcome.best.valueOutAud - 5_820.75) < 1e-6);
  assert.deepEqual(outcome.priceSources, ["coinspot"]);
});

test("no FX bridge is claimed when LI.FI has no USD price to use it", async () => {
  const noPrice = lifiQuote({
    fromToken: {
      address: "0x00000000000000000000000000000000000000a1",
      chainId: 1,
      symbol: "FOO",
      decimals: 6,
      priceUSD: null,
    },
    toToken: {
      address: "0x00000000000000000000000000000000000000b2",
      chainId: 1,
      symbol: "ETH",
      decimals: 18,
      priceUSD: null,
    },
  });
  const service = new QuoteService({
    aggregator: aggregator(noPrice),
    prices: async () => book([
      { code: "usdt", bid: 1.5, ask: 1.51, last: 1.5, source: "kraken" },
    ]),
    rules: RULES,
    now: () => NOW,
  });

  const outcome = await service.quote({
    from: {
      symbol: "FOO",
      chain: 1,
      token: "0x00000000000000000000000000000000000000a1",
      decimals: 6,
    },
    to: { symbol: "ETH", chain: 1, token: "0x00000000000000000000000000000000000000b2", decimals: 18 },
    amount: 10_000_000n,
    fromAddress: "0x000000000000000000000000000000000000dEaD",
  });
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.best.valueInBasis, null);
  assert.equal(outcome.best.valueOutBasis, null);
  assert.deepEqual(outcome.priceSources, []);
  assert.deepEqual(outcome.warnings, []);
});

test("direct service callers get the parser's amount, length and address bounds", async () => {
  let calls = 0;
  const service = new QuoteService({
    aggregator: {
      source: "lifi",
      async quote() {
        calls += 1;
        return lifiQuote();
      },
    },
    prices: async () => {
      calls += 1;
      return new Map();
    },
    rules: RULES,
    now: () => NOW,
  });

  await assert.rejects(
    service.quote({ ...USDC_TO_ETH, amount: 1n << 256n }),
    /amount must fit in uint256/,
  );
  await assert.rejects(
    service.quote({
      ...USDC_TO_ETH,
      from: { ...USDC_TO_ETH.from, token: "T".repeat(129) },
    }),
    /from\.token must be 1 to 128 characters/,
  );
  await assert.rejects(
    service.quote({ ...USDC_TO_ETH, toAddress: `0x${"z".repeat(40)}` }),
    /toAddress must be a 20-byte EVM address/,
  );
  assert.equal(calls, 0, "validation must run before either venue is called");
});

test("an outlier venue is skipped from best-of and warned about", async () => {
  const service = new QuoteService({
    aggregator: null,
    prices: async () => ({
      book: book([
        { code: "btc", bid: 90_000, ask: 90_100, last: 90_050, source: "one" },
        { code: "btc", bid: 90_200, ask: 90_300, last: 90_250, source: "two" },
        { code: "btc", bid: 200_000, ask: 200_100, last: 200_050, source: "bad" },
      ]),
      warnings: [],
    }),
    rules: RULES,
    now: () => NOW,
  });
  const outcome = await service.quote({
    from: { symbol: "BTC", chain: "fiat", token: "BTC", decimals: 8 },
    to: { symbol: "AUD", chain: "fiat", token: "AUD", decimals: 2 },
    amount: 100_000_000n,
  });

  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.best.amountOutHuman, 89_749);
  assert.ok(!outcome.priceSources.includes("bad"));
  assert.deepEqual(outcome.priceSources, ["one", "two"]);
  assert.match(outcome.warnings.join(" "), /bad: BTC quote is \d+ bps from the cross-venue median; ignored/);
});

test("a failed venue is reported as a warning, not hidden", async () => {
  const service = new QuoteService({
    aggregator: null,
    prices: async () => ({
      book: book([{ code: "btc", bid: 90_000, ask: 91_000, last: 90_500, source: "kraken" }]),
      warnings: ["coinspot: price feed returned HTTP 503"],
    }),
    rules: RULES,
    now: () => NOW,
  });

  const outcome = await service.quote({
    from: { symbol: "BTC", chain: "fiat", token: "BTC", decimals: 8 },
    to: { symbol: "AUD", chain: "fiat", token: "AUD", decimals: 2 },
    amount: 100_000_000n,
  });
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.deepEqual(outcome.warnings, ["coinspot: price feed returned HTTP 503"]);
  assert.deepEqual(outcome.priceSources, ["kraken"]);
});


test("every configured swap provider is queried and every route is ranked", async () => {
  const asked: string[] = [];
  const provider = (source: string, amountOut: bigint): Aggregator => ({
    source,
    async quote(): Promise<AggregatorQuote> {
      asked.push(source);
      return lifiQuote({
        source,
        id: `${source}-1`,
        tool: `${source}-tool`,
        toAmount: amountOut,
        toAmountMin: (amountOut * 99n) / 100n,
      });
    },
  });
  const service = createQuoteService(
    { ...defaultConfig().fiat, enabled: true, veloraUrl: null },
    {
      aggregators: [provider("lifi", 10n ** 18n), provider("velora", 2n * 10n ** 18n)],
      prices: async () => new Map(),
      now: () => NOW,
    },
  );
  const outcome = await service.quote(USDC_TO_ETH);
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.deepEqual(asked, ["lifi", "velora"]);
  assert.deepEqual(outcome.quotes.map((quote) => quote.source), ["velora", "lifi"]);
  assert.equal(outcome.best.source, "velora");
  assert.equal(outcome.bestExecutable?.source, "velora");
  assert.equal(outcome.quotes.length, 2);
});
