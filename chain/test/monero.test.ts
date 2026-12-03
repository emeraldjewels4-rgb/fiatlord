import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { MoneroDaemonClient, createMoneroDaemonClient } from "../src/monero.ts";

const HASH = "a".repeat(64);

test("Monero daemon client uses the documented RPC methods", async () => {
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  const server = createServer((request, response) => {
    let raw = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      raw += chunk;
    });
    request.on("end", () => {
      const body = raw.length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : {};
      calls.push({ path: request.url ?? "", body });
      response.setHeader("content-type", "application/json");

      if (request.url === "/get_transaction_pool_stats") {
        response.end(JSON.stringify({ pool_stats: { txs_total: 2 }, status: "OK" }));
        return;
      }
      if (request.url === "/get_peer_list") {
        response.end(JSON.stringify({ white_list: [], gray_list: [], status: "OK" }));
        return;
      }
      if (request.url !== "/json_rpc") {
        response.statusCode = 404;
        response.end("not found");
        return;
      }

      const method = body.method;
      const params = (body.params ?? {}) as Record<string, unknown>;
      if (method === "get_info") {
        response.end(
          JSON.stringify({
            result: { height: 3_000_000, nettype: "mainnet", synchronized: true, status: "OK" },
          }),
        );
        return;
      }
      if (method === "get_block_count") {
        response.end(JSON.stringify({ result: { count: 3_000_001, status: "OK" } }));
        return;
      }
      if (method === "get_block_header_by_height") {
        response.end(
          JSON.stringify({
            result: { block_header: { height: params.height, hash: HASH }, status: "OK" },
          }),
        );
        return;
      }
      if (method === "get_block") {
        response.end(
          JSON.stringify({
            result: {
              block_header: {
                height: typeof params.height === "number" ? params.height : 1,
                hash: params.hash ?? HASH,
              },
              status: "OK",
            },
          }),
        );
        return;
      }
      if (method === "get_fee_estimate") {
        response.end(
          JSON.stringify({
            result: { fee: 20_000, fees: [20_000, 80_000], status: "OK" },
          }),
        );
        return;
      }
      response.end(JSON.stringify({ error: { code: -32601, message: "Method not found" } }));
    });
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;

  try {
    const client = new MoneroDaemonClient({
      baseUrl: `http://127.0.0.1:${address.port}/json_rpc/`,
    });

    assert.deepEqual(await client.info(), {
      height: 3_000_000,
      nettype: "mainnet",
      synchronized: true,
      status: "OK",
    });
    assert.equal(await client.blockCount(), 3_000_001);
    assert.deepEqual(await client.header(2_999_999), {
      block_header: { height: 2_999_999, hash: HASH },
      status: "OK",
    });
    assert.deepEqual(await client.block(2_999_998), {
      block_header: { height: 2_999_998, hash: HASH },
      status: "OK",
    });
    assert.deepEqual(await client.block(HASH.toUpperCase()), {
      block_header: { height: 1, hash: HASH },
      status: "OK",
    });
    assert.deepEqual(await client.fees(), {
      fee: 20_000,
      fees: [20_000, 80_000],
      status: "OK",
    });
    assert.deepEqual(await client.mempool(), {
      pool_stats: { txs_total: 2 },
      status: "OK",
    });
    assert.deepEqual(await client.peers(), {
      white_list: [],
      gray_list: [],
      status: "OK",
    });

    assert.deepEqual(calls.map((call) => call.path), [
      "/json_rpc",
      "/json_rpc",
      "/json_rpc",
      "/json_rpc",
      "/json_rpc",
      "/json_rpc",
      "/get_transaction_pool_stats",
      "/get_peer_list",
    ]);
    assert.deepEqual(calls[3]!.body.params, { height: 2_999_998 });
    assert.deepEqual(calls[4]!.body.params, { hash: HASH });
  } finally {
    server.close();
    await once(server, "close");
  }
});

test("Monero daemon errors and configuration fail closed", async () => {
  assert.throws(() => new MoneroDaemonClient({ baseUrl: "ftp://monero.example" }), /must use http or https/);
  assert.throws(
    () => new MoneroDaemonClient({ baseUrl: "https://user:pass@monero.example" }),
    /must not include credentials/,
  );
  assert.throws(
    () => new MoneroDaemonClient({ baseUrl: "https://monero.example/?x=1" }),
    /must not include a query/,
  );

  const client = new MoneroDaemonClient({ baseUrl: "https://monero.example" });
  await assert.rejects(() => client.header(-1), /non-negative integer/);
  await assert.rejects(() => client.block("not-a-block"), /height or a 64-character hash/);

  const rpcError = new MoneroDaemonClient({
    baseUrl: "https://monero.example",
    fetchImpl: async () =>
      new Response(JSON.stringify({ error: { code: -32601, message: "Method not found" } }), {
        headers: { "content-type": "application/json" },
      }),
  });
  await assert.rejects(() => rpcError.info(), /monerod: Method not found/);

  const notFound = new MoneroDaemonClient({
    baseUrl: "https://monero.example",
    fetchImpl: async () => new Response("not found", { status: 404 }),
  });
  await assert.rejects(() => notFound.info(), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "not_found");
    return true;
  });
});

test("Monero daemon client reads MONERO_RPC_URL", () => {
  const env = { MONERO_RPC_URL: "http://127.0.0.1:18081/json_rpc/" } as NodeJS.ProcessEnv;
  const client = createMoneroDaemonClient(env);
  assert.equal(client.baseUrl, "http://127.0.0.1:18081");
});
