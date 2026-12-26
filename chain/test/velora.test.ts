import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultConfig } from "../src/config.ts";
import { createQuoteService } from "../src/quote-service.ts";
import { VeloraClient } from "../src/velora.ts";
import { NATIVE_TOKEN_ADDRESS } from "../src/quote-request.ts";
import type { AggregatorRequest } from "../src/lifi.ts";
import type { QuoteRequest } from "../src/quote-request.ts";

const USDC = "0x00000000000000000000000000000000000000a1";
const ETH = "0x00000000000000000000000000000000000000b2";
const SENDER = "0x000000000000000000000000000000000000dEaD";
const RECIPIENT = "0x00000000000000000000000000000000000000c3";
const ROUTER = "0x00000000000000000000000000000000000000ff";
const PROXY = "0x00000000000000000000000000000000000000ee";
const VELORA_NATIVE = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";

const REQUEST: AggregatorRequest = {
  fromChain: 1,
  toChain: 1,
  fromChainId: 1,
  toChainId: 1,
  fromToken: USDC,
  toToken: ETH,
  fromSymbol: "USDC",
  toSymbol: "ETH",
  fromDecimals: 6,
  toDecimals: 18,
  fromAmount: 10_000_000n,
  fromAddress: SENDER,
  toAddress: RECIPIENT,
  slippage: 0.0025,
};

const PRICE_ROUTE = {
  blockNumber: 19_462_957,
  network: 1,
  srcToken: USDC,
  srcDecimals: 6,
  srcAmount: "10000000",
  destToken: ETH,
  destDecimals: 18,
  destAmount: "2500000000000000",
  tokenTransferProxy: PROXY,
  contractAddress: ROUTER,
  gasCostUSD: "1.25",
};

const TX_PARAMS = {
  to: ROUTER,
  from: SENDER,
  value: "0",
  data: "0xdeadbeef",
  gasPrice: "1000000000",
  chainId: 1,
};

function swapResponse(priceRoute = PRICE_ROUTE) {
  return { priceRoute, txParams: TX_PARAMS };
}

test("Velora normalizes a fused swap response", async () => {
  const calls: URL[] = [];
  const client = new VeloraClient({
    baseUrl: "https://velora.test/",
    partner: "fiat-desk",
    fetchImpl: async (input) => {
      const url = new URL(String(input));
      calls.push(url);
      if (url.pathname === "/swap") {
        return new Response(JSON.stringify(swapResponse()), { status: 200 });
      }
      throw new Error(`unexpected ${url}`);
    },
  });

  const quote = await client.quote(REQUEST);

  assert.equal(quote.source, "velora");
  assert.equal(quote.tool, "velora");
  assert.equal(quote.fromChainId, 1);
  assert.equal(quote.toChainId, 1);
  assert.equal(quote.fromToken.address, USDC);
  assert.equal(quote.toToken.address, ETH);
  assert.equal(quote.fromAmount, 10_000_000n);
  assert.equal(quote.toAmount, 2_500_000_000_000_000n);
  assert.equal(quote.toAmountMin, 2_493_750_000_000_000n);
  assert.equal(quote.feeUsd, 1.25);
  assert.equal(quote.approvalAddress, PROXY);
  assert.equal(quote.toAddress, RECIPIENT);
  assert.deepEqual(quote.transactionRequest, TX_PARAMS);

  assert.equal(calls.length, 1);
  const swapUrl = calls[0]!;
  assert.equal(swapUrl.pathname, "/swap");
  assert.equal(swapUrl.searchParams.get("srcToken"), USDC);
  assert.equal(swapUrl.searchParams.get("srcDecimals"), "6");
  assert.equal(swapUrl.searchParams.get("destDecimals"), "18");
  assert.equal(swapUrl.searchParams.get("amount"), "10000000");
  assert.equal(swapUrl.searchParams.get("network"), "1");
  assert.equal(swapUrl.searchParams.get("userAddress"), SENDER);
  assert.equal(swapUrl.searchParams.get("slippage"), "25");
  assert.equal(swapUrl.searchParams.get("version"), "6.2");
  assert.equal(swapUrl.searchParams.get("partner"), "fiat-desk");
  assert.equal(swapUrl.searchParams.get("receiver"), RECIPIENT);
  assert.equal(
    swapUrl.searchParams.get("includeContractMethods"),
    "simpleSwap,multiSwap,megaSwap",
  );
});

test("Velora translates the native-token sentinel", async () => {
  let swapUrl: URL | null = null;
  const nativeRoute = {
    ...PRICE_ROUTE,
    srcToken: VELORA_NATIVE,
    srcDecimals: 18,
    srcAmount: "1000000000000000000",
    destToken: USDC,
    destDecimals: 6,
    destAmount: "1000000",
  };
  const client = new VeloraClient({
    fetchImpl: async (input) => {
      swapUrl = new URL(String(input));
      return new Response(JSON.stringify(swapResponse(nativeRoute)), { status: 200 });
    },
  });

  const quote = await client.quote({
    ...REQUEST,
    fromToken: NATIVE_TOKEN_ADDRESS,
    fromSymbol: "ETH",
    fromDecimals: 18,
    fromAmount: 1_000_000_000_000_000_000n,
    toToken: USDC,
    toSymbol: "USDC",
    toDecimals: 6,
  });

  assert.equal(swapUrl!.searchParams.get("srcToken"), VELORA_NATIVE);
  assert.equal(quote.fromToken.address, NATIVE_TOKEN_ADDRESS);
  assert.equal(quote.toToken.address, USDC);
});

test("Velora translates the native destination-token sentinel", async () => {
  let swapUrl: URL | null = null;
  const nativeRoute = {
    ...PRICE_ROUTE,
    srcToken: USDC,
    srcDecimals: 6,
    srcAmount: "10000000",
    destToken: VELORA_NATIVE,
    destDecimals: 18,
    destAmount: "2500000000000000",
  };
  const client = new VeloraClient({
    fetchImpl: async (input) => {
      swapUrl = new URL(String(input));
      return new Response(JSON.stringify(swapResponse(nativeRoute)), { status: 200 });
    },
  });

  const quote = await client.quote({
    ...REQUEST,
    fromToken: USDC,
    fromSymbol: "USDC",
    fromDecimals: 6,
    fromAmount: 10_000_000n,
    toToken: NATIVE_TOKEN_ADDRESS,
    toSymbol: "ETH",
    toDecimals: 18,
  });

  assert.equal(swapUrl!.searchParams.get("srcToken"), USDC);
  assert.equal(swapUrl!.searchParams.get("destToken"), VELORA_NATIVE);
  assert.equal(quote.fromToken.address, USDC);
  assert.equal(quote.toToken.address, NATIVE_TOKEN_ADDRESS);
});

test("Velora omits receiver when the sender is the recipient", async () => {
  let swapUrl: URL | null = null;
  const client = new VeloraClient({
    fetchImpl: async (input) => {
      swapUrl = new URL(String(input));
      return new Response(JSON.stringify(swapResponse()), { status: 200 });
    },
  });

  const quote = await client.quote({ ...REQUEST, toAddress: SENDER });

  assert.equal(quote.toAddress, SENDER);
  assert.equal(swapUrl!.searchParams.get("receiver"), null);
  assert.equal(swapUrl!.searchParams.get("includeContractMethods"), null);
});

test("Velora refuses a service fee it cannot settle atomically", async () => {
  let called = false;
  const client = new VeloraClient({
    fetchImpl: async () => {
      called = true;
      return new Response("{}", { status: 200 });
    },
  });

  await assert.rejects(
    client.quote({
      ...REQUEST,
      fee: {
        asset: "usdc",
        amount: 10_000n,
        wallet: "0x00000000000000000000000000000000000000cc",
        bps: 10,
      },
    }),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, "fee_unsupported");
      assert.match((error as Error).message, /cannot settle a service fee/);
      return true;
    },
  );
  assert.equal(called, false);
});

test("Velora refuses a cross-chain request instead of inventing a bridge", async () => {
  let called = false;
  const client = new VeloraClient({
    fetchImpl: async () => {
      called = true;
      return new Response("{}", { status: 200 });
    },
  });

  await assert.rejects(
    client.quote({ ...REQUEST, toChain: 10, toChainId: 10 }),
    /Velora Market API only quotes same-chain swaps/,
  );
  assert.equal(called, false);
});

test("Velora refuses a price route that spends a different amount", async () => {
  const client = new VeloraClient({
    fetchImpl: async () =>
      new Response(
        JSON.stringify(swapResponse({ ...PRICE_ROUTE, srcAmount: "9999999" })),
        { status: 200 },
      ),
  });

  await assert.rejects(client.quote(REQUEST), /spends a different amount/);
});

test("a LI.FI outage falls through to Velora for a same-chain executable route", async () => {
  const calls: string[] = [];
  const fiat = { ...defaultConfig().fiat, enabled: true };
  const request: QuoteRequest = {
    from: { symbol: "USDC", chain: 1, token: USDC, decimals: 6 },
    to: { symbol: "ETH", chain: 1, token: ETH, decimals: 18 },
    amount: 10_000_000n,
    fromAddress: SENDER,
    toAddress: RECIPIENT,
  };
  const service = createQuoteService(fiat, {
    fetchImpl: async (input) => {
      const url = new URL(String(input));
      calls.push(url.pathname);
      if (url.pathname.endsWith("/quote")) {
        return new Response("down", { status: 503 });
      }
      if (url.pathname === "/swap") {
        return new Response(JSON.stringify(swapResponse()), { status: 200 });
      }
      throw new Error(`unexpected ${url}`);
    },
    prices: async () => new Map(),
    now: () => 1_000,
  });

  const outcome = await service.quote(request);

  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.best.source, "velora");
  assert.equal(outcome.best.executable, true);
  assert.equal(outcome.bestExecutable?.source, "velora");
  assert.deepEqual(calls, ["/v1/quote", "/swap"]);
});

test("a LI.FI outage with fees enabled keeps a non-executable Velora reference", async () => {
  const calls: string[] = [];
  const fiat = { ...defaultConfig().fiat, enabled: true };
  const request: QuoteRequest = {
    from: { symbol: "USDC", chain: 1, token: USDC, decimals: 6 },
    to: { symbol: "ETH", chain: 1, token: ETH, decimals: 18 },
    amount: 10_000_000n,
    fromAddress: SENDER,
    toAddress: RECIPIENT,
  };
  const service = createQuoteService(fiat, {
    fetchImpl: async (input) => {
      const url = new URL(String(input));
      calls.push(url.pathname);
      if (url.pathname.endsWith("/quote")) {
        return new Response("down", { status: 503 });
      }
      if (url.pathname === "/swap") {
        return new Response(JSON.stringify(swapResponse()), { status: 200 });
      }
      throw new Error(`unexpected ${url}`);
    },
    prices: async () => new Map(),
    now: () => 1_000,
    lifiIntegrator: "test-desk",
    fees: {
      ...defaultConfig().fees,
      enabled: true,
      wallets: { usdc: "0x00000000000000000000000000000000000000cc" },
    },
  });

  const outcome = await service.quote(request);

  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.best.source, "velora");
  assert.equal(outcome.best.executable, false);
  assert.equal(outcome.bestExecutable, null);
  assert.equal(outcome.best.serviceFee, undefined);
  assert.equal(outcome.best.transactionRequest, null);
  assert.match(
    outcome.best.note ?? "",
    /did not include the configured USDC service fee atomically/,
  );
  assert.deepEqual(calls, ["/v1/quote", "/swap"]);
});

test("a LI.FI outage leaves a cross-chain request without an executable route", async () => {
  const calls: string[] = [];
  const fiat = { ...defaultConfig().fiat, enabled: true };
  const request: QuoteRequest = {
    from: { symbol: "USDC", chain: 1, token: USDC, decimals: 6 },
    to: {
      symbol: "ETH",
      chain: 42161,
      token: "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1",
      decimals: 18,
    },
    amount: 10_000_000n,
    fromAddress: SENDER,
    toAddress: RECIPIENT,
  };
  const service = createQuoteService(fiat, {
    fetchImpl: async (input) => {
      calls.push(new URL(String(input)).pathname);
      return new Response("down", { status: 503 });
    },
    prices: async () => new Map(),
    now: () => 1_000,
  });

  const outcome = await service.quote(request);

  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.equal("bestExecutable" in outcome, false);
  assert.ok(outcome.reasons.some((reason) => reason.includes("LI.FI returned HTTP 503")));
  assert.ok(
    outcome.reasons.some((reason) =>
      reason.includes("cross-chain execution requires LI.FI"),
    ),
  );
  assert.deepEqual(calls, ["/v1/quote"]);
});

test("a disabled Velora fallback does not make a second provider call", async () => {
  const calls: string[] = [];
  const service = createQuoteService(
    { ...defaultConfig().fiat, enabled: true, veloraUrl: null },
    {
      fetchImpl: async (input) => {
        calls.push(new URL(String(input)).pathname);
        return new Response("down", { status: 503 });
      },
      prices: async () => new Map(),
    },
  );

  const outcome = await service.quote({
    from: { symbol: "USDC", chain: 1, token: USDC, decimals: 6 },
    to: { symbol: "ETH", chain: 1, token: ETH, decimals: 18 },
    amount: 10_000_000n,
    fromAddress: SENDER,
  });

  assert.equal(outcome.ok, false);
  assert.deepEqual(calls, ["/v1/quote"]);
});


test("the default desk queries LI.FI and Velora together and returns both routes", async () => {
  const calls: string[] = [];
  const fiat = { ...defaultConfig().fiat, enabled: true };
  const request: QuoteRequest = {
    from: { symbol: "USDC", chain: 1, token: USDC, decimals: 6 },
    to: { symbol: "ETH", chain: 1, token: ETH, decimals: 18 },
    amount: 10_000_000n,
    fromAddress: SENDER,
    toAddress: RECIPIENT,
  };
  const service = createQuoteService(fiat, {
    fetchImpl: async (input) => {
      const url = new URL(String(input));
      calls.push(url.pathname);
      if (url.pathname === "/v1/quote") {
        return new Response(
          JSON.stringify({
            type: "lifi",
            id: "lifi-1",
            tool: "uniswap",
            action: {
              fromToken: { address: USDC, chainId: 1, symbol: "USDC", decimals: 6 },
              toToken: { address: ETH, chainId: 1, symbol: "ETH", decimals: 18 },
              toAddress: RECIPIENT,
            },
            estimate: {
              toAmount: "2000000000000000",
              toAmountMin: "1990000000000000",
              executionDuration: 30,
              approvalAddress: PROXY,
              feeCosts: [{ amountUSD: "0.5" }],
              gasCosts: [{ amountUSD: "0.25" }],
            },
            transactionRequest: { to: ROUTER, data: "0xdeadbeef" },
          }),
          { status: 200 },
        );
      }
      if (url.pathname === "/swap") {
        return new Response(JSON.stringify(swapResponse()), { status: 200 });
      }
      throw new Error(`unexpected ${url}`);
    },
    prices: async () => new Map(),
    now: () => 1_000,
  });

  const outcome = await service.quote(request);

  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.deepEqual([...calls].sort(), ["/swap", "/v1/quote"]);
  assert.deepEqual(outcome.quotes.map((quote) => quote.source), ["velora", "lifi"]);
  assert.equal(outcome.best.source, "velora");
  assert.equal(outcome.bestExecutable?.source, "velora");
});
