import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import {
  DEFAULT_BITCOIN_URL,
  BitcoinClient,
  createBitcoinClient,
} from "../src/bitcoin.ts";

const HASH = "b".repeat(64);

test("Bitcoin client uses the documented read-only RPC methods", async () => {
  const calls: { method: string; params: unknown[]; apiKey: string | undefined }[] = [];
  const server = createServer((request, response) => {
    let raw = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      raw += chunk;
    });
    request.on("end", () => {
      const body = raw.length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : {};
      const method = String(body.method ?? "");
      calls.push({
        method,
        params: (body.params ?? []) as unknown[],
        apiKey: request.headers["x-api-key"] as string | undefined,
      });
      response.setHeader("content-type", "application/json");

      const answer = (result: unknown): void => {
        response.end(JSON.stringify({ result, error: null, id: 1 }));
      };

      if (method === "getblockchaininfo") {
        answer({ chain: "main", blocks: 870_000, bestblockhash: HASH, initialblockdownload: false });
        return;
      }
      if (method === "getblockcount") {
        answer(870_000);
        return;
      }
      if (method === "getblockhash") {
        answer(HASH);
        return;
      }
      if (method === "getblock") {
        answer({ hash: HASH, height: 869_999, tx: ["c".repeat(64)] });
        return;
      }
      if (method === "getmempoolinfo") {
        answer({ size: 2, bytes: 500, mempoolminfee: 0.00001 });
        return;
      }
      response.end(JSON.stringify({ result: null, error: { code: -32601, message: "Method not found" }, id: 1 }));
    });
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;

  try {
    const client = new BitcoinClient({
      baseUrl: `http://127.0.0.1:${address.port}/`,
      apiKey: "test-key",
    });

    assert.deepEqual(await client.info(), {
      chain: "main",
      blocks: 870_000,
      bestblockhash: HASH,
      initialblockdownload: false,
    });
    assert.equal(await client.height(), 870_000);
    assert.deepEqual(await client.block(869_999), {
      hash: HASH,
      height: 869_999,
      tx: ["c".repeat(64)],
    });
    assert.deepEqual(await client.block(HASH.toUpperCase()), {
      hash: HASH,
      height: 869_999,
      tx: ["c".repeat(64)],
    });
    assert.deepEqual(await client.mempool(), { size: 2, bytes: 500, mempoolminfee: 0.00001 });

    assert.deepEqual(
      calls.map((call) => call.method),
      ["getblockchaininfo", "getblockcount", "getblockhash", "getblock", "getblock", "getmempoolinfo"],
    );
    assert.deepEqual(calls[2]!.params, [869_999]);
    assert.deepEqual(calls[3]!.params, [HASH, 1]);
    assert.deepEqual(calls[4]!.params, [HASH, 1], "a hash skips getblockhash");
    assert.ok(calls.every((call) => call.apiKey === "test-key"));
  } finally {
    server.close();
    await once(server, "close");
  }
});

test("Bitcoin client sends no API key unless one is configured", async () => {
  let seen: Record<string, string> | undefined;
  const client = new BitcoinClient({
    baseUrl: "https://bitcoin.example",
    fetchImpl: async (_input, init) => {
      seen = init?.headers as Record<string, string>;
      return new Response(JSON.stringify({ result: 1, error: null, id: 1 }), {
        headers: { "content-type": "application/json" },
      });
    },
  });

  assert.equal(await client.height(), 1);
  assert.equal(seen?.["x-api-key"], undefined);
});

test("Bitcoin client fails closed on bad input, RPC errors and HTTP errors", async () => {
  assert.throws(
    () => new BitcoinClient({ baseUrl: "ftp://btc.example" }),
    /must use http or https/,
  );
  assert.throws(
    () => new BitcoinClient({ baseUrl: "https://user:pass@btc.example" }),
    /must not include credentials/,
  );
  assert.throws(
    () => new BitcoinClient({ baseUrl: "https://btc.example/?x=1" }),
    /must not include a query/,
  );

  const client = new BitcoinClient({ baseUrl: "https://btc.example" });
  await assert.rejects(() => client.block(-1), /non-negative integer/);
  await assert.rejects(() => client.block("not-a-block"), /height or a 64-character hash/);

  const rpcError = new BitcoinClient({
    baseUrl: "https://btc.example",
    fetchImpl: async () =>
      new Response(
        JSON.stringify({ result: null, error: { code: -5, message: "Block not found" }, id: 1 }),
        { headers: { "content-type": "application/json" } },
      ),
  });
  await assert.rejects(() => rpcError.block(HASH), /Bitcoin RPC: Block not found/);

  const limited = new BitcoinClient({
    baseUrl: "https://btc.example",
    fetchImpl: async () =>
      new Response(JSON.stringify({ statusCode: 429, message: "too many requests" }), {
        status: 429,
        headers: { "content-type": "application/json" },
      }),
  });
  await assert.rejects(() => limited.height(), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "bitcoin_rate_limited");
    assert.match((error as Error).message, /rate limit/);
    return true;
  });

  const unauthorized = new BitcoinClient({
    baseUrl: "https://btc.example",
    fetchImpl: async () =>
      new Response(JSON.stringify({ message: "missing key" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      }),
  });
  await assert.rejects(() => unauthorized.height(), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "bitcoin_unauthorized");
    assert.match((error as Error).message, /BITCOIN_RPC_API_KEY/);
    return true;
  });

  const invalidCount = new BitcoinClient({
    baseUrl: "https://btc.example",
    fetchImpl: async () =>
      new Response(JSON.stringify({ result: "many", error: null, id: 1 }), {
        headers: { "content-type": "application/json" },
      }),
  });
  await assert.rejects(() => invalidCount.height(), /invalid block count/);
});

test("Bitcoin client reads BITCOIN_RPC_URL and has a mainnet default", () => {
  const env = { BITCOIN_RPC_URL: "http://127.0.0.1:8332/" } as NodeJS.ProcessEnv;
  assert.equal(createBitcoinClient(env).baseUrl, "http://127.0.0.1:8332");
  assert.equal(createBitcoinClient({} as NodeJS.ProcessEnv).baseUrl, DEFAULT_BITCOIN_URL);
  assert.equal(DEFAULT_BITCOIN_URL, "https://bitcoin-mainnet.gateway.tatum.io");
});
