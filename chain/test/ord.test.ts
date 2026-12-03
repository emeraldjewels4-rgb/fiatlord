import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { OrdClient, createOrdClient } from "../src/ord.ts";

const TXID = "a".repeat(64);
const BLOCK_HASH = "b".repeat(64);
const ADDRESS = "bc1p5d7rjq7g6rdk2yhzks9smlaqtedr4dekq08ge8ztwac72sfr9rusxg3297";
const INSCRIPTION_ID = `${TXID}i0`;
const OUTPOINT = `${TXID}:0`;

test("ord client reads the documented JSON API paths", async () => {
  const requests: string[] = [];
  const accepts: string[] = [];
  const server = createServer((request, response) => {
    const url = request.url ?? "";
    requests.push(url);
    accepts.push(request.headers.accept ?? "");
    response.setHeader("content-type", "application/json");

    if (url === "/block/999") {
      response.statusCode = 404;
      response.end("block not found");
      return;
    }

    const body = new Map<string, unknown>([
      ["/status", { chain: "mainnet", height: 840_000, rune_index: true }],
      ["/blockcount", 840_000],
      ["/blocks", { height: 840_000, blocks: [] }],
      ["/block/840000", { height: 840_000, hash: BLOCK_HASH }],
      [`/block/${BLOCK_HASH}`, { height: 840_000, hash: BLOCK_HASH }],
      [`/tx/${TXID}`, { txid: TXID, inscriptions: [INSCRIPTION_ID] }],
      [`/decode/${TXID}`, { txid: TXID, runestone: { etching: { rune: "UNCOMMONGOODS" } } }],
      [`/address/${ADDRESS}`, { outputs: [`${TXID}:0`], inscriptions: [INSCRIPTION_ID] }],
      ["/rune/UNCOMMONGOODS", { id: "1:0", entry: { spaced_rune: "UNCOMMON•GOODS" } }],
      ["/runes", { entries: [], more: false }],
      ["/runes/1", { entries: [], more: false, page_index: 1 }],
      [`/inscription/${INSCRIPTION_ID}`, { id: INSCRIPTION_ID, number: 0 }],
      [`/output/${OUTPOINT}`, { outpoint: OUTPOINT, value: 10_000 }],
    ]);
    response.end(JSON.stringify(body.get(url) ?? { error: "unexpected path" }));
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;

  try {
    const client = new OrdClient({ baseUrl: `http://127.0.0.1:${address.port}/` });

    assert.deepEqual(await client.status(), {
      chain: "mainnet",
      height: 840_000,
      rune_index: true,
    });
    assert.equal(await client.blockCount(), 840_000);
    assert.deepEqual(await client.blocks(), { height: 840_000, blocks: [] });
    assert.deepEqual(await client.block(840_000), { height: 840_000, hash: BLOCK_HASH });
    assert.deepEqual(await client.block(BLOCK_HASH.toUpperCase()), {
      height: 840_000,
      hash: BLOCK_HASH,
    });
    assert.deepEqual(await client.transaction(TXID.toUpperCase()), {
      txid: TXID,
      inscriptions: [INSCRIPTION_ID],
    });
    assert.deepEqual(await client.decode(TXID.toUpperCase()), {
      txid: TXID,
      runestone: { etching: { rune: "UNCOMMONGOODS" } },
    });
    assert.deepEqual(await client.address(ADDRESS), {
      outputs: [`${TXID}:0`],
      inscriptions: [INSCRIPTION_ID],
    });
    assert.deepEqual(await client.rune("UNCOMMONGOODS"), {
      id: "1:0",
      entry: { spaced_rune: "UNCOMMON•GOODS" },
    });
    assert.deepEqual(await client.runes(), { entries: [], more: false });
    assert.deepEqual(await client.runes(1), { entries: [], more: false, page_index: 1 });
    assert.deepEqual(await client.inscription(INSCRIPTION_ID.toUpperCase()), {
      id: INSCRIPTION_ID,
      number: 0,
    });
    assert.deepEqual(await client.output(OUTPOINT), { outpoint: OUTPOINT, value: 10_000 });

    assert.deepEqual(requests, [
      "/status",
      "/blockcount",
      "/blocks",
      "/block/840000",
      `/block/${BLOCK_HASH}`,
      `/tx/${TXID}`,
      `/decode/${TXID}`,
      `/address/${ADDRESS}`,
      "/rune/UNCOMMONGOODS",
      "/runes",
      "/runes/1",
      `/inscription/${INSCRIPTION_ID}`,
      `/output/${OUTPOINT}`,
    ]);
    assert.ok(accepts.every((value) => value === "application/json"));

    await assert.rejects(
      () => client.block(999),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, "not_found");
        assert.match((error as Error).message, /no record.*HTTP 404/);
        return true;
      },
    );
  } finally {
    server.close();
    await once(server, "close");
  }
});

test("ord configuration and identifiers fail closed", async () => {
  assert.throws(() => new OrdClient({ baseUrl: "ftp://ord.example" }), /must use http or https/);
  assert.throws(
    () => new OrdClient({ baseUrl: "https://user:pass@ord.example" }),
    /must not include credentials/,
  );
  assert.throws(
    () => new OrdClient({ baseUrl: "https://ord.example/?token=x" }),
    /must not include a query/,
  );

  const client = new OrdClient({ baseUrl: "https://ord.example" });
  await assert.rejects(() => client.block("not-a-block"), /height or a 64-character hash/);
  await assert.rejects(() => client.transaction("short"), /must be 64 hex characters/);
  await assert.rejects(() => client.decode("short"), /must be 64 hex characters/);
  await assert.rejects(() => client.address("bc1p bad"), /one path-safe value/);
  await assert.rejects(() => client.rune("BAD/RUNE"), /one path-safe value/);
  await assert.rejects(() => client.runes(-1), /non-negative integer/);
  await assert.rejects(() => client.inscription(TXID), /must look like/);
  await assert.rejects(() => client.output(`${TXID}:nope`), /must look like/);
});

test("ord client reads ORD_SERVER_URL", () => {
  const env = { ORD_SERVER_URL: "http://127.0.0.1:8080/" } as NodeJS.ProcessEnv;
  const client = createOrdClient(env);
  assert.equal(client.baseUrl, "http://127.0.0.1:8080");
});
