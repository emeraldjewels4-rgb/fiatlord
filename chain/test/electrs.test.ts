import assert from "node:assert/strict";
import { test } from "node:test";
import { createElectrsClient, DEFAULT_BITCOIN_RPC_URL, ElectrsClient } from "../src/electrs.ts";

interface Call {
  url: string;
  headers: Record<string, string>;
  body: { jsonrpc?: string; id?: number; method?: string; params?: unknown[] };
}

function fakeFetch(
  result: unknown,
  status = 200,
): { calls: Call[]; fetchImpl: typeof fetch } {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(url),
      headers: { ...((init?.headers ?? {}) as Record<string, string>) },
      body: JSON.parse(String(init?.body ?? "{}")) as Call["body"],
    });
    const text = JSON.stringify({ jsonrpc: "2.0", id: 1, result });
    return new Response(text, { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

const TXID = "a".repeat(64);
const SCRIPTHASH = "b".repeat(64);

// The real block-0 header and its display hash, so the double-SHA/reverse step
// is checked against a known vector rather than against itself.
const GENESIS_HEADER =
  "0100000000000000000000000000000000000000000000000000000000000000000000003ba3edfd7a7b12b27ac72c3e67768f617fc81bc3888a51323a9fb8aa4b1e5e4a29ab5f49ffff001d1dac2b7c";
const GENESIS_HASH = "000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f";

test("speaks JSON-RPC and computes the tip hash from the header", async () => {
  const { calls, fetchImpl } = fakeFetch({ height: 0, hex: GENESIS_HEADER });
  const client = new ElectrsClient({ fetchImpl });

  const tip = await client.tip();

  assert.deepEqual(tip, { height: 0, header: GENESIS_HEADER, hash: GENESIS_HASH });
  assert.equal(calls[0]!.url, DEFAULT_BITCOIN_RPC_URL);
  assert.equal(calls[0]!.body.jsonrpc, "2.0");
  assert.equal(calls[0]!.body.method, "blockchain.headers.subscribe");
  assert.deepEqual(calls[0]!.body.params, []);
});

test("sends the key as x-api-key and omits it when none is set", async () => {
  const withKey = fakeFetch(["electrs/0.12.1", "1.4"]);
  await new ElectrsClient({ apiKey: "tatum-key", fetchImpl: withKey.fetchImpl }).serverVersion();
  assert.equal(withKey.calls[0]!.headers["x-api-key"], "tatum-key");

  const withoutKey = fakeFetch(["electrs/0.12.1", "1.4"]);
  await new ElectrsClient({ fetchImpl: withoutKey.fetchImpl }).serverVersion();
  assert.equal(withoutKey.calls[0]!.headers["x-api-key"], undefined);
});

test("passes method arguments and the verbose flag through", async () => {
  const { calls, fetchImpl } = fakeFetch(GENESIS_HEADER);
  const client = new ElectrsClient({ baseUrl: "https://btc.example/", fetchImpl });

  await client.blockHeader(840000);
  await client.transaction(TXID);
  await client.transaction(TXID, false);
  await client.scripthashUtxos(SCRIPTHASH);
  await client.scripthashBalance(SCRIPTHASH);
  await client.scripthashHistory(SCRIPTHASH);

  assert.deepEqual(
    calls.map((call) => [call.body.method, call.body.params]),
    [
      ["blockchain.block.header", [840000]],
      ["blockchain.transaction.get", [TXID, true]],
      ["blockchain.transaction.get", [TXID, false]],
      ["blockchain.scripthash.listunspent", [SCRIPTHASH]],
      ["blockchain.scripthash.get_balance", [SCRIPTHASH]],
      ["blockchain.scripthash.get_history", [SCRIPTHASH]],
    ],
  );
  assert.ok(calls.every((call) => call.url === "https://btc.example"));
});

test("converts a BTC/kB estimate to sat/vB", async () => {
  const { calls, fetchImpl } = fakeFetch(0.0001);
  const estimate = await new ElectrsClient({ fetchImpl }).fees(6);

  assert.deepEqual(estimate, { blocks: 6, btcPerKB: 0.0001, satPerVByte: 10 });
  assert.deepEqual(calls[0]!.body.params, [6]);
});

test("maps JSON-RPC errors, the missing key and the rate limit", async () => {
  const unsupported = new ElectrsClient({
    fetchImpl: (async () =>
      new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32601, message: "Method not found" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch,
  });
  await assert.rejects(() => unsupported.serverVersion(), /does not support server\.version/);

  const unauthorized = new ElectrsClient({
    fetchImpl: (async () => new Response("Forbidden", { status: 401 })) as typeof fetch,
  });
  await assert.rejects(() => unauthorized.serverVersion(), /TATUM_API_KEY/);

  const limited = new ElectrsClient({
    fetchImpl: (async () =>
      new Response(JSON.stringify({ statusCode: 429, message: "You have exceeded your limit" }), {
        status: 429,
        headers: { "content-type": "application/json" },
      })) as typeof fetch,
  });
  await assert.rejects(() => limited.tip(), /rate limit reached.*5 requests a minute/s);
});

test("rejects malformed arguments before any request", async () => {
  const { calls, fetchImpl } = fakeFetch({});
  const client = new ElectrsClient({ fetchImpl });

  await assert.rejects(() => client.transaction("abc"), /64 hex/);
  await assert.rejects(() => client.blockHeader(-1), /non-negative/);
  await assert.rejects(() => client.scripthashBalance("not-a-hash"), /scripthash is required/);
  await assert.rejects(() => client.fees(0), /confirmation target/);

  assert.equal(calls.length, 0);
});

test("reports a missing fee estimate instead of inventing one", async () => {
  const { fetchImpl } = fakeFetch(-1);
  await assert.rejects(() => new ElectrsClient({ fetchImpl }).fees(2), /no fee estimate/);
});

test("reads the endpoint and key from the environment", async () => {
  const { calls, fetchImpl } = fakeFetch({ height: 0, hex: GENESIS_HEADER });
  const client = createElectrsClient(
    { BITCOIN_RPC_URL: "https://env.example", TATUM_API_KEY: "env-key" } as NodeJS.ProcessEnv,
    { fetchImpl },
  );

  await client.tip();
  assert.equal(calls[0]!.url, "https://env.example");
  assert.equal(calls[0]!.headers["x-api-key"], "env-key");
});
