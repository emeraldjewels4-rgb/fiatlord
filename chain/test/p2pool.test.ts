import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import {
  P2PoolClient,
  createP2PoolClient,
} from "../src/p2pool.ts";

test("p2pool client reads the local monitoring endpoints", async () => {
  const requests: string[] = [];
  const methods: string[] = [];
  const server = createServer((request, response) => {
    const url = request.url ?? "";
    requests.push(url);
    methods.push(request.method ?? "");
    response.setHeader("content-type", "application/json");

    if (url === "/recent_blocks") {
      response.statusCode = 500;
      response.end("share chain unavailable");
      return;
    }

    const body = new Map<string, unknown>([
      ["/global_stats", { pool_hash_rate: 1, network_block_difficulty: 2 }],
      ["/local_stats", { miner_hash_rates: {}, uptime: 3 }],
      ["/rate", 4.5],
      ["/users", { miner: 5 }],
      ["/peer_addresses", ["127.0.0.1:9333"]],
      ["/fee", 1.5],
      ["/current_payouts", { miner: 0.01 }],
      ["/uptime", "1 day"],
    ]);
    response.end(JSON.stringify(body.get(url) ?? { error: "unexpected path" }));
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;

  try {
    const client = new P2PoolClient({
      baseUrl: `http://127.0.0.1:${address.port}/`,
    });

    assert.deepEqual(await client.globalStats(), {
      pool_hash_rate: 1,
      network_block_difficulty: 2,
    });
    assert.deepEqual(await client.localStats(), { miner_hash_rates: {}, uptime: 3 });
    assert.equal(await client.rate(), 4.5);
    assert.deepEqual(await client.users(), { miner: 5 });
    assert.deepEqual(await client.peerAddresses(), ["127.0.0.1:9333"]);
    assert.equal(await client.fee(), 1.5);
    assert.deepEqual(await client.currentPayouts(), { miner: 0.01 });
    assert.equal(await client.uptime(), "1 day");

    assert.deepEqual(requests, [
      "/global_stats",
      "/local_stats",
      "/rate",
      "/users",
      "/peer_addresses",
      "/fee",
      "/current_payouts",
      "/uptime",
    ]);
    assert.ok(methods.length > 0 && methods.every((method) => method === "GET"));

    await assert.rejects(
      () => client.recentBlocks(),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, "p2pool_error");
        assert.match((error as Error).message, /HTTP 500: share chain unavailable/);
        return true;
      },
    );
  } finally {
    server.close();
    await once(server, "close");
  }
});

test("p2pool configuration fails closed", () => {
  assert.throws(
    () => new P2PoolClient({ baseUrl: "ftp://p2pool.example" }),
    /must use http or https/,
  );
  assert.throws(
    () => new P2PoolClient({ baseUrl: "https://user:pass@p2pool.example" }),
    /must not include credentials/,
  );
  assert.throws(
    () => new P2PoolClient({ baseUrl: "https://p2pool.example/?x=1" }),
    /must not include a query/,
  );
});

test("p2pool client reads P2POOL_URL", () => {
  const env = { P2POOL_URL: "http://127.0.0.1:9332/" } as NodeJS.ProcessEnv;
  const client = createP2PoolClient(env);
  assert.equal(client.baseUrl, "http://127.0.0.1:9332");
});
