import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const CHAIN_DIR = fileURLToPath(new URL("..", import.meta.url));

const TXID = "a".repeat(64);
const BLOCK_HASH = "b".repeat(64);
const ADDRESS = "bc1p5d7rjq7g6rdk2yhzks9smlaqtedr4dekq08ge8ztwac72sfr9rusxg3297";
const INSCRIPTION_ID = `${TXID}i0`;
const OUTPOINT = `${TXID}:0`;

test("ord CLI reads a running ord server", async () => {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    const url = request.url ?? "";
    requests.push(url);
    response.setHeader("content-type", "application/json");

    const body = new Map<string, unknown>([
      ["/status", { chain: "mainnet", height: 840_000 }],
      ["/blockcount", 840_000],
      ["/blocks", { height: 840_000, blocks: [] }],
      ["/block/840000", { height: 840_000, hash: BLOCK_HASH }],
      [`/tx/${TXID}`, { txid: TXID, inscriptions: [INSCRIPTION_ID] }],
      [`/decode/${TXID}`, { txid: TXID, runestone: { etching: { rune: "UNCOMMONGOODS" } } }],
      [`/address/${ADDRESS}`, { outputs: [`${TXID}:0`] }],
      ["/rune/UNCOMMONGOODS", { id: "1:0" }],
      ["/runes", { entries: [], more: false }],
      ["/runes/1", { entries: [], more: false, page_index: 1 }],
      [`/inscription/${INSCRIPTION_ID}`, { id: INSCRIPTION_ID }],
      [`/output/${OUTPOINT}`, { outpoint: OUTPOINT }],
    ]);
    response.end(JSON.stringify(body.get(url) ?? { error: "unexpected path" }));
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    async function run(args: string[]): Promise<unknown> {
      const { stdout } = await execFileAsync(
        process.execPath,
        ["src/cli.ts", "ord", ...args, "--ord-url", baseUrl],
        { cwd: CHAIN_DIR },
      );
      return JSON.parse(stdout) as unknown;
    }

    assert.deepEqual(await run(["status"]), { chain: "mainnet", height: 840_000 });
    assert.equal(await run(["blockcount"]), 840_000);
    assert.deepEqual(await run(["blocks"]), { height: 840_000, blocks: [] });
    assert.deepEqual(await run(["block", "840000"]), { height: 840_000, hash: BLOCK_HASH });
    assert.deepEqual(await run(["tx", TXID]), { txid: TXID, inscriptions: [INSCRIPTION_ID] });
    assert.deepEqual(await run(["decode", TXID]), {
      txid: TXID,
      runestone: { etching: { rune: "UNCOMMONGOODS" } },
    });
    assert.deepEqual(await run(["address", ADDRESS]), { outputs: [`${TXID}:0`] });
    assert.deepEqual(await run(["rune", "UNCOMMONGOODS"]), { id: "1:0" });
    assert.deepEqual(await run(["runes"]), { entries: [], more: false });
    assert.deepEqual(await run(["runes", "1"]), { entries: [], more: false, page_index: 1 });
    assert.deepEqual(await run(["inscription", INSCRIPTION_ID]), { id: INSCRIPTION_ID });
    assert.deepEqual(await run(["output", OUTPOINT]), { outpoint: OUTPOINT });

    assert.deepEqual(requests, [
      "/status",
      "/blockcount",
      "/blocks",
      "/block/840000",
      `/tx/${TXID}`,
      `/decode/${TXID}`,
      `/address/${ADDRESS}`,
      "/rune/UNCOMMONGOODS",
      "/runes",
      "/runes/1",
      `/inscription/${INSCRIPTION_ID}`,
      `/output/${OUTPOINT}`,
    ]);
  } finally {
    server.close();
    await once(server, "close");
  }
});

test("ord CLI documents its read-only commands", async () => {
  const help = await execFileAsync(process.execPath, ["src/cli.ts", "--help"], {
    cwd: CHAIN_DIR,
  });
  assert.match(help.stdout, /^  ord status/m);
  assert.match(help.stdout, /^  ord decode <txid>/m);
  assert.match(help.stdout, /--ord-url <url>/);
});
