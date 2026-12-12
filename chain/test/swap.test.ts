import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Interface, Transaction, Wallet, getAddress, toBeHex } from "ethers";
import { defaultConfig } from "../src/config.ts";
import type { FetchLike } from "../src/fetch.ts";
import type { QuoteRequest, SourceQuote } from "../src/quote-service.ts";
import { executeSwap, readEvmKeyFile } from "../src/swap.ts";

// A publicly known Hardhat test key: no funds, safe to use in a fixture.
const KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const WALLET = new Wallet(KEY);
const USDC = "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359";
const ROUTER = "0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE";
const ZERO = "0x0000000000000000000000000000000000000000";

const REQUEST: QuoteRequest = {
  from: { symbol: "USDC", chain: 137, token: USDC, decimals: 6 },
  to: { symbol: "ETH", chain: 1, token: ZERO, decimals: 18 },
  amount: 10_000_000n,
  fromAddress: WALLET.address,
};

function quote(overrides: Partial<SourceQuote> = {}): SourceQuote {
  return {
    source: "lifi",
    venue: "uniswap",
    executable: true,
    amountIn: "10000000",
    amountOut: "5460244811094430",
    amountOutMin: "5432943587038960",
    amountInHuman: 10,
    amountOutHuman: 0.00546024481109443,
    valueInAud: null,
    valueOutAud: null,
    valueInBasis: null,
    valueOutBasis: null,
    rate: null,
    feeUsd: 1,
    feesIncluded: true,
    durationSec: 30,
    asOf: Date.now(),
    expiresAt: Date.now() + 120_000,
    transactionRequest: { to: ROUTER, data: "0xdeadbeef", value: "0x0" },
    fromTokenAddress: USDC,
    fromTokenSymbol: "USDC",
    fromChainId: 137,
    toTokenAddress: ZERO,
    toTokenSymbol: "ETH",
    toChainId: 1,
    toAddress: WALLET.address,
    approvalAddress: ROUTER,
    ...overrides,
  };
}

interface RpcCall {
  method: string;
  params: unknown[];
}

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function callsHandler(allowance: bigint, tokenBalance = 100_000_000n) {
  return (params: unknown[]): unknown => {
    const call = params[0] as { data?: string } | undefined;
    const data = call?.data ?? "";
    if (data.startsWith("0x70a08231")) return toBeHex(tokenBalance, 32);
    if (data.startsWith("0xdd62ed3e")) return toBeHex(allowance, 32);
    throw new Error(`unexpected eth_call ${data}`);
  };
}

function rpc(overrides: Record<string, (params: unknown[]) => unknown> = {}): {
  fetchImpl: FetchLike;
  calls: RpcCall[];
} {
  const calls: RpcCall[] = [];
  const defaults: Record<string, (params: unknown[]) => unknown> = {
    eth_chainId: () => "0x89",
    eth_getTransactionCount: () => "0x5",
    eth_getBalance: () => "0xde0b6b3a7640000",
    eth_getBlockByNumber: () => ({ baseFeePerGas: "0x3b9aca00" }),
    eth_maxPriorityFeePerGas: () => "0x3b9aca00",
    eth_estimateGas: () => "0x30d40",
    eth_call: callsHandler(100_000_000n),
    eth_sendRawTransaction: (params) => Transaction.from(String(params[0])).hash,
    eth_getTransactionReceipt: (params) => ({
      transactionHash: params[0],
      status: "0x1",
      blockNumber: "0x10",
      gasUsed: "0x5208",
    }),
  };

  const fetchImpl: FetchLike = async (_input, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      id: number;
      method: string;
      params: unknown[];
    };
    calls.push({ method: body.method, params: body.params });
    const handler = overrides[body.method] ?? defaults[body.method];
    if (!handler) {
      return json({
        jsonrpc: "2.0",
        id: body.id,
        error: { code: -32601, message: `unknown ${body.method}` },
      });
    }
    return json({ jsonrpc: "2.0", id: body.id, result: await handler(body.params) });
  };
  return { fetchImpl, calls };
}

function swapOptions(context: ReturnType<typeof rpc>, overrides: Partial<Parameters<typeof executeSwap>[0]> = {}) {
  return {
    request: REQUEST,
    quote: quote(),
    rpcUrl: "https://rpc.test",
    privateKey: KEY,
    fetchImpl: context.fetchImpl,
    ...overrides,
  };
}

test("signs an executable quote without broadcasting it", async () => {
  const context = rpc();
  const result = await executeSwap(swapOptions(context));

  assert.equal(result.broadcast, false);
  assert.equal(result.approvalRequired, false);
  assert.equal(result.approvals.length, 0);
  assert.ok(result.swap);
  assert.match(result.note, /signed only/);
  assert.equal(context.calls.some((call) => call.method === "eth_sendRawTransaction"), false);

  const tx = Transaction.from(result.swap.rawTransaction);
  assert.equal(tx.to, getAddress(ROUTER));
  assert.equal(tx.data, "0xdeadbeef");
  assert.equal(tx.value, 0n);
  assert.equal(tx.chainId, 137n);
  assert.equal(tx.nonce, 5);
  assert.equal(tx.type, 2);
  assert.equal(tx.gasLimit, 240_000n);
  assert.equal(tx.maxPriorityFeePerGas, 1_000_000_000n);
  assert.equal(tx.maxFeePerGas, 3_000_000_000n);
  assert.equal(result.swap.hash, tx.hash);
  assert.deepEqual(result.quote, {
    source: "lifi",
    venue: "uniswap",
    from: "USDC",
    to: "ETH",
    toAddress: WALLET.address,
    amountIn: "10000000",
    amountOut: "5460244811094430",
    amountOutMin: "5432943587038960",
    valueInAud: null,
    valueOutAud: null,
  });
});

test("a configured basis-point fee is included in the route, not signed separately", async () => {
  const context = rpc();
  const feeWallet = "0x00000000000000000000000000000000000000aa";
  const result = await executeSwap(
    swapOptions(context, {
      fees: {
        ...defaultConfig().fees,
        enabled: true,
        wallets: { usdc: feeWallet },
      },
      quote: quote({
        serviceFee: { asset: "usdc", amount: "10000", wallet: feeWallet, bps: 10 },
      }),
    }),
  );

  assert.equal("fee" in result, false);
  assert.ok(result.swap);
  assert.equal(result.swap.nonce, 5);
  assert.equal(context.calls.some((call) => call.method === "eth_sendRawTransaction"), false);
});

test("a fee-enabled swap refuses a quote that did not include the fee", async () => {
  const context = rpc();
  await assert.rejects(
    executeSwap(
      swapOptions(context, {
        fees: {
          ...defaultConfig().fees,
          enabled: true,
          wallets: { usdc: "0x00000000000000000000000000000000000000aa" },
        },
      }),
    ),
    /does not include the configured service fee atomically/,
  );
  assert.equal(context.calls.some((call) => call.method === "eth_estimateGas"), false);
});

test("a swap refuses a quote fee when fees are disabled", async () => {
  const context = rpc();
  const fee = {
    asset: "usdc",
    amount: "10000",
    wallet: "0x00000000000000000000000000000000000000aa",
    bps: 10,
  };

  await assert.rejects(
    executeSwap(
      swapOptions(context, {
        fees: { ...defaultConfig().fees, enabled: false },
        quote: quote({ serviceFee: fee }),
      }),
    ),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, "swap_fee_not_configured");
      assert.match((error as Error).message, /includes a service fee but none is configured/);
      return true;
    },
  );
  assert.equal(context.calls.length, 0);
});

test("an ERC-20 without allowance gets an exact approval plan, not a swap", async () => {
  const context = rpc({ eth_call: callsHandler(0n) });
  const result = await executeSwap(swapOptions(context));

  assert.equal(result.approvalRequired, true);
  assert.equal(result.approvals.length, 1);
  assert.equal(result.swap, null);
  assert.equal(result.pending, false);
  assert.match(result.note, /approval required/);

  const approval = result.approvals[0]!;
  const tx = Transaction.from(approval.rawTransaction);
  assert.equal(tx.to, getAddress(USDC));
  assert.equal(tx.nonce, 5);
  assert.equal(tx.value, 0n);

  const erc20 = new Interface(["function approve(address,uint256)"]);
  const parsed = erc20.parseTransaction({ data: approval.data });
  assert.ok(parsed);
  assert.equal(parsed.args[0], getAddress(ROUTER));
  assert.equal(parsed.args[1], 10_000_000n);
  assert.equal(context.calls.some((call) => call.method === "eth_sendRawTransaction"), false);
});

test("a non-zero allowance below the amount is reset to zero first", async () => {
  const context = rpc({ eth_call: callsHandler(5_000_000n) });
  const result = await executeSwap(swapOptions(context));

  assert.equal(result.approvals.length, 2);
  assert.equal(result.swap, null);

  const erc20 = new Interface(["function approve(address,uint256)"]);
  const amounts = result.approvals.map((approval) => {
    const parsed = erc20.parseTransaction({ data: approval.data });
    assert.ok(parsed);
    return parsed.args[1] as bigint;
  });
  assert.deepEqual(amounts, [0n, 10_000_000n]);
  assert.deepEqual(result.approvals.map((approval) => approval.nonce), [5, 6]);
});

test("broadcasting sends the approval, then the swap, and reads both receipts", async () => {
  const context = rpc({ eth_call: callsHandler(0n) });
  const result = await executeSwap(swapOptions(context, { broadcast: true }));

  assert.equal(result.broadcast, true);
  assert.equal(result.pending, false);
  assert.equal(result.approvals.length, 1);
  assert.equal(result.approvals[0]!.receipt?.status, "success");
  assert.ok(result.swap);
  assert.equal(result.swap.receipt?.status, "success");
  assert.match(result.note, /confirmed/);

  const sends = context.calls.filter((call) => call.method === "eth_sendRawTransaction");
  assert.equal(sends.length, 2);
  assert.equal(Transaction.from(String(sends[0]!.params[0])).nonce, 5);
  assert.equal(Transaction.from(String(sends[1]!.params[0])).nonce, 6);
});

test("an RPC that reports a different hash is not trusted", async () => {
  const context = rpc({
    eth_sendRawTransaction: () => `0x${"cd".repeat(32)}`,
  });
  await assert.rejects(
    executeSwap(swapOptions(context, { broadcast: true })),
    /different transaction hash/,
  );
});

test("a receipt for a different transaction is not trusted", async () => {
  const context = rpc({
    eth_getTransactionReceipt: () => ({
      transactionHash: `0x${"cd".repeat(32)}`,
      status: "0x1",
      blockNumber: "0x10",
      gasUsed: "0x5208",
    }),
  });
  await assert.rejects(
    executeSwap(swapOptions(context, { broadcast: true })),
    /receipt for a different transaction/,
  );
});

test("a USDC quote cannot be signed for a DAI request", async () => {
  const context = rpc();
  await assert.rejects(
    executeSwap(
      swapOptions(context, {
        request: {
          ...REQUEST,
          from: { symbol: "DAI", chain: 137, token: "DAI", decimals: 18 },
        },
      }),
    ),
    /route sells USDC, not DAI/,
  );
});

test("a quote without a source token is refused, not filled in from the request", async () => {
  const context = rpc();
  const dai = "0x6B175474E89094C44Da98b954EedeAC495271d0F";
  await assert.rejects(
    executeSwap(
      swapOptions(context, {
        request: {
          ...REQUEST,
          from: { symbol: "DAI", chain: 137, token: dai, decimals: 18 },
        },
        quote: quote({ fromTokenAddress: null, fromTokenSymbol: "DAI" }),
      }),
    ),
    /source token/,
  );
});

test("a route to another destination chain is refused", async () => {
  const context = rpc();
  await assert.rejects(
    executeSwap(swapOptions(context, { quote: quote({ toChainId: 137 }) })),
    /route ends on chain 137, not the requested chain 1/,
  );
});

test("an address-shaped non-EVM token needs an exact match, not a symbol", async () => {
  const context = rpc();
  const wrappedSol = "So11111111111111111111111111111111111111112";
  const splUsdc = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  await assert.rejects(
    executeSwap(
      swapOptions(context, {
        request: {
          ...REQUEST,
          to: { symbol: "USDC", chain: 1151111081099710, token: wrappedSol, decimals: 9 },
        },
        quote: quote({
          toChainId: 1151111081099710,
          toTokenAddress: splUsdc,
          toTokenSymbol: "USDC",
        }),
      }),
    ),
    /route buys EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v/,
  );
});

test("a route sending output elsewhere is refused", async () => {
  const context = rpc();
  await assert.rejects(
    executeSwap(
      swapOptions(context, {
        quote: quote({ toAddress: "0x0000000000000000000000000000000000000001" }),
      }),
    ),
    /route sends output to 0x0000000000000000000000000000000000000001/,
  );
});

test("a route buying another token is refused", async () => {
  const context = rpc();
  const dai = "0x6B175474E89094C44Da98b954EedeAC495271d0F";
  await assert.rejects(
    executeSwap(
      swapOptions(context, {
        quote: quote({ toTokenAddress: dai, toTokenSymbol: "DAI" }),
      }),
    ),
    /route buys 0x6B175474E89094C44Da98b954EedeAC495271d0F/,
  );
});

test("a quote without a destination chain is refused", async () => {
  const context = rpc();
  await assert.rejects(
    executeSwap(swapOptions(context, { quote: quote({ toChainId: null }) })),
    /does not identify its destination chain/,
  );
});

test("a private key passed as a key-file path is not echoed", async () => {
  for (const value of [KEY, KEY.slice(2), KEY.replace(/^0x/, "0X"), `/tmp/${KEY.slice(2)}`]) {
    await assert.rejects(async () => readEvmKeyFile(value), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message.includes(KEY.slice(2)), false);
      assert.match(
        error.message,
        /private key was given as the path|redacted-key|cannot read EVM key file/,
      );
      return true;
    });
  }
});

test("a quote that expires during gas estimation is not signed", async () => {
  const context = rpc({
    eth_estimateGas: async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return "0x30d40";
    },
  });
  await assert.rejects(
    executeSwap(swapOptions(context, { quoteMaxAgeMs: 30 })),
    /quote is .* s old/,
  );
});

test("a quote without a source chain is refused", async () => {
  const context = rpc();
  await assert.rejects(
    executeSwap(swapOptions(context, { quote: quote({ fromChainId: null }) })),
    /does not identify its source chain/,
  );
});

test("a symbol request needs a route token symbol", async () => {
  const context = rpc();
  await assert.rejects(
    executeSwap(
      swapOptions(context, {
        request: {
          ...REQUEST,
          from: { ...REQUEST.from, token: "USDC" },
        },
        quote: quote({ fromTokenSymbol: null }),
      }),
    ),
    /does not identify its source token/,
  );
});

test("a route for another source chain is refused", async () => {
  const context = rpc();
  await assert.rejects(
    executeSwap(swapOptions(context, { quote: quote({ fromChainId: 1 }) })),
    /route starts on chain 1, not the requested chain 137/,
  );
});

test("a zero route target is refused", async () => {
  const context = rpc();
  await assert.rejects(
    executeSwap(
      swapOptions(context, {
        quote: quote({ transactionRequest: { to: ZERO, data: "0xdeadbeef", value: "0x0" } }),
      }),
    ),
    /route target is the zero address/,
  );
});

test("a quote that expires while the approval confirms is not signed", async () => {
  const context = rpc({
    eth_call: callsHandler(0n),
    eth_getTransactionReceipt: async (params) => {
      await new Promise((resolve) => setTimeout(resolve, 80));
      return {
        transactionHash: params[0],
        status: "0x1",
        blockNumber: "0x10",
        gasUsed: "0x5208",
      };
    },
  });

  await assert.rejects(
    executeSwap(swapOptions(context, { broadcast: true, quoteMaxAgeMs: 40 })),
    /quote is .* s old/,
  );
});

test("a stale quote is not signed", async () => {
  const context = rpc();
  await assert.rejects(
    executeSwap(
      swapOptions(context, { quote: quote({ asOf: Date.now() - 180_000 }) }),
    ),
    /quote is 180 s old/,
  );
  assert.equal(context.calls.some((call) => call.method === "eth_estimateGas"), false);
});

test("a quote past its expiresAt is not signed even if asOf looks young", async () => {
  const context = rpc();
  await assert.rejects(
    executeSwap(
      swapOptions(context, { quote: quote({ expiresAt: Date.now() - 1 }) }),
    ),
    /quote has expired/,
  );
  assert.equal(context.calls.some((call) => call.method === "eth_estimateGas"), false);
});

test("a fee-bearing quote that expires is not broadcast or charged", async () => {
  const context = rpc();
  await assert.rejects(
    executeSwap(
      swapOptions(context, {
        broadcast: true,
        quote: quote({
          expiresAt: Date.now() - 1,
          serviceFee: {
            asset: "usdc",
            amount: "10000",
            wallet: "0x00000000000000000000000000000000000000aa",
            bps: 10,
          },
        }),
      }),
    ),
    /quote has expired/,
  );
  assert.equal(context.calls.length, 0, "an expired quote is rejected before any RPC request");
});

test("a native-input route signs exactly the requested value", async () => {
  const context = rpc({
    eth_getBalance: () => "0x1bc16d674ec80000",
  });
  const nativeRequest: QuoteRequest = {
    from: { symbol: "POL", chain: 137, token: ZERO, decimals: 18 },
    to: { symbol: "USDC", chain: 137, token: USDC, decimals: 6 },
    amount: 100_000_000_000_000n,
    fromAddress: WALLET.address,
  };
  const nativeQuote = quote({
    amountIn: nativeRequest.amount.toString(),
    fromTokenAddress: ZERO,
    fromTokenSymbol: "POL",
    toTokenAddress: USDC,
    toTokenSymbol: "USDC",
    toChainId: 137,
    approvalAddress: null,
    transactionRequest: {
      to: ROUTER,
      data: "0xdeadbeef",
      value: toBeHex(nativeRequest.amount),
    },
  });

  const result = await executeSwap(
    swapOptions(context, { request: nativeRequest, quote: nativeQuote }),
  );
  assert.equal(result.approvalRequired, false);
  assert.ok(result.swap);
  assert.equal(Transaction.from(result.swap.rawTransaction).value, nativeRequest.amount);
});

test("a native-input value that disagrees with the amount is refused", async () => {
  const context = rpc();
  const nativeRequest: QuoteRequest = {
    from: { symbol: "POL", chain: 137, token: ZERO, decimals: 18 },
    to: { symbol: "USDC", chain: 137, token: USDC, decimals: 6 },
    amount: 100_000_000_000_000n,
    fromAddress: WALLET.address,
  };
  const nativeQuote = quote({
    amountIn: nativeRequest.amount.toString(),
    fromTokenAddress: ZERO,
    fromTokenSymbol: "POL",
    toTokenAddress: USDC,
    toTokenSymbol: "USDC",
    toChainId: 137,
    approvalAddress: null,
    transactionRequest: { to: ROUTER, data: "0xdeadbeef", value: "0x1" },
  });

  await assert.rejects(
    executeSwap(swapOptions(context, { request: nativeRequest, quote: nativeQuote })),
    /native input value 1 does not match the amount/,
  );
});

test("a named source chain is refused because the RPC cannot be checked", async () => {
  const context = rpc();
  await assert.rejects(
    executeSwap(
      swapOptions(context, {
        request: { ...REQUEST, from: { ...REQUEST.from, chain: "pol" } },
      }),
    ),
    /numeric fromChain id/,
  );
});

test("a quote for another chain is refused before any signing", async () => {
  const context = rpc({ eth_chainId: () => "0x1" });
  await assert.rejects(
    executeSwap(swapOptions(context)),
    /quote is for chain 137 but the RPC is chain 1/,
  );
  assert.equal(context.calls.some((call) => call.method === "eth_estimateGas"), false);
});

test("a key that does not match the requested sender is refused", async () => {
  const context = rpc();
  await assert.rejects(
    executeSwap(
      swapOptions(context, {
        request: { ...REQUEST, fromAddress: "0x000000000000000000000000000000000000dEaD" },
      }),
    ),
    /requested for .* not the key's/,
  );
});

test("an insufficient token balance is refused", async () => {
  const context = rpc({ eth_call: callsHandler(100_000_000n, 0n) });
  await assert.rejects(executeSwap(swapOptions(context)), /insufficient USDC/);
});

test("an approval can be refused with --no-approve", async () => {
  const context = rpc({ eth_call: callsHandler(0n) });
  await assert.rejects(
    executeSwap(swapOptions(context, { approve: false })),
    /needs an approval/,
  );
  assert.equal(context.calls.some((call) => call.method === "eth_estimateGas"), false);
});

test("a reverted swap is reported with its hash", async () => {
  const context = rpc({
    eth_getTransactionReceipt: (params) => ({
      transactionHash: params[0],
      status: "0x0",
      blockNumber: "0x10",
      gasUsed: "0x5208",
    }),
  });
  await assert.rejects(
    executeSwap(swapOptions(context, { broadcast: true })),
    /swap transaction reverted \(hash 0x/,
  );
});

test("a key file can be raw hex or a JSON privateKey", async () => {
  const directory = await mkdtemp(join(tmpdir(), "nightowl-swap-key-"));
  try {
    const raw = join(directory, "raw");
    const jsonFile = join(directory, "key.json");
    await writeFile(raw, KEY, { mode: 0o600 });
    await writeFile(jsonFile, JSON.stringify({ privateKey: KEY }), { mode: 0o600 });

    const insecure = join(directory, "insecure");
    await writeFile(insecure, KEY);
    await chmod(insecure, 0o644);

    assert.equal(readEvmKeyFile(raw).address, WALLET.address);
    assert.equal(readEvmKeyFile(jsonFile).address, WALLET.address);
    await assert.rejects(async () => readEvmKeyFile(insecure), /chmod 600/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
