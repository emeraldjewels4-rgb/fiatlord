import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import {
  DEFAULT_DOGECOIN_URL,
  DogecoinClient,
  createDogecoinClient,
} from "../src/dogecoin.ts";

const HASH = "b".repeat(64);

test("Dogecoin client uses the documented read-only RPC methods", async () => {
  const calls: { method: string; params: unknown[] }[] = [];
  const server = createServer((request, response) => {
    let raw = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      raw += chunk;
    });
    request.on("end", () => {
      const body = raw.length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : {};
      const method = String(body.method ?? "");
      calls.push({ method, params: (body.params ?? []) as unknown[] });
      response.setHeader("content-type", "application/json");

      const answer = (result: unknown): void => {
        response.end(JSON.stringify({ result, error: null, id: 1 }));
      };

      if (method === "getblockchaininfo") {
        answer({ chain: "main", blocks: 6_491_918, bestblockhash: HASH, initialblockdownload: false });
        return;
      }
      if (method === "getblockcount") {
        answer(6_491_918);
        return;
      }
      if (method === "getblockhash") {
        answer(HASH);
        return;
      }
      if (method === "getblock") {
        answer({ hash: HASH, height: 6_491_917, tx: ["c".repeat(64)] });
        return;
      }
      if (method === "getmempoolinfo") {
        answer({ size: 2, bytes: 500, mempoolminfee: 0.001 });
        return;
      }
      response.end(JSON.stringify({ result: null, error: { code: -32601, message: "Method not found" }, id: 1 }));
    });
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;

  try {
    const client = new DogecoinClient({ baseUrl: `http://127.0.0.1:${address.port}/` });

    assert.deepEqual(await client.info(), {
      chain: "main",
      blocks: 6_491_918,
      bestblockhash: HASH,
      initialblockdownload: false,
    });
    assert.equal(await client.height(), 6_491_918);
    assert.deepEqual(await client.block(6_491_917), {
      hash: HASH,
      height: 6_491_917,
      tx: ["c".repeat(64)],
    });
    assert.deepEqual(await client.block(HASH.toUpperCase()), {
      hash: HASH,
      height: 6_491_917,
      tx: ["c".repeat(64)],
    });
    assert.deepEqual(await client.mempool(), { size: 2, bytes: 500, mempoolminfee: 0.001 });

    assert.deepEqual(
      calls.map((call) => call.method),
      ["getblockchaininfo", "getblockcount", "getblockhash", "getblock", "getblock", "getmempoolinfo"],
    );
    assert.deepEqual(calls[2]!.params, [6_491_917]);
    assert.deepEqual(calls[3]!.params, [HASH, 1]);
    assert.deepEqual(calls[4]!.params, [HASH, 1], "a hash skips getblockhash");
  } finally {
    server.close();
    await once(server, "close");
  }
});

test("Dogecoin client fails closed on bad input, RPC errors and rate limits", async () => {
  assert.throws(
    () => new DogecoinClient({ baseUrl: "ftp://doge.example" }),
    /must use http or https/,
  );
  assert.throws(
    () => new DogecoinClient({ baseUrl: "https://user:pass@doge.example" }),
    /must not include credentials/,
  );
  assert.throws(
    () => new DogecoinClient({ baseUrl: "https://doge.example/?x=1" }),
    /must not include a query/,
  );

  const client = new DogecoinClient({ baseUrl: "https://doge.example" });
  await assert.rejects(() => client.block(-1), /non-negative integer/);
  await assert.rejects(() => client.block("not-a-block"), /height or a 64-character hash/);

  const rpcError = new DogecoinClient({
    baseUrl: "https://doge.example",
    fetchImpl: async () =>
      new Response(
        JSON.stringify({ result: null, error: { code: -5, message: "Block not found" }, id: 1 }),
        { headers: { "content-type": "application/json" } },
      ),
  });
  await assert.rejects(() => rpcError.block(HASH), /Dogecoin RPC: Block not found/);

  const limited = new DogecoinClient({
    baseUrl: "https://doge.example",
    fetchImpl: async () =>
      new Response(JSON.stringify({ statusCode: 429, message: "too many requests" }), {
        status: 429,
        headers: { "content-type": "application/json" },
      }),
  });
  await assert.rejects(() => limited.height(), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "dogecoin_rate_limited");
    assert.match((error as Error).message, /5 requests per minute/);
    return true;
  });

  const invalidCount = new DogecoinClient({
    baseUrl: "https://doge.example",
    fetchImpl: async () =>
      new Response(JSON.stringify({ result: "many", error: null, id: 1 }), {
        headers: { "content-type": "application/json" },
      }),
  });
  await assert.rejects(() => invalidCount.height(), /invalid block count/);
});

test("Dogecoin client reads DOGECOIN_RPC_URL and has a public default", () => {
  const env = { DOGECOIN_RPC_URL: "http://127.0.0.1:22555/" } as NodeJS.ProcessEnv;
  assert.equal(createDogecoinClient(env).baseUrl, "http://127.0.0.1:22555");
  assert.equal(createDogecoinClient({} as NodeJS.ProcessEnv).baseUrl, DEFAULT_DOGECOIN_URL);
});
