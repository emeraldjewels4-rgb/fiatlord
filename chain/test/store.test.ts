import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { Chain } from "../src/chain.ts";
import { BlockStore } from "../src/store.ts";
import type { StoreRepair } from "../src/store.ts";
import { mineBlocks, newWallet, openChain, silentLogger, testConfig } from "./helpers.ts";

async function minedStore(): Promise<{
  store: BlockStore;
  path: string;
  text: string;
  repairs: StoreRepair[];
}> {
  const config = await testConfig();
  const chain = await openChain(config);
  await mineBlocks(chain, newWallet().address, 2);
  await chain.close();

  const path = join(config.dataDir, "blocks.jsonl");
  const text = await readFile(path, "utf8");
  const repairs: StoreRepair[] = [];
  return {
    store: new BlockStore(config.dataDir, (repair) => repairs.push(repair)),
    path,
    text,
    repairs,
  };
}

test("drops a torn final append and reports the repair", async () => {
  const { store, path, text, repairs } = await minedStore();

  // Exactly what a killed append can leave behind: a prefix of a block.
  await writeFile(path, `${text}{"header":{"height":3,"prevHash":"`, "utf8");

  const blocks = await store.load();
  assert.equal(blocks.length, 3, "the complete blocks still load");
  assert.equal(await readFile(path, "utf8"), text, "the fragment is removed from the file");
  assert.equal(repairs.length, 1, "the repair is reported once");
  assert.ok(repairs[0]!.bytes > 0, "the dropped byte count is reported");
  assert.equal(repairs[0]!.tornFinalLine, true);
  assert.equal(repairs[0]!.heightMismatch, false);

  // The repaired file has to accept the next append without the fragment
  // turning into a corrupt middle line.
  const next = structuredClone(blocks[2]!);
  next.header.height = 3;
  await store.append(next);
  assert.equal((await store.load()).length, 4);
});

test("refuses corruption that is not the final line", async () => {
  const { store, path, text, repairs } = await minedStore();
  const lines = text.trimEnd().split("\n");

  await writeFile(path, `${lines[0]}\nnot-json\n${lines[1]}\n`, "utf8");
  await assert.rejects(() => store.load(), /line 2 is not valid JSON/);
  assert.equal(repairs.length, 0, "a middle-line corruption is not treated as a repair");
});

test("removes identical duplicate block lines and keeps later heights", async () => {
  const { store, path, text, repairs } = await minedStore();
  const lines = text.trimEnd().split("\n");

  await writeFile(path, `${lines[0]}\n${lines[1]}\n${lines[1]}\n${lines[2]}\n`, "utf8");

  const blocks = await store.load();
  assert.equal(blocks.length, 3, "duplicate lines are dropped");
  assert.equal(await readFile(path, "utf8"), text, "the clean chain file is restored");
  assert.equal(repairs.length, 1);
  assert.equal(repairs[0]!.duplicateBlocks, 1, "one duplicate block is reported");
  assert.equal(repairs[0]!.tornFinalLine, false);
  assert.equal(repairs[0]!.heightMismatch, false);
  assert.ok(repairs[0]!.bytes > 0);
});

test("conflicting duplicate heights keep the last good block and sync from there", async () => {
  const { store, path, text, repairs } = await minedStore();
  const lines = text.trimEnd().split("\n");
  const conflicting = JSON.parse(lines[2]!) as { header: { timestamp: number } };
  conflicting.header.timestamp += 1;

  await writeFile(
    path,
    `${text}${JSON.stringify(conflicting)}\n${lines[2]}\n`,
    "utf8",
  );

  const blocks = await store.load();
  assert.equal(blocks.length, 3, "the contiguous prefix is kept");
  assert.equal(blocks.at(-1)!.header.height, 2, "the last good block is the tip");
  assert.equal(await readFile(path, "utf8"), text, "the bad tail is removed");
  assert.equal(repairs.length, 1);
  assert.equal(repairs[0]!.heightMismatch, true);
  assert.equal(repairs[0]!.expectedHeight, 3);
  assert.equal(repairs[0]!.foundHeight, 2);
  assert.equal(repairs[0]!.droppedBlocks, 2);
});

test("non-contiguous heights keep the contiguous prefix", async () => {
  const { store, path, text, repairs } = await minedStore();
  const lines = text.trimEnd().split("\n");

  // Drop block 1 so the file jumps from height 0 to height 2.
  await writeFile(path, `${lines[0]}\n${lines[2]}\n`, "utf8");

  const blocks = await store.load();
  assert.equal(blocks.length, 1, "only the genesis block is kept");
  assert.equal(blocks[0]!.header.height, 0);
  assert.equal(await readFile(path, "utf8"), `${lines[0]}\n`);
  assert.equal(repairs.length, 1);
  assert.equal(repairs[0]!.heightMismatch, true);
  assert.equal(repairs[0]!.expectedHeight, 1);
  assert.equal(repairs[0]!.foundHeight, 2);
});

test("Chain.open starts from the last good block after a height break", async () => {
  const config = await testConfig();
  const chain = await openChain(config);
  await mineBlocks(chain, newWallet().address, 2);
  await chain.close();

  const path = join(config.dataDir, "blocks.jsonl");
  const text = await readFile(path, "utf8");
  const lines = text.trimEnd().split("\n");
  await writeFile(path, `${text}${lines[2]}\n`, "utf8");

  const reopened = await Chain.open(config, { log: silentLogger });
  try {
    assert.equal(reopened.height, 2, "the node opens at the last contiguous height");
    assert.equal(await readFile(path, "utf8"), text, "the bad tail is removed before serving");
  } finally {
    await reopened.close();
  }
});
