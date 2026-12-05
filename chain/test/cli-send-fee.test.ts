/**
 * `wallet send` against a stub node.
 *
 * The command decides its fee from the height of the block it is aimed at: the
 * old 0.001 LVR network fee before the fork, the protocol fee at and after it.
 * These tests run the real CLI against a local HTTP server that answers the
 * three routes the command reads and records the transaction it broadcasts, so
 * the default is checked where it is used rather than only where it is defined.
 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { generateKeyPair } from "../src/crypto.ts";
import { LVR_FORK_HEIGHT_PLACEHOLDER } from "../src/lvr-fork.ts";
import { createWallet } from "../src/wallet.ts";

const execFileAsync = promisify(execFile);
const CHAIN_DIR = fileURLToPath(new URL("..", import.meta.url));

type Broadcast = { fee?: string; amount?: string };

/** A stub node that reports `height` and records every transaction POSTed to it. */
async function stubNode(height: number, broadcast: Broadcast[]) {
  const server = createServer((request, response) => {
    const send = (status: number, body: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };

    if (request.method === "POST" && request.url === "/api/tx") {
      let raw = "";
      request.on("data", (chunk: Buffer) => {
        raw += chunk.toString("utf8");
      });
      request.on("end", () => {
        broadcast.push(JSON.parse(raw) as Broadcast);
        send(200, { accepted: true, hash: "ab".repeat(32) });
      });
      return;
    }
    if (request.url?.startsWith("/api/account/")) {
      send(200, { balance: "1000000000", nonce: 0 });
      return;
    }
    if (request.url === "/api/status") {
      send(200, { height });
      return;
    }
    send(404, { error: "not found" });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function walletFile(directory: string): Promise<string> {
  const path = join(directory, "wallet.json");
  await writeFile(path, JSON.stringify(createWallet()));
  return path;
}

test("wallet send uses the 0.66 LVR protocol fee for a block at the fork", async () => {
  const directory = await mkdtemp(join(tmpdir(), "loveriver-cli-fee-"));
  const broadcast: Broadcast[] = [];
  // The node is one block short of the fork, so the send targets the fork block.
  const node = await stubNode(LVR_FORK_HEIGHT_PLACEHOLDER - 1, broadcast);
  try {
    const keyPath = await walletFile(directory);
    const recipient = generateKeyPair().address;
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        "src/cli.ts",
        "wallet",
        "send",
        "--key",
        keyPath,
        "--to",
        recipient,
        "--amount",
        "1",
        "--rpc",
        node.base,
      ],
      { cwd: CHAIN_DIR },
    );

    assert.equal(broadcast.length, 1);
    assert.equal(broadcast[0]!.fee, "66000000", "the fee is the 0.66 LVR protocol fee");
    assert.equal(broadcast[0]!.amount, "100000000");
    assert.match(stdout, /network fee {2}0\.66 LVR/);
    assert.match(stdout, /fee default {2}the 0\.66 LVR protocol fee \(pass --fee to change\)/);
    assert.match(stdout, /treasury fee 0\.132 LVR/);
  } finally {
    await node.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("an explicit fee below the post-fork minimum names the value to pass", async () => {
  const directory = await mkdtemp(join(tmpdir(), "loveriver-cli-fee-"));
  const broadcast: Broadcast[] = [];
  const node = await stubNode(LVR_FORK_HEIGHT_PLACEHOLDER - 1, broadcast);
  try {
    const keyPath = await walletFile(directory);
    const recipient = generateKeyPair().address;

    await assert.rejects(
      execFileAsync(
        process.execPath,
        [
          "src/cli.ts",
          "wallet",
          "send",
          "--key",
          keyPath,
          "--to",
          recipient,
          "--amount",
          "1",
          "--fee",
          "0.001",
          "--rpc",
          node.base,
        ],
        { cwd: CHAIN_DIR },
      ),
      (error: Error & { stderr?: string }) => {
        assert.match(error.stderr ?? "", /below the 0\.66 LVR minimum/);
        assert.match(error.stderr ?? "", /pass --fee 0\.66 or more/);
        return true;
      },
    );
    assert.deepEqual(broadcast, [], "a refused fee must not reach the node");
  } finally {
    await node.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("before the fork wallet send keeps the 0.001 LVR network fee", async () => {
  const directory = await mkdtemp(join(tmpdir(), "loveriver-cli-fee-"));
  const broadcast: Broadcast[] = [];
  const node = await stubNode(LVR_FORK_HEIGHT_PLACEHOLDER - 100, broadcast);
  try {
    const keyPath = await walletFile(directory);
    const recipient = generateKeyPair().address;
    await execFileAsync(
      process.execPath,
      [
        "src/cli.ts",
        "wallet",
        "send",
        "--key",
        keyPath,
        "--to",
        recipient,
        "--amount",
        "1",
        "--rpc",
        node.base,
      ],
      { cwd: CHAIN_DIR },
    );

    assert.equal(broadcast.length, 1);
    assert.equal(broadcast[0]!.fee, "100000");
  } finally {
    await node.close();
    await rm(directory, { recursive: true, force: true });
  }
});
