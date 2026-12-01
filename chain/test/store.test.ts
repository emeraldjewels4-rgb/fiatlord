import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BlockStore } from "../src/store.ts";
import { mineBlocks, newWallet, openChain, testConfig } from "./helpers.ts";

async function minedStore(): Promise<{ store: BlockStore; path: string; text: string }> {
  const config = await testConfig();
  const chain = await openChain(config);
  await mineBlocks(chain, newWallet().address, 2);
  await chain.close();

  const path = join(config.dataDir, "blocks.jsonl");
  const text = await readFile(path, "utf8");
  return { store: new BlockStore(config.dataDir), path, text };
}

test("drops a torn final append and repairs the file", async () => {
  const { store, path, text } = await minedStore();

  // Exactly what a killed append can leave behind: a prefix of a block.
  await writeFile(path, `${text}{"header":{"height":3,"prevHash":"`, "utf8");

  const blocks = await store.load();
  assert.equal(blocks.length, 3, "the complete blocks still load");
  assert.equal(await readFile(path, "utf8"), text, "the fragment is removed from the file");

  // The repaired file has to accept the next append without the fragment
  // turning into a corrupt middle line.
  await store.append(blocks[2]!);
  assert.equal((await store.load()).length, 4);
});

test("refuses corruption that is not the final line", async () => {
  const { store, path, text } = await minedStore();
  const lines = text.trimEnd().split("\n");

  await writeFile(path, `${lines[0]}\nnot-json\n${lines[1]}\n`, "utf8");
  await assert.rejects(() => store.load(), /line 2 is not valid JSON/);
});
