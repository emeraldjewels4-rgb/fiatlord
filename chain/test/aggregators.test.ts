import assert from "node:assert/strict";
import { test } from "node:test";
import { FallbackAggregator } from "../src/aggregators.ts";
import type { Aggregator, AggregatorQuote, AggregatorRequest } from "../src/lifi.ts";

const REQUEST: AggregatorRequest = {
  fromChain: 1,
  toChain: 1,
  fromToken: "USDC",
  toToken: "ETH",
  fromAmount: 10_000_000n,
  fromAddress: "0x000000000000000000000000000000000000dEaD",
};

function fake(source: string, outcome: AggregatorQuote | Error): Aggregator {
  return {
    source,
    async quote(): Promise<AggregatorQuote> {
      if (outcome instanceof Error) throw outcome;
      return outcome;
    },
  };
}

function quote(source: string): AggregatorQuote {
  return {
    source,
    id: `${source}-1`,
    tool: "test",
    fromChainId: 1,
    toChainId: 1,
    fromToken: { address: "0x00000000000000000000000000000000000000a1", chainId: 1, symbol: "USDC", decimals: 6, priceUSD: 1 },
    toToken: { address: "0x00000000000000000000000000000000000000b2", chainId: 1, symbol: "ETH", decimals: 18, priceUSD: 3_900 },
    fromAmount: 10_000_000n,
    toAmount: 10n ** 18n,
    toAmountMin: 99n * 10n ** 16n,
    feeUsd: 0,
    durationSec: 30,
    approvalAddress: null,
    toAddress: REQUEST.fromAddress,
    transactionRequest: {
      to: "0x00000000000000000000000000000000000000ff",
      data: "0xdeadbeef",
    },
  };
}

test("the first aggregator that answers wins", async () => {
  const fallback = new FallbackAggregator([
    fake("down", new Error("HTTP 503")),
    fake("backup", quote("backup")),
    fake("never", quote("never")),
  ]);
  assert.equal((await fallback.quote(REQUEST)).source, "backup");
});

test("an indicative quote does not stop a later executable route", async () => {
  const fallback = new FallbackAggregator([
    fake("indicative", { ...quote("indicative"), transactionRequest: null }),
    fake("executable", quote("executable")),
  ]);
  assert.equal((await fallback.quote(REQUEST)).source, "executable");
});

test("a total aggregator outage names every provider", async () => {
  const fallback = new FallbackAggregator([
    fake("one", new Error("timeout")),
    fake("two", new Error("bad route")),
  ]);
  await assert.rejects(
    fallback.quote(REQUEST),
    /no aggregator returned a route \(one: timeout; two: bad route\)/,
  );
});

test("a fallback aggregator needs at least one provider", () => {
  assert.throws(() => new FallbackAggregator([]), /at least one aggregator/);
});
