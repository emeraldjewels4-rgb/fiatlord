import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { listBlkBlocks, listBlkTransactions } from "../src/blk-dat.ts";
import { writeBlkDatadir } from "./blk-dat-fixture.ts";

test("blk*.dat scanner lists blocks and transactions", async () => {
  const datadir = await mkdtemp(join(tmpdir(), "blk-dat-"));
  try {
    const fixture = await writeBlkDatadir(datadir);

    const blocks = await listBlkBlocks(datadir);
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0]!.file, "blk00000.dat");
    assert.equal(blocks[0]!.offset, fixture.blockOffset);
    assert.equal(blocks[0]!.size, fixture.blockSize);
    assert.equal(blocks[0]!.hash, fixture.blockHash);
    assert.equal(blocks[0]!.version, 1);
    assert.equal(blocks[0]!.previousHash, "0".repeat(64));
    assert.deepEqual(blocks[0]!.transactionIds, [fixture.txid]);
    assert.equal(blocks[0]!.time, 1_700_000_000);
    assert.equal(blocks[0]!.bits, "1d00ffff");
    assert.equal(blocks[0]!.nonce, 0);

    const transactions = await listBlkTransactions(datadir);
    assert.deepEqual(transactions, [
      {
        txid: fixture.txid,
        blockHash: fixture.blockHash,
        file: "blk00000.dat",
        blockOffset: fixture.blockOffset,
        offset: fixture.txOffset,
        size: fixture.txSize,
      },
    ]);
  } finally {
    await rm(datadir, { recursive: true, force: true });
  }
});

test("blk*.dat scanner matches the Bitcoin genesis block", async () => {
  const datadir = await mkdtemp(join(tmpdir(), "blk-dat-genesis-"));
  try {
    const genesis =
      "0100000000000000000000000000000000000000000000000000000000000000000000003ba3edfd7a7b12b27ac72c3e67768f617fc81bc3888a51323a9fb8aa4b1e5e4a29ab5f49ffff001d1dac2b7c0101000000010000000000000000000000000000000000000000000000000000000000000000ffffffff4d04ffff001d0104455468652054696d65732030332f4a616e2f32303039204368616e63656c6c6f72206f6e206272696e6b206f66207365636f6e64206261696c6f757420666f722062616e6b73ffffffff0100f2052a01000000434104678afdb0fe5548271967f1a67130b7105cd6a828e03909a67962e0ea1f61deb649f6bc3f4cef38c4f35504e51ec112de5c384df7ba0b8d578a4c702b6bf11d5fac00000000";
    await mkdir(join(datadir, "blocks"), { recursive: true });
    await writeFile(
      join(datadir, "blocks", "blk00000.dat"),
      Buffer.concat([
        Buffer.from("f9beb4d91d010000", "hex"),
        Buffer.from(genesis, "hex"),
        Buffer.alloc(16),
      ]),
    );

    const blocks = await listBlkBlocks(datadir);
    assert.equal(blocks.length, 1);
    assert.equal(
      blocks[0]!.hash,
      "000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f",
    );
    assert.deepEqual(blocks[0]!.transactionIds, [
      "4a5e1e4baab89f3a32518a88c31bc87f618f76673e2cc77ab2127b7afdeda33b",
    ]);
    assert.equal(blocks[0]!.merkleRoot, blocks[0]!.transactionIds[0]);
    assert.equal(blocks[0]!.bits, "1d00ffff");
  } finally {
    await rm(datadir, { recursive: true, force: true });
  }
});

test("blk*.dat scanner handles SegWit witness serialization", async () => {
  const datadir = await mkdtemp(join(tmpdir(), "blk-dat-witness-"));
  try {
    const fixture = await writeBlkDatadir(datadir, { witness: true });
    const transactions = await listBlkTransactions(datadir);
    assert.equal(transactions.length, 1);
    assert.equal(transactions[0]!.txid, fixture.txid);
    assert.equal(transactions[0]!.size, fixture.txSize);
  } finally {
    await rm(datadir, { recursive: true, force: true });
  }
});

test("blk*.dat scanner fails closed on malformed records", async () => {
  const datadir = await mkdtemp(join(tmpdir(), "blk-dat-bad-"));
  try {
    await writeBlkDatadir(datadir);
    await writeFile(
      join(datadir, "blocks", "blk00001.dat"),
      Buffer.from("deadbeef00000000", "hex"),
    );
    await assert.rejects(
      () => listBlkBlocks(datadir),
      /unknown block magic deadbeef/,
    );
  } finally {
    await rm(datadir, { recursive: true, force: true });
  }
});

test("blk*.dat scanner validates its limit and datadir", async () => {
  const missing = await mkdtemp(join(tmpdir(), "blk-dat-missing-"));
  try {
    await assert.rejects(() => listBlkBlocks(missing), /blocks directory/);
    const datadir = await mkdtemp(join(tmpdir(), "blk-dat-limit-"));
    try {
      await writeBlkDatadir(datadir);
      await assert.rejects(() => listBlkBlocks(datadir, 0), /integer from 1 to/);
      await assert.rejects(() => listBlkTransactions(datadir, 1.5), /integer from 1 to/);
    } finally {
      await rm(datadir, { recursive: true, force: true });
    }
  } finally {
    await rm(missing, { recursive: true, force: true });
  }
});
