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
const MISSING_TXID = "c".repeat(64);

test("bitcoin explorer drives the btc-rpc-explorer JSON API", async () => {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    const url = request.url ?? "";
    requests.push(url);
    response.setHeader("content-type", "application/json");

    if (url === `/api/tx/${MISSING_TXID}`) {
      response.end(JSON.stringify({ success: false, error: "transaction not found" }));
      return;
    }

    const body = new Map<string, unknown>([
      ["/api/blocks/tip", { height: 840_000, hash: BLOCK_HASH }],
      ["/api/block/840000", { height: 840_000, hash: BLOCK_HASH }],
      ["/api/block/header/840000", { height: 840_000, hash: BLOCK_HASH }],
      [`/api/tx/${TXID}`, { txid: TXID, confirmations: 6 }],
      [`/api/address/${ADDRESS}`, { address: ADDRESS }],
      ["/api/mempool/fees", { nextBlock: { smart: 10 } }],
    ]);
    response.end(JSON.stringify(body.get(url) ?? { success: false, error: "unexpected path" }));
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    async function run(args: string[]): Promise<unknown> {
      const { stdout } = await execFileAsync(
        process.execPath,
        ["src/cli.ts", "bitcoin", "explorer", ...args, "--explorer-url", baseUrl],
        { cwd: CHAIN_DIR },
      );
      return JSON.parse(stdout) as unknown;
    }

    assert.deepEqual(await run(["tip"]), { height: 840_000, hash: BLOCK_HASH });
    assert.deepEqual(await run(["block", "840000"]), { height: 840_000, hash: BLOCK_HASH });
    assert.deepEqual(await run(["header", "840000"]), { height: 840_000, hash: BLOCK_HASH });
    assert.deepEqual(await run(["tx", TXID]), { txid: TXID, confirmations: 6 });
    assert.deepEqual(await run(["address", ADDRESS]), { address: ADDRESS });
    assert.deepEqual(await run(["fees"]), { nextBlock: { smart: 10 } });

    assert.deepEqual(requests, [
      "/api/blocks/tip",
      "/api/block/840000",
      "/api/block/header/840000",
      `/api/tx/${TXID}`,
      `/api/address/${ADDRESS}`,
      "/api/mempool/fees",
    ]);

    await assert.rejects(
      () =>
        execFileAsync(
          process.execPath,
          ["src/cli.ts", "bitcoin", "explorer", "tx", MISSING_TXID, "--explorer-url", baseUrl],
          { cwd: CHAIN_DIR },
        ),
      (error: unknown) => {
        const failure = error as { code?: number; stdout?: string; stderr?: string };
        assert.equal(failure.code, 1);
        assert.equal(failure.stdout, "");
        assert.match(failure.stderr ?? "", /btc-rpc-explorer: transaction not found/);
        return true;
      },
    );
  } finally {
    server.close();
    await once(server, "close");
  }
});

test("bitcoin explorer sends credentials from the environment", async () => {
  const expected = `Basic ${Buffer.from("cli-user:cli-pass").toString("base64")}`;
  const seen: (string | undefined)[] = [];
  const server = createServer((request, response) => {
    seen.push(request.headers.authorization);
    if (request.headers.authorization !== expected) {
      response.statusCode = 401;
      response.end(JSON.stringify({ error: "authentication required" }));
      return;
    }
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ height: 840_000, hash: BLOCK_HASH }));
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    const { stdout } = await execFileAsync(
      process.execPath,
      ["src/cli.ts", "bitcoin", "explorer", "tip", "--explorer-url", baseUrl],
      {
        cwd: CHAIN_DIR,
        env: {
          ...process.env,
          BITCOIN_EXPLORER_USERNAME: "cli-user",
          BITCOIN_EXPLORER_PASSWORD: "cli-pass",
        },
      },
    );
    assert.deepEqual(JSON.parse(stdout), { height: 840_000, hash: BLOCK_HASH });
    assert.deepEqual(seen, [expected]);
  } finally {
    server.close();
    await once(server, "close");
  }
});

test("bitcoin explorer is documented in the CLI help", async () => {
  const help = await execFileAsync(process.execPath, ["src/cli.ts", "--help"], {
    cwd: CHAIN_DIR,
  });
  assert.match(help.stdout, /^  bitcoin explorer tip/m);
  assert.match(help.stdout, /--explorer-url <url>/);
  assert.match(help.stdout, /BITCOIN_EXPLORER_USERNAME/);
  assert.match(help.stdout, /BITCOIN_EXPLORER_PASSWORD/);
});
