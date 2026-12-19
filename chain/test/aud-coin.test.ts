import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import test from "node:test";
import { createXeAudValuationClient, XeAudValuationClient } from "../src/aud-coin.ts";
import type { AudCoinValuation, XeAudCoinQuote } from "../src/aud-coin.ts";
import { AudLiquidityLedger } from "../src/aud-liquidity.ts";
import { ChainError } from "../src/errors.ts";
import { startNode } from "../src/node.ts";
import { silentLogger, tempDir, testConfig } from "./helpers.ts";

const NOW = Date.UTC(2026, 11, 19, 0, 0, 0);

function xeBody(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    terms: "https://www.xe.com/legal",
    privacy: "https://www.xe.com/privacy",
    from: "AUD",
    amount: 1,
    timestamp: "2026-12-19T00:00:00Z",
    to: [{ quotecurrency: "USD", mid: 0.65 }, { quotecurrency: "USDC", mid: 0.6412 }],
    ...overrides,
  });
}

test("XE AUD/USDC valuation uses the exact mid rate, auth and integer rounding", async () => {
  const requests: { url: URL; init: RequestInit | undefined }[] = [];
  const client = createXeAudValuationClient(
    { XE_API_KEY: "test-key", XE_API_URL: "https://xe.test/v1/convert_from" },
    {
      now: () => NOW,
      cacheTtlMs: 60_000,
      fetchImpl: async (input, init) => {
        requests.push({ url: new URL(String(input)), init });
        return new Response(xeBody(), { status: 200, headers: { "content-type": "application/json" } });
      },
    },
  );

  assert.equal(client.configured, true);
  assert.deepEqual(client.status(), {
    configured: true,
    source: "xe.com",
    pair: "AUD/USDC",
    url: "https://xe.test/v1/convert_from",
  });

  const quote = await client.quote(100n, 0);
  assert.equal(quote.ok, true);
  assert.equal(quote.asset, "AUD");
  assert.equal(quote.external, true);
  assert.equal(quote.issued, false);
  assert.equal(quote.backing, "1:1");
  assert.equal(quote.audCents, "100");
  assert.equal(quote.aud, "1.00");
  assert.equal(quote.xe.source, "xe.com");
  assert.equal(quote.xe.pair, "AUD/USDC");
  assert.equal(quote.xe.rate, "0.6412");
  assert.equal(quote.xe.asOf, "2026-12-19T00:00:00Z");
  assert.equal(quote.inflationAdjustedRate, "0.6412");
  assert.equal(quote.usdc.asset, "USDC");
  assert.equal(quote.usdc.decimals, 6);
  assert.equal(quote.usdc.units, "641200");
  assert.equal(quote.usdc.amount, "0.6412");
  assert.equal(quote.usdc.rounding, "floor");
  assert.equal(quote.usdc.settlement, "quote-only");
  assert.equal(quote.quoteOnly, true);
  assert.deepEqual(quote.redemption, {
    supported: false,
    reason: "AUD stays external; this route only values AUD and does not redeem it for USDC.",
  });

  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.url.origin + requests[0]!.url.pathname, "https://xe.test/v1/convert_from");
  assert.equal(requests[0]!.url.searchParams.get("from"), "AUD");
  assert.equal(requests[0]!.url.searchParams.get("to"), "USDC");
  assert.equal(requests[0]!.url.searchParams.get("amount"), "1");
  assert.equal(requests[0]!.url.searchParams.get("crypto"), "true");
  assert.equal((requests[0]!.init?.headers as Record<string, string>).authorization, "Bearer test-key");

  const inflated = await client.quote("100", 250);
  assert.equal(inflated.inflationBps, 250);
  assert.equal(inflated.inflationAdjustedRate, "0.625560975609");
  assert.equal(inflated.usdc.units, "625560");
  assert.equal(inflated.usdc.amount, "0.62556");
  assert.equal(requests.length, 1, "the XE rate is cached inside its short window");

  const zero = await client.quote(0n, 0);
  assert.equal(zero.aud, "0.00");
  assert.equal(zero.usdc.units, "0");
  assert.equal(zero.usdc.amount, "0");
});

test("XE AUD/USDC valuation supports Basic auth and rejects bad input or upstream data", async () => {
  let auth = "";
  const basic = new XeAudValuationClient({
    apiKey: "key-1",
    accountId: "account-1",
    apiUrl: "https://xe.test/v1/convert_from",
    now: () => NOW,
    fetchImpl: async (_input, init) => {
      auth = (init?.headers as Record<string, string>).authorization ?? "";
      return new Response(xeBody(), { status: 200 });
    },
  });
  await basic.quote(1n);
  assert.equal(auth, `Basic ${Buffer.from("account-1:key-1").toString("base64")}`);

  const missing = new XeAudValuationClient({ fetchImpl: async () => new Response("{}") });
  assert.equal(missing.configured, false);
  await assert.rejects(
    missing.quote(100n),
    (error: any) => error.code === "xe_not_configured" && /XE_API_KEY/.test(error.message),
  );

  const unauthorized = new XeAudValuationClient({
    apiKey: "bad",
    apiUrl: "https://xe.test/v1/convert_from",
    fetchImpl: async () => new Response("nope", { status: 401 }),
  });
  await assert.rejects(
    unauthorized.quote(100n),
    (error: any) => error.code === "xe_auth_failed" && /HTTP 401/.test(error.message),
  );

  const badBody = new XeAudValuationClient({
    apiKey: "key",
    apiUrl: "https://xe.test/v1/convert_from",
    fetchImpl: async () => new Response(JSON.stringify({ from: "AUD", to: [] }), { status: 200 }),
  });
  await assert.rejects(
    badBody.quote(100n),
    (error: any) => error.code === "xe_unavailable" && /AUD\/USDC/.test(error.message),
  );

  await assert.rejects(basic.quote(-1n), (error: any) => error.code === "bad_request");
  await assert.rejects(basic.quote(100n, -1), (error: any) => error.code === "bad_request");
  await assert.rejects(basic.quote(100n, 100001), (error: any) => error.code === "bad_request");
  await assert.rejects(basic.quote(100n, "1.5"), (error: any) => error.code === "bad_request");
});

test("the public AUD coin route values the reserve and accepts aud, audCents and inflationBps", async (t) => {
  const config = await testConfig();
  t.after(() => rm(config.dataDir, { recursive: true, force: true }));
  const liquidity = new AudLiquidityLedger();
  await liquidity.place(250n);
  const calls: { audCents: bigint; inflationBps: number }[] = [];
  const audValuation: AudCoinValuation = {
    configured: true,
    status: () => ({ configured: true, source: "xe.com", pair: "AUD/USDC", url: "https://xe.test" }),
    quote: async (audCentsInput, inflationBps = 0): Promise<XeAudCoinQuote> => {
      const audCents = BigInt(audCentsInput);
      calls.push({ audCents, inflationBps });
      return {
        ok: true,
        asset: "AUD",
        external: true,
        issued: false,
        backing: "1:1",
        audCents: audCents.toString(),
        aud: "2.50",
        inflationBps,
        inflationCorrection: {
          formula: "rate * 10000 / (10000 + inflationBps)",
          scale: "10000",
        },
        xe: {
          source: "xe.com",
          pair: "AUD/USDC",
          rate: "0.6412",
          asOf: "2026-12-19T00:00:00Z",
          fetchedAt: "2026-12-19T00:00:00Z",
        },
        inflationAdjustedRate: "0.6412",
        quoteOnly: true,
        redemption: {
          supported: false,
          reason: "AUD stays external; this route only values AUD and does not redeem it for USDC.",
        },
        usdc: {
          asset: "USDC",
          decimals: 6,
          units: "1603000",
          amount: "1.603",
          rounding: "floor",
          settlement: "quote-only",
        },
        note: "Read-only valuation.",
      };
    },
  };
  const node = await startNode({ config, liquidity, audValuation, mine: false, log: silentLogger });
  const base = `http://127.0.0.1:${node.ports.rpc}`;
  try {
    const reserve = await fetch(`${base}/api/liquidity/aud-coin`);
    assert.equal(reserve.status, 200);
    const reserveBody = (await reserve.json()) as { audCents: string };
    assert.equal(reserveBody.audCents, "250");

    const aud = await fetch(`${base}/api/liquidity/aud-coin?aud=1.00&inflationBps=250`);
    assert.equal(aud.status, 200);
    const audBody = (await aud.json()) as { audCents: string; inflationBps: number };
    assert.equal(audBody.audCents, "100");
    assert.equal(audBody.inflationBps, 250);

    const cents = await fetch(`${base}/api/liquidity/aud-coin?audCents=5`);
    assert.equal(cents.status, 200);
    assert.equal(((await cents.json()) as { audCents: string }).audCents, "5");
    assert.deepEqual(calls, [
      { audCents: 250n, inflationBps: 0 },
      { audCents: 100n, inflationBps: 250 },
      { audCents: 5n, inflationBps: 0 },
    ]);

    const both = await fetch(`${base}/api/liquidity/aud-coin?aud=1.00&audCents=100`);
    assert.equal(both.status, 400);
    const badInflation = await fetch(`${base}/api/liquidity/aud-coin?inflationBps=-1`);
    assert.equal(badInflation.status, 400);

    const postQuote = await fetch(`${base}/api/liquidity/aud-coin`, { method: "POST" });
    assert.equal(postQuote.status, 405);
    assert.equal(postQuote.headers.get("allow"), "GET");
    const postBody = (await postQuote.json()) as { code: string; error: string };
    assert.equal(postBody.code, "method_not_allowed");
    assert.match(postBody.error, /quote-only/);
    assert.match(postBody.error, /does not support USDC redemption/);

    const postRedeem = await fetch(`${base}/api/liquidity/aud-coin/redeem`, { method: "POST" });
    assert.equal(postRedeem.status, 404);
    assert.equal(calls.length, 3, "non-GET requests and redemption paths do not create quotes");
  } finally {
    await node.stop();
  }
});

test("the AUD coin route returns 503 when XE.com is not configured", async (t) => {
  const config = await testConfig();
  t.after(() => rm(config.dataDir, { recursive: true, force: true }));
  const audValuation: AudCoinValuation = {
    configured: false,
    status: () => ({ configured: false, source: "xe.com", pair: "AUD/USDC", url: "https://xe.test" }),
    quote: async () => {
      throw new ChainError("XE currency feed is not configured; set XE_API_KEY", "xe_not_configured");
    },
  };
  const node = await startNode({ config, audValuation, mine: false, log: silentLogger });
  try {
    const response = await fetch(`http://127.0.0.1:${node.ports.rpc}/api/liquidity/aud-coin`);
    assert.equal(response.status, 503);
    const body = (await response.json()) as { code: string; error: string };
    assert.equal(body.code, "xe_not_configured");
    assert.match(body.error, /XE_API_KEY/);
  } finally {
    await node.stop();
  }
});
