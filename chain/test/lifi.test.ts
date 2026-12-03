import assert from "node:assert/strict";
import { test } from "node:test";
import { LifiClient } from "../src/lifi.ts";
import type { FetchLike } from "../src/fetch.ts";

const FIXTURE = {
  type: "lifi",
  id: "quote-1",
  tool: "uniswap",
  action: {
    fromToken: { address: "0x00000000000000000000000000000000000000aa", chainId: 1, symbol: "USDC", decimals: 6, priceUSD: "1.00" },
    toToken: { address: "0x00000000000000000000000000000000000000bb", chainId: 42161, symbol: "USDC", decimals: 6, priceUSD: "0.999" },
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

const INTEGRATOR = "test-desk";

function feeClient(fetchImpl: FetchLike): LifiClient {
  return new LifiClient({ fetchImpl, integrator: INTEGRATOR });
}

function fixtureWithFee(
  amount: bigint,
  wallet: string,
  overrides: Record<string, unknown> = {},
): unknown {
  return {
    ...FIXTURE,
    estimate: {
      ...FIXTURE.estimate,
      feeCosts: [
        {
          name: "Distributions",
          token: FIXTURE.action.fromToken,
          amount: amount.toString(),
          amountUSD: "0",
          percentage: "0",
          included: true,
          feeSplit: {
            recipients: [
              { name: "fee", fee: amount.toString(), walletAddress: wallet, type: "DISTRIBUTION" },
            ],
          },
          ...overrides,
        },
      ],
    },
  };
}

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

test("a fee quote needs an integrator before calling the provider", async () => {
  const wallet = "0x00000000000000000000000000000000000000cc";
  const fee = { asset: "usdc", amount: 10_000n, wallet, bps: 10 };
  const { fetchImpl, calls } = responding(fixtureWithFee(fee.amount, wallet));

  await assert.rejects(
    new LifiClient({ fetchImpl }).quote({ ...REQUEST, fee }),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, "lifi_integrator_missing");
      assert.match((error as Error).message, /LIFI_INTEGRATOR/);
      return true;
    },
  );
  assert.equal(calls.length, 0, "a fee quote without an integrator never reaches the provider");
});

test("a basis-point fee is requested as an atomic distribution and verified", async () => {
  const wallet = "0x00000000000000000000000000000000000000cc";
  const fee = { asset: "usdc", amount: 10_000n, wallet, bps: 10 };
  const { fetchImpl, calls } = responding(fixtureWithFee(fee.amount, wallet));
  const quote = await feeClient(fetchImpl).quote({ ...REQUEST, fee });

  const url = new URL(calls[0]!.url);
  assert.equal(url.searchParams.get("integrator"), INTEGRATOR);
  assert.equal(url.searchParams.get("distributionFees[0][receiver]"), wallet);
  assert.equal(url.searchParams.get("distributionFees[0][percentage]"), "0.001");
  assert.deepEqual(quote.serviceFee, fee);
});

test("a one-basis-point fee is sent as an exact decimal percentage", async () => {
  const wallet = "0x00000000000000000000000000000000000000cc";
  const fee = { asset: "usdc", amount: 1_000n, wallet, bps: 1 };
  const { fetchImpl, calls } = responding(fixtureWithFee(fee.amount, wallet));

  const quote = await feeClient(fetchImpl).quote({ ...REQUEST, fee });

  assert.deepEqual(quote.serviceFee, fee);
  const url = new URL(calls[0]!.url);
  assert.equal(url.searchParams.get("distributionFees[0][percentage]"), "0.0001");
});

test("a fee amount that does not match its basis points fails before quoting", async () => {
  const wallet = "0x00000000000000000000000000000000000000cc";
  const fee = { asset: "usdc", amount: 10_001n, wallet, bps: 10 };
  const { fetchImpl, calls } = responding(fixtureWithFee(fee.amount, wallet));

  await assert.rejects(
    feeClient(fetchImpl).quote({ ...REQUEST, fee }),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, "lifi_fee_invalid");
      assert.match((error as Error).message, /does not match 10 bps of 10000000/);
      return true;
    },
  );
  assert.equal(calls.length, 0, "a mismatched fee is rejected before the provider call");
});

test("invalid basis points are refused before quoting", async () => {
  const wallet = "0x00000000000000000000000000000000000000cc";

  for (const bps of [0, 10_000]) {
    const fee = { asset: "usdc", amount: 10_000n, wallet, bps };
    const { fetchImpl, calls } = responding(fixtureWithFee(fee.amount, wallet));
    await assert.rejects(
      feeClient(fetchImpl).quote({ ...REQUEST, fee }),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, "lifi_fee_invalid");
        assert.match((error as Error).message, /between 1 and 9999 bps/);
        return true;
      },
    );
    assert.equal(calls.length, 0);
  }
});

test("a fee quote needs a positive source amount", async () => {
  const wallet = "0x00000000000000000000000000000000000000cc";
  const fee = { asset: "usdc", amount: 0n, wallet, bps: 10 };
  const { fetchImpl, calls } = responding(fixtureWithFee(fee.amount, wallet));

  await assert.rejects(
    feeClient(fetchImpl).quote({ ...REQUEST, fromAmount: 0n, fee }),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, "lifi_fee_invalid");
      assert.match((error as Error).message, /source amount must be positive/);
      return true;
    },
  );
  assert.equal(calls.length, 0);
});

test("a distribution that is not included is refused", async () => {
  const wallet = "0x00000000000000000000000000000000000000cc";
  const fee = { asset: "usdc", amount: 10_000n, wallet, bps: 10 };
  const { fetchImpl } = responding(fixtureWithFee(fee.amount, wallet, { included: false }));

  await assert.rejects(
    feeClient(fetchImpl).quote({ ...REQUEST, fee }),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, "lifi_fee_mismatch");
      assert.match((error as Error).message, /different service fee/);
      return true;
    },
  );
});

test("a distribution whose total differs from the requested fee is refused", async () => {
  const wallet = "0x00000000000000000000000000000000000000cc";
  const fee = { asset: "usdc", amount: 10_000n, wallet, bps: 10 };
  const { fetchImpl } = responding(fixtureWithFee(fee.amount, wallet, { amount: "1" }));

  await assert.rejects(
    feeClient(fetchImpl).quote({ ...REQUEST, fee }),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, "lifi_fee_mismatch");
      assert.match((error as Error).message, /different service fee/);
      return true;
    },
  );
});

test("a route that omits or changes the requested fee is refused", async () => {
  const wallet = "0x00000000000000000000000000000000000000cc";
  const fee = { asset: "usdc", amount: 10_000n, wallet, bps: 10 };
  const changed = {
    ...FIXTURE,
    estimate: {
      ...FIXTURE.estimate,
      feeCosts: [
        {
          name: "Distributions",
          token: FIXTURE.action.fromToken,
          amount: "1",
          amountUSD: "0.000001",
          percentage: "0.0000001",
          included: true,
          feeSplit: {
            recipients: [
              { name: wallet, fee: "1", walletAddress: wallet, type: "DISTRIBUTION" },
            ],
          },
        },
      ],
    },
  };

  const changedClient = new LifiClient({
    fetchImpl: responding(changed).fetchImpl,
    integrator: INTEGRATOR,
  });
  await assert.rejects(changedClient.quote({ ...REQUEST, fee }), /different service fee/);

  const missingClient = new LifiClient({
    fetchImpl: responding(FIXTURE).fetchImpl,
    integrator: INTEGRATOR,
  });
  await assert.rejects(missingClient.quote({ ...REQUEST, fee }), /did not include the requested service fee/);
});

test("an API key is sent only when configured", async () => {
  const first = responding(FIXTURE);
  await new LifiClient({ fetchImpl: first.fetchImpl }).quote(REQUEST);
  assert.equal(first.calls[0]!.headers["x-lifi-api-key"], undefined);

  const second = responding(FIXTURE);
  await new LifiClient({ fetchImpl: second.fetchImpl, apiKey: "secret" }).quote(REQUEST);
  assert.equal(second.calls[0]!.headers["x-lifi-api-key"], "secret");
});

test("identical quotes share one request and a short cache", async () => {
  const { fetchImpl, calls } = responding(FIXTURE);
  let clock = 1_000;
  const client = new LifiClient({ fetchImpl, cacheTtlMs: 100, now: () => clock });

  const [first, second] = await Promise.all([client.quote(REQUEST), client.quote(REQUEST)]);
  assert.equal(first.id, second.id);
  assert.equal(calls.length, 1);

  clock += 50;
  await client.quote(REQUEST);
  assert.equal(calls.length, 1);

  clock += 51;
  await client.quote(REQUEST);
  assert.equal(calls.length, 2);
});

test("one caller's disconnect does not cancel another caller's shared quote", async () => {
  let calls = 0;
  const fetchImpl: FetchLike = async () => {
    calls += 1;
    await new Promise((resolve) => setTimeout(resolve, 20));
    return new Response(JSON.stringify(FIXTURE), { status: 200 });
  };
  const client = new LifiClient({ fetchImpl });
  const first = new AbortController();
  const firstPending = client.quote(REQUEST, { signal: first.signal });
  const secondPending = client.quote(REQUEST);
  first.abort();

  await assert.rejects(firstPending, /aborted/);
  assert.equal((await secondPending).id, "quote-1");
  assert.equal(calls, 1, "the shared fetch ran once");
});

test("a cache of zero still collapses concurrent requests", async () => {
  let calls = 0;
  const fetchImpl: FetchLike = async () => {
    calls += 1;
    await new Promise((resolve) => setTimeout(resolve, 5));
    return new Response(JSON.stringify(FIXTURE), { status: 200 });
  };
  const client = new LifiClient({ fetchImpl, cacheTtlMs: 0 });
  await Promise.all([client.quote(REQUEST), client.quote(REQUEST)]);
  assert.equal(calls, 1);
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

test("an upstream error body is not echoed to the caller", async () => {
  const { fetchImpl } = responding({ message: "internal host detail" }, 502);
  const client = new LifiClient({ fetchImpl });
  await assert.rejects(client.quote(REQUEST), (error: unknown) => {
    assert.match((error as Error).message, /HTTP 502/);
    assert.doesNotMatch((error as Error).message, /internal host detail/);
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

test("a malformed transaction payload is not sendable", async () => {
  for (const transactionRequest of [
    { to: "0x0000000000000000000000000000000000000000", data: "0xdeadbeef" },
    { to: "0x00000000000000000000000000000000000000ff", data: "0x" },
    { to: "0x00000000000000000000000000000000000000ff", data: "0xabc" },
    { to: "0x00000000000000000000000000000000000000ff", data: "0xdeadbeef", value: "not-a-quantity" },
  ]) {
    const { fetchImpl } = responding({ ...FIXTURE, transactionRequest });
    const quote = await new LifiClient({ fetchImpl }).quote(REQUEST);
    assert.equal(quote.transactionRequest, null);
  }
});

test("a token without a 20-byte address is refused", async () => {
  const broken = {
    ...FIXTURE,
    action: {
      ...FIXTURE.action,
      fromToken: { ...FIXTURE.action.fromToken, address: "0xaaa" },
    },
  };
  const { fetchImpl } = responding(broken);
  await assert.rejects(new LifiClient({ fetchImpl }).quote(REQUEST), /missing its amount or token fields/);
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
