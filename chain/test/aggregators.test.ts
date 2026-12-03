import assert from "node:assert/strict";
import { test } from "node:test";
import { FallbackAggregator } from "../src/aggregators.ts";
import { ChainError } from "../src/errors.ts";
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

test("a fee-unaware provider is retried without the fee as a non-sendable reference", async () => {
  const seen: (bigint | undefined)[] = [];
  const provider: Aggregator = {
    source: "velora",
    async quote(request): Promise<AggregatorQuote> {
      seen.push(request.fee?.amount);
      if (request.fee) throw new ChainError("fee unsupported", "fee_unsupported");
      return quote("velora");
    },
  };
  const fee = {
    asset: "usdc",
    amount: 10_000n,
    wallet: "0x00000000000000000000000000000000000000cc",
    bps: 10,
  };

  const result = await new FallbackAggregator([provider]).quote({ ...REQUEST, fee });

  assert.deepEqual(seen, [fee.amount, undefined]);
  assert.equal(result.source, "velora");
  assert.equal(result.transactionRequest, null);
});

test("a fee-compliant executable route outranks a fee-less reference", async () => {
  const compliant = {
    ...quote("lifi"),
    serviceFee: {
      asset: "usdc",
      amount: 10_000n,
      wallet: "0x00000000000000000000000000000000000000cc",
      bps: 10,
    },
  };
  const provider: Aggregator = {
    source: "velora",
    async quote(request): Promise<AggregatorQuote> {
      if (request.fee) throw new ChainError("fee unsupported", "fee_unsupported");
      return quote("velora");
    },
  };

  const result = await new FallbackAggregator([provider, fake("lifi", compliant)]).quote({
    ...REQUEST,
    fee: compliant.serviceFee,
  });

  assert.equal(result.source, "lifi");
  assert.deepEqual(result.transactionRequest, compliant.transactionRequest);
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
