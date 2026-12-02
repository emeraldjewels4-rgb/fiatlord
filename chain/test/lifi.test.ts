import assert from "node:assert/strict";
import { test } from "node:test";
import { LifiClient } from "../src/lifi.ts";
import type { FetchLike } from "../src/fetch.ts";

const FIXTURE = {
  type: "lifi",
  id: "quote-1",
  tool: "uniswap",
  action: {
    fromToken: { address: "0xaaa", chainId: 1, symbol: "USDC", decimals: 6, priceUSD: "1.00" },
    toToken: { address: "0xbbb", chainId: 42161, symbol: "USDC", decimals: 6, priceUSD: "0.999" },
  },
  estimate: {
    toAmount: "995000",
    toAmountMin: "990000",
    executionDuration: 42,
    approvalAddress: "0x00000000000000000000000000000000000000aa",
    feeCosts: [{ amountUSD: "0.50" }, { amountUSD: "0.25" }],
    gasCosts: [{ amountUSD: "0.10" }],
  },
  transactionRequest: {
    to: "0x00000000000000000000000000000000000000ff",
    data: "0xdeadbeef",
  },
};

function responding(body: unknown, status = 200): { fetchImpl: FetchLike; calls: { url: string; headers: Record<string, string> }[] } {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const fetchImpl: FetchLike = async (input, init) => {
    calls.push({
      url: String(input),
      headers: (init?.headers ?? {}) as Record<string, string>,
    });
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  };
  return { fetchImpl, calls };
}

const REQUEST = {
  fromChain: 1,
  toChain: 42161,
  fromToken: "USDC",
  toToken: "USDC",
  fromAmount: 10_000_000n,
  fromAddress: "0x000000000000000000000000000000000000dEaD",
};

test("a LI.FI quote is normalised to exact integer amounts", async () => {
  const { fetchImpl, calls } = responding(FIXTURE);
  const client = new LifiClient({ fetchImpl, baseUrl: "https://lifi.test/v1/" });
  const quote = await client.quote(REQUEST);

  assert.equal(quote.source, "lifi");
  assert.equal(quote.tool, "uniswap");
  assert.equal(quote.fromAmount, 10_000_000n);
  assert.equal(quote.toAmount, 995_000n);
  assert.equal(quote.toAmountMin, 990_000n);
  assert.equal(quote.fromToken.chainId, 1);
  assert.equal(quote.toToken.chainId, 42161);
  assert.equal(quote.toToken.decimals, 6);
  assert.equal(quote.fromToken.priceUSD, 1);
  assert.equal(quote.feeUsd, 0.85);
  assert.equal(quote.durationSec, 42);
  assert.equal(quote.approvalAddress, "0x00000000000000000000000000000000000000aa");
  assert.deepEqual(quote.transactionRequest, {
    to: "0x00000000000000000000000000000000000000ff",
    data: "0xdeadbeef",
  });

  const url = new URL(calls[0]!.url);
  assert.equal(url.origin + url.pathname, "https://lifi.test/v1/quote");
  assert.equal(url.searchParams.get("fromChain"), "1");
  assert.equal(url.searchParams.get("toChain"), "42161");
  assert.equal(url.searchParams.get("fromAmount"), "10000000");
  assert.equal(url.searchParams.get("fromAddress"), REQUEST.fromAddress);
});

test("an API key is sent only when configured", async () => {
  const first = responding(FIXTURE);
  await new LifiClient({ fetchImpl: first.fetchImpl }).quote(REQUEST);
  assert.equal(first.calls[0]!.headers["x-lifi-api-key"], undefined);

  const second = responding(FIXTURE);
  await new LifiClient({ fetchImpl: second.fetchImpl, apiKey: "secret" }).quote(REQUEST);
  assert.equal(second.calls[0]!.headers["x-lifi-api-key"], "secret");
});

test("an HTTP failure is reported with its status", async () => {
  const { fetchImpl } = responding({ message: "no route" }, 400);
  const client = new LifiClient({ fetchImpl });
  await assert.rejects(client.quote(REQUEST), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /HTTP 400/);
    assert.equal((error as { code?: string }).code, "lifi_unavailable");
    return true;
  });
});

test("a non-integer amount is refused instead of rounded", async () => {
  const broken = {
    ...FIXTURE,
    estimate: { ...FIXTURE.estimate, toAmount: "995000.5" },
  };
  const { fetchImpl } = responding(broken);
  const client = new LifiClient({ fetchImpl });
  await assert.rejects(client.quote(REQUEST), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "lifi_invalid_response");
    return true;
  });
});

test("an empty transaction request is not sendable", async () => {
  const broken = { ...FIXTURE, transactionRequest: {} };
  const { fetchImpl } = responding(broken);
  const client = new LifiClient({ fetchImpl });
  const quote = await client.quote(REQUEST);
  assert.equal(quote.transactionRequest, null);
});

test("a quote without a guaranteed minimum is refused", async () => {
  const broken = {
    ...FIXTURE,
    estimate: { ...FIXTURE.estimate, toAmountMin: undefined },
  };
  const { fetchImpl } = responding(broken);
  const client = new LifiClient({ fetchImpl });
  await assert.rejects(client.quote(REQUEST), /guaranteed minimum/);
});

test("a minimum above the expected output is refused", async () => {
  const broken = {
    ...FIXTURE,
    estimate: { ...FIXTURE.estimate, toAmountMin: "999000" },
  };
  const { fetchImpl } = responding(broken);
  const client = new LifiClient({ fetchImpl });
  await assert.rejects(client.quote(REQUEST), /unusable output/);
});
