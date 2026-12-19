import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { startNode } from "../src/node.ts";
import {
  DEFAULT_ORDISCAN_RPC_URL,
  ORDISCAN_RPC_READ_METHODS,
  OrdiscanRpcClient,
  createOrdiscanRpcClient,
} from "../src/ordiscan-rpc.ts";
import { removeDir, silentLogger, testConfig } from "./helpers.ts";

const TXID = "4a5e1e4baab89f3a32518a88c31bc87f618f76673e2cc77ab2127b7afdeda33b";
const ADDRESS = "bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh";

async function getJson<T>(url: string): Promise<{ status: number; body: T }> {
  const response = await fetch(url);
  return { status: response.status, body: (await response.json()) as T };
}

async function postJson(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: any }> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

test("Ordiscan Electrs RPC client sends read-only JSON-RPC calls and defaults to Tatum", async () => {
  const calls: { method: string; params: unknown[] }[] = [];
  const server = createServer((request, response) => {
    let raw = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      raw += chunk;
    });
    request.on("end", () => {
      const body = JSON.parse(raw) as Record<string, unknown>;
      const method = String(body.method ?? "");
      calls.push({ method, params: (body.params ?? []) as unknown[] });
      response.setHeader("content-type", "application/json");
      const answer = (result: unknown): void => {
        response.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result }));
      };
      if (method === "blockchain.headers.subscribe") {
        answer({ height: 870_000, hex: "00".repeat(80) });
        return;
      }
      if (method === "blockchain.transaction.get") {
        answer({ txid: TXID, version: 2 });
        return;
      }
      if (method === "blockchain.block.get") {
        answer({ blockHex: "0100" });
        return;
      }
      if (method === "blockchain.address.get_history") {
        answer([{ tx_hash: TXID, height: 869_999 }]);
        return;
      }
      if (method === "blockchain.address.listunspent") {
        answer([{ tx_hash: TXID, tx_pos: 0, height: 869_999, value: 1000 }]);
        return;
      }
      response.end(
        JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32601, message: "Method not found" } }),
      );
    });
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;

  try {
    const client = new OrdiscanRpcClient({ baseUrl: `http://127.0.0.1:${address.port}/` });
    assert.equal(client.baseUrl, `http://127.0.0.1:${address.port}`);
    assert.deepEqual(client.status(), {
      url: `http://127.0.0.1:${address.port}`,
      readOnly: true,
      methods: ORDISCAN_RPC_READ_METHODS,
    });
    assert.equal(await client.height(), 870_000);
    assert.deepEqual(await client.tip(), { height: 870_000, hex: "00".repeat(80) });
    assert.deepEqual(await client.transaction(TXID.toUpperCase(), true), {
      txid: TXID,
      version: 2,
    });
    assert.deepEqual(await client.block(870_000), { blockHex: "0100" });
    assert.deepEqual(await client.addressHistory(ADDRESS), [{ tx_hash: TXID, height: 869_999 }]);
    assert.deepEqual(await client.addressUtxos(ADDRESS), [
      { tx_hash: TXID, tx_pos: 0, height: 869_999, value: 1000 },
    ]);

    assert.deepEqual(
      calls.map((call) => call.method),
      [
        "blockchain.headers.subscribe",
        "blockchain.headers.subscribe",
        "blockchain.transaction.get",
        "blockchain.block.get",
        "blockchain.address.get_history",
        "blockchain.address.listunspent",
      ],
    );
    assert.deepEqual(calls[2]!.params, [TXID, true]);
    assert.deepEqual(calls[3]!.params, [870_000]);
    assert.deepEqual(calls[4]!.params, [ADDRESS]);
  } finally {
    server.close();
    await once(server, "close");
  }

  assert.equal(
    createOrdiscanRpcClient({} as NodeJS.ProcessEnv).baseUrl,
    DEFAULT_ORDISCAN_RPC_URL,
  );
  assert.equal(
    createOrdiscanRpcClient({ ORDISCAN_RPC_URL: "http://127.0.0.1:50001/" } as NodeJS.ProcessEnv)
      .baseUrl,
    "http://127.0.0.1:50001",
  );
});

test("Ordiscan Electrs RPC client blocks writes and maps upstream failures", async () => {
  let fetched = 0;
  const client = new OrdiscanRpcClient({
    baseUrl: "https://electrs.example",
    fetchImpl: async () => {
      fetched += 1;
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: null }), {
        headers: { "content-type": "application/json" },
      });
    },
  });
  await assert.rejects(
    client.call("blockchain.transaction.broadcast", ["00"]),
    (error: any) => error.code === "bad_request" && /not allowed/.test(error.message),
  );
  await assert.rejects(
    client.call("blockchain.address.subscribe", [ADDRESS]),
    (error: any) => error.code === "bad_request" && /not allowed/.test(error.message),
  );
  await assert.rejects(
    client.call("blockchain.headers.tip", []),
    (error: any) => error.code === "bad_request" && /not allowed/.test(error.message),
  );
  await assert.rejects(client.call("", []), /method is required/);
  await assert.rejects(client.call("blockchain.headers.subscribe", "bad"), /params must be a JSON array/);
  await assert.rejects(client.transaction("not-a-txid"), /64-character hexadecimal/);
  await assert.rejects(client.block(-1), /non-negative integer/);
  assert.equal(fetched, 0);

  const rpcError = new OrdiscanRpcClient({
    baseUrl: "https://electrs.example",
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          error: { code: -32601, message: "Method not found" },
        }),
        { headers: { "content-type": "application/json" } },
      ),
  });
  await assert.rejects(
    rpcError.call("server.features"),
    (error: any) =>
      error.code === "ordiscan_rpc_error" && /Method not found/.test(error.message),
  );

  const limited = new OrdiscanRpcClient({
    baseUrl: "https://electrs.example",
    fetchImpl: async () =>
      new Response(JSON.stringify({ statusCode: 429, message: "too many requests" }), {
        status: 429,
        headers: { "content-type": "application/json" },
      }),
  });
  await assert.rejects(limited.height(), (error: any) => {
    assert.equal(error.code, "ordiscan_rpc_rate_limited");
    assert.match(error.message, /5 requests per minute/);
    return true;
  });

  const invalidTip = new OrdiscanRpcClient({
    baseUrl: "https://electrs.example",
    fetchImpl: async () =>
      new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { height: -1 } }), {
        headers: { "content-type": "application/json" },
      }),
  });
  await assert.rejects(invalidTip.tip(), /invalid chain tip/);
});

test("Ordiscan RPC endpoint is public, read-only and returns upstream JSON-RPC results", async () => {
  const bodies: Record<string, unknown>[] = [];
  let rateLimit = false;
  const rpcClient = new OrdiscanRpcClient({
    baseUrl: "https://electrs.example",
    fetchImpl: async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      bodies.push(body);
      if (rateLimit) {
        return new Response(JSON.stringify({ statusCode: 429, message: "too many requests" }), {
          status: 429,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: { height: 870_123, hex: "11".repeat(80) },
        }),
        { headers: { "content-type": "application/json" } },
      );
    },
  });
  const config = await testConfig();
  const node = await startNode({
    config,
    nodeId: "0202020202020202",
    log: silentLogger,
    ordiscanRpc: rpcClient,
  });
  const base = `http://127.0.0.1:${node.ports.rpc}`;
  try {
    const status = await getJson<any>(`${base}/api/ordiscan/rpc`);
    assert.equal(status.status, 200);
    assert.equal(status.body.ok, true);
    assert.equal(status.body.url, "https://electrs.example");
    assert.equal(status.body.readOnly, true);
    assert.ok(status.body.methods.includes("blockchain.headers.subscribe"));
    assert.equal(status.body.methods.includes("blockchain.headers.tip"), false);
    assert.equal(status.body.methods.includes("blockchain.transaction.broadcast"), false);

    const tip = await postJson(
      `${base}/api/ordiscan/rpc`,
      { id: 7, method: "blockchain.headers.subscribe", params: [] },
    );
    assert.equal(tip.status, 200);
    assert.equal(tip.body.ok, true);
    assert.equal(tip.body.jsonrpc, "2.0");
    assert.equal(tip.body.id, 7);
    assert.equal(tip.body.method, "blockchain.headers.subscribe");
    assert.deepEqual(tip.body.result, { height: 870_123, hex: "11".repeat(80) });
    assert.deepEqual(bodies[0], {
      jsonrpc: "2.0",
      id: 1,
      method: "blockchain.headers.subscribe",
      params: [],
    });

    const blocked = await postJson(`${base}/api/ordiscan/rpc`, {
      method: "blockchain.transaction.broadcast",
      params: ["00"],
    });
    assert.equal(blocked.status, 400);
    assert.equal(blocked.body.code, "bad_request");
    assert.match(blocked.body.error, /not allowed/);
    assert.equal(bodies.length, 1);

    rateLimit = true;
    const limited = await postJson(`${base}/api/ordiscan/rpc`, {
      method: "server.features",
      params: [],
    });
    assert.equal(limited.status, 429);
    assert.equal(limited.body.code, "ordiscan_rpc_rate_limited");
  } finally {
    await node.stop();
    await removeDir(config.dataDir);
  }
});
