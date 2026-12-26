import assert from "node:assert/strict";
import { test } from "node:test";
import { AbiCoder, Interface } from "ethers";
import { defaultConfig } from "../src/config.ts";
import { createQuoteService } from "../src/quote-service.ts";
import { QuickSwapClient } from "../src/quickswap.ts";
import type { AggregatorRequest } from "../src/lifi.ts";
import type { QuoteRequest } from "../src/quote-request.ts";

const NIGHTOWL = "0x1111111111111111111111111111111111111111";
const USDC = "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174";
const WMATIC = "0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270";
const PAIR = "0x2222222222222222222222222222222222222222";
const SENDER = "0x000000000000000000000000000000000000dEaD";
const RECIPIENT = "0x00000000000000000000000000000000000000c3";
const ROUTER = "0xa5E0829CaCEd8fFDD4De3c43696c57F7D7A678ff";
const RPC = "https://polygon-rpc.test";

const FACTORY = new Interface([
  "function getPair(address tokenA, address tokenB) view returns (address pair)",
]);
const PAIR_ABI = new Interface([
  "function token0() view returns (address)",
  "function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)",
]);
const ROUTER_ABI = new Interface([
  "function swapExactETHForTokens(uint amountOutMin, address[] calldata path, address to, uint deadline) payable returns (uint[] memory amounts)",
  "function swapExactTokensForETH(uint amountIn, uint amountOutMin, address[] calldata path, address to, uint deadline) returns (uint[] memory amounts)",
  "function swapExactTokensForTokens(uint amountIn, uint amountOutMin, address[] calldata path, address to, uint deadline) returns (uint[] memory amounts)",
]);
const ERC20 = new Interface(["function decimals() view returns (uint8)"]);

const REQUEST: AggregatorRequest = {
  fromChain: 137,
  toChain: 137,
  fromChainId: 137,
  toChainId: 137,
  fromToken: NIGHTOWL,
  toToken: USDC,
  fromSymbol: "NIGHTOWL",
  toSymbol: "USDC",
  fromDecimals: 18,
  toDecimals: 6,
  fromAmount: 10n ** 18n,
  fromAddress: SENDER,
  toAddress: RECIPIENT,
  slippage: 0.01,
};

function encodeAddress(address: string): string {
  return AbiCoder.defaultAbiCoder().encode(["address"], [address]);
}

function encodeReserves(reserve0: bigint, reserve1: bigint): string {
  return AbiCoder.defaultAbiCoder().encode(
    ["uint112", "uint112", "uint32"],
    [reserve0, reserve1, 0],
  );
}

function rpcResponder(options: {
  pair?: string;
  token0?: string;
  reserve0?: bigint;
  reserve1?: bigint;
  decimals?: Record<string, number>;
  calls?: { to: string; data: string }[];
}) {
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    assert.equal(String(input), RPC);
    assert.equal(init?.method, "POST");
    const body = JSON.parse(String(init?.body)) as { method: string; params: unknown[] };
    assert.equal(body.method, "eth_call");
    const call = body.params[0] as { to: string; data: string };
    options.calls?.push(call);
    const selector = call.data.slice(0, 10);
    const decimals = new Map(
      Object.entries(options.decimals ?? {}).map(([key, value]) => [key.toLowerCase(), value]),
    );
    let result: string;
    if (call.to.toLowerCase() === "0x5757371414417b8c6caad45baef941abc7d3ab32") {
      assert.equal(selector, FACTORY.getFunction("getPair")!.selector);
      result = encodeAddress(options.pair ?? PAIR);
    } else if (call.to.toLowerCase() === PAIR.toLowerCase()) {
      if (selector === PAIR_ABI.getFunction("token0")!.selector) {
        result = encodeAddress(options.token0 ?? NIGHTOWL);
      } else if (selector === PAIR_ABI.getFunction("getReserves")!.selector) {
        result = encodeReserves(
          options.reserve0 ?? 1_000n * 10n ** 18n,
          options.reserve1 ?? 500n * 10n ** 6n,
        );
      } else {
        throw new Error(`unexpected pair selector ${selector}`);
      }
    } else if (decimals.has(call.to.toLowerCase())) {
      assert.equal(selector, ERC20.getFunction("decimals")!.selector);
      result = AbiCoder.defaultAbiCoder().encode(
        ["uint8"],
        [decimals.get(call.to.toLowerCase())],
      );
    } else {
      throw new Error(`unexpected eth_call to ${call.to}`);
    }
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });
  };
}

test("QuickSwap V2 quotes Polygon reserves and builds executable router calldata", async () => {
  const calls: { to: string; data: string }[] = [];
  const client = new QuickSwapClient({
    rpcUrls: { "137": RPC },
    fetchImpl: rpcResponder({ calls }),
    now: () => 1_700_000_000_000,
  });

  const quote = await client.quote(REQUEST);

  assert.equal(quote.source, "quickswap");
  assert.equal(quote.tool, "quickswap-v2");
  assert.equal(quote.fromChainId, 137);
  assert.equal(quote.toChainId, 137);
  assert.equal(quote.fromToken.address, NIGHTOWL);
  assert.equal(quote.toToken.address, USDC);
  assert.equal(quote.fromToken.decimals, 18);
  assert.equal(quote.toToken.decimals, 6);
  assert.equal(quote.approvalAddress, ROUTER);
  assert.equal(quote.toAddress, RECIPIENT);

  const amountInWithFee = 10n ** 18n * 9970n;
  const expectedOut =
    (amountInWithFee * 500n * 10n ** 6n) /
    (1_000n * 10n ** 18n * 10_000n + amountInWithFee);
  assert.equal(quote.toAmount, expectedOut);
  assert.equal(quote.toAmountMin, (expectedOut * 9900n) / 10_000n);
  assert.equal(quote.feeUsd, 0);
  assert.equal(quote.durationSec, 0);

  assert.equal(quote.transactionRequest?.to, ROUTER);
  assert.equal(quote.transactionRequest?.from, SENDER);
  assert.equal(quote.transactionRequest?.value, "0x0");
  const parsed = ROUTER_ABI.parseTransaction({ data: String(quote.transactionRequest?.data) });
  assert.equal(parsed?.name, "swapExactTokensForTokens");
  assert.deepEqual(parsed?.args[0], 10n ** 18n);
  assert.deepEqual(parsed?.args[1], (expectedOut * 9900n) / 10_000n);
  assert.deepEqual(Array.from(parsed?.args[2] as string[]), [NIGHTOWL, USDC]);
  assert.equal(String(parsed?.args[3]).toLowerCase(), RECIPIENT.toLowerCase());
  assert.equal(parsed?.args[4], 1_700_001_200n);
  assert.equal(calls.length, 3);
});

test("QuickSwap V2 resolves a configured symbol and reads on-chain decimals", async () => {
  const calls: { to: string; data: string }[] = [];
  const client = new QuickSwapClient({
    rpcUrls: { "137": RPC },
    tokens: { "137:NIGHTOWL": NIGHTOWL, "137:USDC": USDC },
    fetchImpl: rpcResponder({
      calls,
      decimals: { [NIGHTOWL]: 18, [USDC]: 6 },
    }),
    now: () => 1_700_000_000_000,
  });

  const quote = await client.quote({
    ...REQUEST,
    fromToken: "NIGHTOWL",
    toToken: "USDC",
    fromDecimals: undefined,
    toDecimals: undefined,
  });

  assert.equal(quote.fromToken.address, NIGHTOWL);
  assert.equal(quote.toToken.address, USDC);
  assert.equal(quote.fromToken.decimals, 18);
  assert.equal(quote.toToken.decimals, 6);
  assert.equal(
    calls.filter((call) => call.data.slice(0, 10) === ERC20.getFunction("decimals")!.selector)
      .length,
    2,
  );
});

test("QuickSwap V2 quotes a native input through the wrapped native token", async () => {
  const client = new QuickSwapClient({
    rpcUrls: { "137": RPC },
    fetchImpl: rpcResponder({ token0: WMATIC }),
    now: () => 1_700_000_000_000,
  });
  const quote = await client.quote({
    ...REQUEST,
    fromToken: "0x0000000000000000000000000000000000000000",
    fromSymbol: "POL",
    toToken: USDC,
    toSymbol: "USDC",
    fromDecimals: 18,
    toDecimals: 6,
    fromAmount: 2n * 10n ** 18n,
  });

  assert.equal(quote.fromToken.address, "0x0000000000000000000000000000000000000000");
  assert.equal(quote.approvalAddress, null);
  assert.equal(quote.transactionRequest?.value, `0x${(2n * 10n ** 18n).toString(16)}`);
  const parsed = ROUTER_ABI.parseTransaction({ data: String(quote.transactionRequest?.data) });
  assert.equal(parsed?.name, "swapExactETHForTokens");
  assert.deepEqual(Array.from(parsed?.args[1] as string[]), [WMATIC, USDC]);
});

test("QuickSwap V2 refuses cross-chain swaps, missing pools and service fees", async () => {
  const client = new QuickSwapClient({
    rpcUrls: { "137": RPC },
    fetchImpl: rpcResponder({ pair: "0x0000000000000000000000000000000000000000" }),
  });

  await assert.rejects(
    client.quote({ ...REQUEST, toChain: 8453, toChainId: 8453 }),
    /only quotes same-chain swaps/,
  );
  await assert.rejects(
    client.quote({
      ...REQUEST,
      fee: {
        asset: "nightowl",
        amount: 10n ** 16n,
        wallet: "0x00000000000000000000000000000000000000cc",
        bps: 10,
      },
    }),
    /cannot settle a service fee/,
  );
  await assert.rejects(client.quote(REQUEST), /no V2 pool/);
});

test("a LI.FI and Velora outage falls through to an executable QuickSwap quote", async () => {
  const calls: string[] = [];
  const rpcFetch = rpcResponder({});
  const service = createQuoteService(
    {
      ...defaultConfig().fiat,
      enabled: true,
      quickSwapRpcUrls: { "137": RPC },
      quickSwapTokens: { "137:NIGHTOWL": NIGHTOWL },
    },
    {
      fetchImpl: async (input, init) => {
        const url = String(input);
        calls.push(url);
        if (url.startsWith("https://li.quest/")) return new Response("down", { status: 503 });
        if (url.startsWith("https://api.velora.xyz/")) return new Response("down", { status: 513 });
        return rpcFetch(input, init);
      },
      prices: async () => new Map(),
      now: () => 1_700_000_000_000,
    },
  );
  const request: QuoteRequest = {
    from: { symbol: "NIGHTOWL", chain: 137, token: "NIGHTOWL", decimals: 18 },
    to: { symbol: "USDC", chain: 137, token: USDC, decimals: 6 },
    amount: 10n ** 18n,
    fromAddress: SENDER,
    toAddress: RECIPIENT,
    slippage: 0.01,
  };

  const outcome = await service.quote(request);

  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.best.source, "quickswap");
  assert.equal(outcome.best.venue, "quickswap-v2");
  assert.equal(outcome.best.executable, true);
  assert.equal(outcome.bestExecutable?.source, "quickswap");
  assert.ok(calls[0]?.startsWith("https://li.quest/v1/quote?"));
  assert.equal(calls[1], "https://api.velora.xyz/swap?srcToken=NIGHTOWL&srcDecimals=18&destToken=0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174&destDecimals=6&amount=1000000000000000000&side=SELL&network=137&userAddress=0x000000000000000000000000000000000000dEaD&slippage=100&version=6.2&receiver=0x00000000000000000000000000000000000000c3&includeContractMethods=simpleSwap%2CmultiSwap%2CmegaSwap");
  assert.equal(calls[2], RPC);
});
