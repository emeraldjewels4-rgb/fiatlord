import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createRpcPayoutBroadcastLookup,
  type PayoutBroadcastScanResult,
} from "../src/btc-desk-broadcast.ts";
import { ChainError } from "../src/errors.ts";

const START = 1_700_000_000_000;
const MEMO = "nightowl-btc-desk-payout:attempt-1";
const TXID = "aa".repeat(32);
const ZERO_HASH = "00".repeat(32);
const HASH_1 = "11".repeat(32);
const HASH_2 = "22".repeat(32);

interface FakeBlock {
  height: number;
  hash: string;
  prevHash: string;
  transactions: Array<{ hash: string; tx: { memo?: string } }>;
}

function block(height: number, hash: string, prevHash: string, memo?: string): FakeBlock {
  return {
    height,
    hash,
    prevHash,
    transactions: memo === undefined ? [] : [{ hash: TXID, tx: { memo } }],
  };
}

function fakeNode(
  blocks: FakeBlock[],
  options: { headHash?: string; mempool?: Array<{ hash: string; tx: { memo?: string } }>; brokenBlocks?: Set<number>; failMempool?: boolean } = {},
) {
  const head = blocks[blocks.length - 1]!;
  return (async (input: string | URL | Request): Promise<Response> => {
    const url = new URL(String(input));
    if (url.pathname === "/api/status") {
      return Response.json({
        height: head.height,
        bestHash: options.headHash ?? head.hash,
      });
    }
    if (url.pathname === "/api/mempool") {
      if (options.failMempool) return Response.json({ error: "down" }, { status: 500 });
      return Response.json({ transactions: options.mempool ?? [] });
    }
    if (url.pathname.startsWith("/api/block/")) {
      const height = Number(url.pathname.slice("/api/block/".length));
      if (options.brokenBlocks?.has(height)) {
        return Response.json({ error: "not found" }, { status: 404 });
      }
      const found = blocks.find((entry) => entry.height === height);
      if (!found) return Response.json({ error: "not found" }, { status: 404 });
      return Response.json(found);
    }
    return Response.json({ error: "not found" }, { status: 404 });
  }) as typeof fetch;
}

function lookup(node: ReturnType<typeof fakeNode>, batchSize = 2) {
  return createRpcPayoutBroadcastLookup({
    rpcUrl: "http://node.test",
    blockBatchSize: batchSize,
    fetchImpl: node,
  });
}

async function expectLookupError(
  action: () => Promise<unknown>,
  message: RegExp,
): Promise<void> {
  await assert.rejects(action, (error: unknown) => {
    assert.ok(error instanceof ChainError);
    assert.equal(error.code, "payout_lookup_failed");
    assert.match(error.message, message);
    return true;
  });
}

test("broadcast lookup reads the height and finds a memo in a block", async () => {
  const blocks = [
    block(0, HASH_1, ZERO_HASH),
    block(1, HASH_2, HASH_1, MEMO),
  ];
  const client = lookup(fakeNode(blocks));
  assert.equal(await client.headHeight(), 1);
  assert.deepEqual(await client.scan("attempt-1", 1), { found: true, txid: TXID });
});

test("broadcast lookup finds a memo in the mempool", async () => {
  const blocks = [block(0, HASH_1, ZERO_HASH)];
  const client = lookup(
    fakeNode(blocks, {
      mempool: [{ hash: TXID, tx: { memo: MEMO } }],
    }),
  );
  assert.deepEqual(await client.scan("attempt-1", 0), { found: true, txid: TXID });
});

test("broadcast lookup returns a clear proof only after every block links to the head", async () => {
  const blocks = [
    block(0, HASH_1, ZERO_HASH),
    block(1, HASH_2, HASH_1),
    block(2, "33".repeat(32), HASH_2),
  ];
  const client = lookup(fakeNode(blocks), 2);
  const result: PayoutBroadcastScanResult = await client.scan("attempt-1", 1);
  assert.deepEqual(result, {
    found: false,
    fromHeight: 1,
    toHeight: 2,
    headHash: "33".repeat(32),
  });
});

test("broadcast lookup rejects a missing block in the scan range", async () => {
  const blocks = [
    block(0, HASH_1, ZERO_HASH),
    block(1, HASH_2, HASH_1),
  ];
  const client = lookup(fakeNode(blocks, { brokenBlocks: new Set([1]) }));
  await expectLookupError(() => client.scan("attempt-1", 0), /HTTP 404/);
});

test("broadcast lookup rejects a broken parent hash link", async () => {
  const blocks = [
    block(0, HASH_1, ZERO_HASH),
    block(1, HASH_2, "ff".repeat(32)),
  ];
  const client = lookup(fakeNode(blocks));
  await expectLookupError(() => client.scan("attempt-1", 0), /parent hash/);
});

test("broadcast lookup rejects a head hash mismatch", async () => {
  const blocks = [
    block(0, HASH_1, ZERO_HASH),
    block(1, HASH_2, HASH_1),
  ];
  const client = lookup(fakeNode(blocks, { headHash: "ff".repeat(32) }));
  await expectLookupError(() => client.scan("attempt-1", 0), /head hash/);
});

test("broadcast lookup fails closed on mempool failure, ahead start height and bad config", async () => {
  const blocks = [block(0, HASH_1, ZERO_HASH)];
  const failingMempool = lookup(fakeNode(blocks, { failMempool: true }));
  await expectLookupError(() => failingMempool.scan("attempt-1", 0), /mempool|HTTP 500/);

  const client = lookup(fakeNode(blocks));
  await expectLookupError(() => client.scan("attempt-1", 5), /ahead of the node head/);

  assert.throws(
    () => createRpcPayoutBroadcastLookup({ rpcUrl: "" }),
    (error: unknown) => error instanceof ChainError && error.code === "bad_config",
  );
  assert.throws(
    () => createRpcPayoutBroadcastLookup({ rpcUrl: "http://node.test", blockBatchSize: 0 }),
    (error: unknown) => error instanceof ChainError && error.code === "bad_config",
  );
});
