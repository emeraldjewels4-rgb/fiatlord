import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import {
  BtcRpcExplorerClient,
  createBtcRpcExplorerClient,
} from "../src/btc-rpc-explorer.ts";

const TXID = "a".repeat(64);
const BLOCK_HASH = "b".repeat(64);
const ADDRESS = "bc1p5d7rjq7g6rdk2yhzks9smlaqtedr4dekq08ge8ztwac72sfr9rusxg3297";
const MISSING_TXID = "c".repeat(64);
const UNAUTHORIZED_TXID = "d".repeat(64);

test("btc-rpc-explorer client uses the documented JSON API paths", async () => {
  const requests: string[] = [];
  const methods: string[] = [];
  const server = createServer((request, response) => {
    const url = request.url ?? "";
    requests.push(url);
    methods.push(request.method ?? "");
    response.setHeader("content-type", "application/json");

    if (url === `/explorer/api/tx/${MISSING_TXID}`) {
      response.end(JSON.stringify({ success: false, error: "transaction not found" }));
      return;
    }
    if (url === `/explorer/api/tx/${UNAUTHORIZED_TXID}`) {
      response.statusCode = 401;
      response.end(JSON.stringify({ error: "authentication required" }));
      return;
    }

    const body = new Map<string, unknown>([
      ["/explorer/api/blocks/tip", { height: 840_000, hash: BLOCK_HASH.toUpperCase() }],
      ["/explorer/api/block/840000", { height: 840_000, hash: BLOCK_HASH }],
      [`/explorer/api/block/${BLOCK_HASH}`, { height: 840_000, hash: BLOCK_HASH }],
      [`/explorer/api/block/header/${BLOCK_HASH}`, { height: 840_000, hash: BLOCK_HASH }],
      [`/explorer/api/tx/${TXID}`, { txid: TXID, confirmations: 6 }],
      [`/explorer/api/address/${ADDRESS}`, { address: ADDRESS, electrumScripthash: "e".repeat(64) }],
      ["/explorer/api/mempool/fees", { nextBlock: { smart: 10 } }],
    ]);
    response.end(JSON.stringify(body.get(url) ?? { success: false, error: "unexpected path" }));
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;

  try {
    const client = new BtcRpcExplorerClient({
      baseUrl: `http://127.0.0.1:${address.port}/explorer/`,
    });

    assert.deepEqual(await client.tip(), { height: 840_000, hash: BLOCK_HASH });
    assert.deepEqual(await client.block(840_000), { height: 840_000, hash: BLOCK_HASH });
    assert.deepEqual(await client.block(BLOCK_HASH), { height: 840_000, hash: BLOCK_HASH });
    assert.deepEqual(await client.blockHeader(BLOCK_HASH), {
      height: 840_000,
      hash: BLOCK_HASH,
    });
    assert.deepEqual(await client.transaction(TXID.toUpperCase()), {
      txid: TXID,
      confirmations: 6,
    });
    assert.deepEqual(await client.address(ADDRESS), {
      address: ADDRESS,
      electrumScripthash: "e".repeat(64),
    });
    assert.deepEqual(await client.fees(), { nextBlock: { smart: 10 } });

    assert.deepEqual(requests, [
      "/explorer/api/blocks/tip",
      "/explorer/api/block/840000",
      `/explorer/api/block/${BLOCK_HASH}`,
      `/explorer/api/block/header/${BLOCK_HASH}`,
      `/explorer/api/tx/${TXID}`,
      `/explorer/api/address/${ADDRESS}`,
      "/explorer/api/mempool/fees",
    ]);
    assert.ok(methods.length > 0 && methods.every((method) => method === "GET"));

    await assert.rejects(
      () => client.transaction(MISSING_TXID),
      /btc-rpc-explorer: transaction not found/,
    );
    await assert.rejects(
      () => client.transaction(UNAUTHORIZED_TXID),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, "explorer_unauthorized");
        assert.match((error as Error).message, /check BITCOIN_EXPLORER_USERNAME/);
        return true;
      },
    );
  } finally {
    server.close();
    await once(server, "close");
  }
});

test("btc-rpc-explorer sends optional Basic credentials from the environment", async () => {
  const seen: (string | undefined)[] = [];
  const alice = `Basic ${Buffer.from("alice:s3cret").toString("base64")}`;
  const passwordOnly = `Basic ${Buffer.from("btc-rpc-explorer:s3cret").toString("base64")}`;
  const rejected = `Basic ${Buffer.from("alice:wrong-secret").toString("base64")}`;
  const server = createServer((request, response) => {
    const authorization = request.headers.authorization;
    seen.push(authorization);
    if (authorization !== undefined && authorization !== alice && authorization !== passwordOnly) {
      response.statusCode = 401;
      response.end(JSON.stringify({ error: "authentication required" }));
      return;
    }
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ height: 1, hash: BLOCK_HASH }));
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    const authenticated = createBtcRpcExplorerClient({
      BITCOIN_EXPLORER_URL: baseUrl,
      BITCOIN_EXPLORER_USERNAME: "alice",
      BITCOIN_EXPLORER_PASSWORD: "s3cret",
    } as NodeJS.ProcessEnv);
    assert.deepEqual(await authenticated.tip(), { height: 1, hash: BLOCK_HASH });
    assert.equal(authenticated.baseUrl.includes("s3cret"), false);

    const passwordOnlyClient = createBtcRpcExplorerClient({
      BITCOIN_EXPLORER_URL: baseUrl,
      BITCOIN_EXPLORER_PASSWORD: "s3cret",
    } as NodeJS.ProcessEnv);
    assert.deepEqual(await passwordOnlyClient.tip(), { height: 1, hash: BLOCK_HASH });

    const anonymous = createBtcRpcExplorerClient({ BITCOIN_EXPLORER_URL: baseUrl } as NodeJS.ProcessEnv);
    assert.deepEqual(await anonymous.tip(), { height: 1, hash: BLOCK_HASH });

    const wrongPassword = createBtcRpcExplorerClient({
      BITCOIN_EXPLORER_URL: baseUrl,
      BITCOIN_EXPLORER_USERNAME: "alice",
      BITCOIN_EXPLORER_PASSWORD: "wrong-secret",
    } as NodeJS.ProcessEnv);
    await assert.rejects(
      () => wrongPassword.tip(),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, "explorer_unauthorized");
        assert.doesNotMatch((error as Error).message, /wrong-secret/);
        return true;
      },
    );

    assert.deepEqual(seen, [alice, passwordOnly, undefined, rejected]);
  } finally {
    server.close();
    await once(server, "close");
  }
});

test("authenticated explorer errors do not echo the upstream body", async () => {
  const authorization = `Basic ${Buffer.from("alice:s3cret").toString("base64")}`;
  const client = new BtcRpcExplorerClient({
    baseUrl: "https://explorer.example",
    username: "alice",
    password: "s3cret",
    fetchImpl: async (_url, init) => {
      assert.equal(new Headers(init?.headers).get("authorization"), authorization);
      return new Response(`upstream echoed ${authorization}`, { status: 500 });
    },
  });

  await assert.rejects(() => client.tip(), (error: unknown) => {
    const message = (error as Error).message;
    assert.equal((error as { code?: string }).code, "explorer_error");
    assert.match(message, /btc-rpc-explorer request failed with HTTP 500/);
    assert.doesNotMatch(message, /Basic|s3cret|upstream echoed/);
    return true;
  });
});

test("btc-rpc-explorer configuration fails closed on unsafe URLs and identifiers", async () => {
  assert.throws(
    () => createBtcRpcExplorerClient({ BITCOIN_EXPLORER_USERNAME: "alice" } as NodeJS.ProcessEnv),
    /BITCOIN_EXPLORER_PASSWORD is required/,
  );
  assert.throws(
    () => new BtcRpcExplorerClient({ baseUrl: "https://user:secret@[" }),
    (error: unknown) => {
      assert.doesNotMatch((error as Error).message, /secret/);
      return true;
    },
  );
  assert.throws(
    () => new BtcRpcExplorerClient({ username: "a:b", password: "s3cret" }),
    /must not contain a colon/,
  );
  assert.throws(
    () => new BtcRpcExplorerClient({ baseUrl: "ftp://explorer.example" }),
    /must use http or https/,
  );
  assert.throws(
    () => new BtcRpcExplorerClient({ baseUrl: "https://user:pass@explorer.example" }),
    /must not include credentials.*BITCOIN_EXPLORER_USERNAME/,
  );
  assert.throws(
    () => new BtcRpcExplorerClient({ baseUrl: "https://explorer.example/?token=x" }),
    /must not include a query/,
  );

  const client = new BtcRpcExplorerClient({ baseUrl: "https://explorer.example" });
  await assert.rejects(() => client.block("not-a-block"), /height or a 64-character hash/);
  await assert.rejects(() => client.transaction("short"), /must be 64 hex characters/);
  await assert.rejects(() => client.address("bc1p bad"), /must be a single address/);
});

test("btc-rpc-explorer rejects malformed and hostile JSON", async () => {
  const client = (body: string) =>
    new BtcRpcExplorerClient({
      baseUrl: "https://explorer.example",
      fetchImpl: async () => new Response(body, { status: 200 }),
    });

  await assert.rejects(() => client("not json").tip(), /non-JSON response/);
  await assert.rejects(() => client("[]").tip(), /unexpected response/);
  await assert.rejects(
    () => client(JSON.stringify({ success: false, error: "denied" })).tip(),
    /btc-rpc-explorer: denied/,
  );
});

test("btc-rpc-explorer client reads BITCOIN_EXPLORER_URL", () => {
  const env = { BITCOIN_EXPLORER_URL: "https://explorer.example/btc/" } as NodeJS.ProcessEnv;
  const client = createBtcRpcExplorerClient(env);
  assert.equal(client.baseUrl, "https://explorer.example/btc");
});
