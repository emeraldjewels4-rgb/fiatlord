import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createElectrumClient,
  DEFAULT_BITCOIN_RPC_URL,
  ElectrumClient,
} from "../src/electrs.ts";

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
const ADDRESS = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";

// The real block-0 header and its display hash, so the double-SHA/reverse step
// is checked against a known vector rather than against itself.
const GENESIS_HEADER =
  "0100000000000000000000000000000000000000000000000000000000000000000000003ba3edfd7a7b12b27ac72c3e67768f617fc81bc3888a51323a9fb8aa4b1e5e4a29ab5f49ffff001d1dac2b7c";
const GENESIS_HASH = "000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f";

test("speaks JSON-RPC and computes the tip hash from the header", async () => {
  const { calls, fetchImpl } = fakeFetch({ height: 0, hex: GENESIS_HEADER });
  const client = new ElectrumClient({ fetchImpl });

  const tip = await client.tip();

  assert.deepEqual(tip, { height: 0, header: GENESIS_HEADER, hash: GENESIS_HASH });
  assert.equal(calls[0]!.url, DEFAULT_BITCOIN_RPC_URL);
  assert.equal(calls[0]!.body.jsonrpc, "2.0");
  assert.equal(calls[0]!.body.method, "blockchain.headers.subscribe");
  assert.deepEqual(calls[0]!.body.params, []);
});

test("sends the key as x-api-key and omits it when none is set", async () => {
  const withKey = fakeFetch({ height: 0, hex: GENESIS_HEADER });
  await new ElectrumClient({ apiKey: "tatum-key", fetchImpl: withKey.fetchImpl }).tip();
  assert.equal(withKey.calls[0]!.headers["x-api-key"], "tatum-key");

  const withoutKey = fakeFetch({ height: 0, hex: GENESIS_HEADER });
  await new ElectrumClient({ fetchImpl: withoutKey.fetchImpl }).tip();
  assert.equal(withoutKey.calls[0]!.headers["x-api-key"], undefined);
});

test("exposes a public call and passes method arguments through", async () => {
  const { calls, fetchImpl } = fakeFetch(GENESIS_HEADER);
  const client = new ElectrumClient({ baseUrl: "https://btc.example/", fetchImpl });

  await client.call("server.ping", []);
  await client.blockHeader(840000);
  await client.transaction(TXID);
  await client.transactionHex(TXID);
  await client.scripthashUtxos(SCRIPTHASH);
  await client.scripthashBalance(SCRIPTHASH);
  await client.scripthashHistory(SCRIPTHASH);
  await client.feeHistogram();

  assert.deepEqual(
    calls.map((call) => [call.body.method, call.body.params]),
    [
      ["server.ping", []],
      ["blockchain.block.header", [840000]],
      ["blockchain.transaction.get", [TXID, true]],
      ["blockchain.transaction.get", [TXID, false]],
      ["blockchain.scripthash.listunspent", [SCRIPTHASH]],
      ["blockchain.scripthash.get_balance", [SCRIPTHASH]],
      ["blockchain.scripthash.get_history", [SCRIPTHASH]],
      ["mempool.get_fee_histogram", []],
    ],
  );
  assert.ok(calls.every((call) => call.url === "https://btc.example"));
});

test("negotiates the server version", async () => {
  const { calls, fetchImpl } = fakeFetch(["electrs/0.12.1", "1.4"]);
  const version = await new ElectrumClient({ fetchImpl }).serverVersion();

  assert.deepEqual(version, ["electrs/0.12.1", "1.4"]);
  assert.equal(calls[0]!.body.method, "server.version");
  assert.deepEqual(calls[0]!.body.params, ["loveriver-entangle", "1.4"]);
});

test("returns the raw BTC/kB fee estimate, including -1", async () => {
  const estimate = await new ElectrumClient({ fetchImpl: fakeFetch(0.0001).fetchImpl }).feeEstimate(6);
  assert.equal(estimate, 0.0001);

  const unknown = await new ElectrumClient({ fetchImpl: fakeFetch(-1).fetchImpl }).feeEstimate(2);
  assert.equal(unknown, -1);
});

test("accepts only raw scripthashes for scripthash lookups", async () => {
  const { calls, fetchImpl } = fakeFetch({});
  const client = new ElectrumClient({ fetchImpl });
  const upper = SCRIPTHASH.toUpperCase();

  await client.scripthashBalance(`  ${upper}\n`);
  assert.deepEqual(calls[0]!.body.params, [SCRIPTHASH]);

  await assert.rejects(() => client.scripthashBalance(ADDRESS), /Electrum scripthash/);
  await assert.rejects(() => client.scripthashUtxos("not-a-scripthash"), /Electrum scripthash/);
  await assert.rejects(() => client.scripthashHistory("8b01df4e"), /Electrum scripthash/);
});

test("maps JSON-RPC errors, the missing key and the rate limit", async () => {
  const unsupported = new ElectrumClient({
    fetchImpl: (async () =>
      new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32601, message: "Method not found" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch,
  });
  await assert.rejects(() => unsupported.tip(), /does not support blockchain\.headers\.subscribe/);

  const unauthorized = new ElectrumClient({
    fetchImpl: (async () => new Response("Forbidden", { status: 401 })) as typeof fetch,
  });
  await assert.rejects(() => unauthorized.tip(), /TATUM_API_KEY/);

  const limited = new ElectrumClient({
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
  const client = new ElectrumClient({ fetchImpl });

  await assert.rejects(() => client.transaction("abc"), /64 hex/);
  await assert.rejects(() => client.transactionHex("abc"), /64 hex/);
  await assert.rejects(() => client.blockHeader(-1), /non-negative/);
  await assert.rejects(() => client.feeEstimate(0), /confirmation target/);

  assert.equal(calls.length, 0);
});

test("rejects a block header that is not 80 bytes", async () => {
  const { fetchImpl } = fakeFetch("00");
  await assert.rejects(
    () => new ElectrumClient({ fetchImpl }).blockHeader(0),
    /2-character header.*expected 160/,
  );
});

test("rejects invalid server and transaction results", async () => {
  const badVersion = new ElectrumClient({ fetchImpl: fakeFetch(["electrs/0.12.1"]).fetchImpl });
  await assert.rejects(() => badVersion.serverVersion(), /no server version/);

  const badHex = new ElectrumClient({ fetchImpl: fakeFetch({ hex: "00ff" }).fetchImpl });
  await assert.rejects(() => badHex.transactionHex(TXID), /no transaction hex/);

  const badEstimate = new ElectrumClient({ fetchImpl: fakeFetch("cheap").fetchImpl });
  await assert.rejects(() => badEstimate.feeEstimate(2), /invalid fee estimate/);
});

test("caps an oversized JSON-RPC response", async () => {
  const client = new ElectrumClient({
    maxResponseBytes: 16,
    fetchImpl: (async () =>
      new Response(JSON.stringify({ result: "x".repeat(100) }), { status: 200 })) as typeof fetch,
  });

  await assert.rejects(() => client.call("server.ping"), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "bitcoin_bad_response");
    assert.match((error as Error).message, /response exceeded 16 bytes/);
    return true;
  });
});

test("rejects a JSON-RPC response without a result", async () => {
  const client = new ElectrumClient({
    fetchImpl: (async () =>
      new Response(JSON.stringify({ jsonrpc: "2.0", id: 1 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch,
  });

  await assert.rejects(() => client.transaction(TXID), /returned no result for blockchain\.transaction\.get/);
});

test("defaults to the Tatum Bitcoin mainnet Electrs gateway", () => {
  assert.equal(DEFAULT_BITCOIN_RPC_URL, "https://bitcoin-mainnet-electrs.gateway.tatum.io");
});

test("reads the endpoint and key from the environment", async () => {
  const { calls, fetchImpl } = fakeFetch({ height: 0, hex: GENESIS_HEADER });
  const client = createElectrumClient(
    { BITCOIN_RPC_URL: "https://env.example", TATUM_API_KEY: "env-key" } as NodeJS.ProcessEnv,
    { fetchImpl },
  );

  await client.tip();
  assert.equal(calls[0]!.url, "https://env.example");
  assert.equal(calls[0]!.headers["x-api-key"], "env-key");
});

test("broadcast submits signed hex and returns the gateway transaction ID", async () => {
  const raw = "01".repeat(75);
  const id = "ab".repeat(32);
  let requests = 0;
  const client = new ElectrumClient({ fetchImpl: async (_url, init) => {
    requests++;
    const rpc = JSON.parse(String(init?.body));
    assert.equal(rpc.method, "blockchain.transaction.broadcast");
    assert.deepEqual(rpc.params, [raw]);
    return Response.json({ jsonrpc: "2.0", id: rpc.id, result: id });
  } });
  await assert.rejects(client.broadcastTransaction("invalid"), /signed Bitcoin transaction/);
  assert.equal(await client.broadcastTransaction(raw), id);
  assert.equal(requests, 1);
});
