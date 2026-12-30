import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BlockStore } from "../src/store.ts";
import type { StoreRepair } from "../src/store.ts";
import { mineBlocks, newWallet, openChain, testConfig } from "./helpers.ts";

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

  // The repaired file has to accept the next append without the fragment
  // turning into a corrupt middle line. A repeat of the tip is repaired as a
  // duplicate instead of failing the load.
  await store.append(blocks[2]!);
  assert.equal((await store.load()).length, 3);
  assert.equal(await readFile(path, "utf8"), text);
});

test("refuses corruption that is not the final line", async () => {
  const { store, path, text, repairs } = await minedStore();
  const lines = text.trimEnd().split("\n");

  await writeFile(path, `${lines[0]}\nnot-json\n${lines[1]}\n`, "utf8");
  await assert.rejects(() => store.load(), /line 2 is not valid JSON/);
  assert.equal(repairs.length, 0, "a middle-line corruption is not treated as a repair");
});

test("removes duplicate block lines on load and reports the repair", async () => {
  const { store, path, text, repairs } = await minedStore();
  const lines = text.trimEnd().split("\n");

  await writeFile(path, `${lines[0]}\n${lines[1]}\n${lines[1]}\n${lines[2]}\n`, "utf8");

  const blocks = await store.load();
  assert.equal(blocks.length, 3, "duplicate lines are dropped");
  assert.equal(await readFile(path, "utf8"), text, "the clean chain file is restored");
  assert.equal(repairs.length, 1, "the repair is reported once");
  assert.equal(repairs[0]!.duplicateBlocks, 1, "one duplicate block is reported");
  assert.equal(repairs[0]!.tornFinalLine, false, "the file did not end in a torn line");
  assert.ok(repairs[0]!.bytes > 0, "the dropped byte count is reported");
});
