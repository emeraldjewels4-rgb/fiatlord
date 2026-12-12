/**
 * `fee-wallet burn` against a stub node.
 *
 * The burn is a normal NIGHTOWL transaction, so it decides its fee the same way
 * `wallet send` does: 0.001 NIGHTOWL before the fork, the 0.66 NIGHTOWL protocol fee at
 * and after it. Leaving the old default in place would make every post-fork
 * burn fail its own minimum check. These tests run the real CLI against a local
 * HTTP server that answers the routes the burn reads and records the
 * transaction it broadcasts.
 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { generateKeyPair } from "../src/crypto.ts";
import { NIGHTOWL_FORK_HEIGHT } from "../src/nightowl-fork.ts";
import { createWallet } from "../src/wallet.ts";
import { stubNode, BALANCE, type Broadcast } from "./stub-node.ts";

const execFileAsync = promisify(execFile);
const CHAIN_DIR = fileURLToPath(new URL("..", import.meta.url));

const PROTOCOL_FEE = "66000000";
const LEGACY_FEE = "100000";

/** A fee-wallet directory holding one NIGHTOWL key, plus the env that points at it. */
async function feeWalletDir(directory: string) {
  const wallets = join(directory, "fee-wallets");
  await mkdir(wallets, { recursive: true });
  await writeFile(
    join(wallets, "nightowl.json"),
    JSON.stringify({ ...createWallet(), asset: "nightowl", kind: "nightowl" }),
  );
  return { env: { ...process.env, CHAIN_FEES_DIR: wallets } };
}

function burnArgs(base: string, burnAddress: string, extra: string[] = []): string[] {
  return [
    "src/cli.ts",
    "fee-wallet",
    "burn",
    "--asset",
    "NIGHTOWL",
    "--burn-address",
    burnAddress,
    "--rpc",
    base,
    "--wait",
    "5000",
    "--poll",
    "10",
    ...extra,
  ];
}

test("fee-wallet burn charges the 0.66 NIGHTOWL protocol fee for a block at the fork", async () => {
  const directory = await mkdtemp(join(tmpdir(), "loveriver-cli-burn-"));
  const broadcast: Broadcast[] = [];
  // The node is one block short of the fork, so the burn targets the fork block.
  const node = await stubNode(NIGHTOWL_FORK_HEIGHT - 1, broadcast);
  try {
    const { env } = await feeWalletDir(directory);
    const burnAddress = generateKeyPair().address;
    const { stdout } = await execFileAsync(
      process.execPath,
      burnArgs(node.base, burnAddress),
      { cwd: CHAIN_DIR, env },
    );

    assert.equal(broadcast.length, 1);
    assert.equal(broadcast[0]!.fee, PROTOCOL_FEE, "the fee is the 0.66 NIGHTOWL protocol fee");
    assert.equal(
      broadcast[0]!.amount,
      String(Number(BALANCE) - Number(PROTOCOL_FEE)),
      "the burned amount leaves the protocol fee behind",
    );
    assert.equal(broadcast[0]!.to, burnAddress);
    assert.match(stdout, /asset {8}NIGHTOWL/);
    assert.match(stdout, /key deleted {2}yes/);
    // The confirmed burn deletes the key, so a second run has nothing to burn.
    await assert.rejects(
      execFileAsync(process.execPath, burnArgs(node.base, burnAddress), { cwd: CHAIN_DIR, env }),
      (error: Error & { stderr?: string }) => {
        assert.match(error.stderr ?? "", /cannot read fee wallet/);
        return true;
      },
    );
    assert.equal(broadcast.length, 1, "a refused burn must not reach the node");
  } finally {
    await node.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a below-minimum burn fee names the value to pass and is not broadcast", async () => {
  const directory = await mkdtemp(join(tmpdir(), "loveriver-cli-burn-"));
  const broadcast: Broadcast[] = [];
  const node = await stubNode(NIGHTOWL_FORK_HEIGHT - 1, broadcast);
  try {
    const { env } = await feeWalletDir(directory);
    const burnAddress = generateKeyPair().address;

    await assert.rejects(
      execFileAsync(
        process.execPath,
        burnArgs(node.base, burnAddress, ["--fee", "0.001", "--keep-key"]),
        { cwd: CHAIN_DIR, env },
      ),
      (error: Error & { stderr?: string }) => {
        assert.match(error.stderr ?? "", /below the 0\.66 NIGHTOWL minimum/);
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

test("before the fork fee-wallet burn keeps the 0.001 NIGHTOWL network fee", async () => {
  const directory = await mkdtemp(join(tmpdir(), "loveriver-cli-burn-"));
  const broadcast: Broadcast[] = [];
  const node = await stubNode(NIGHTOWL_FORK_HEIGHT - 100, broadcast);
  try {
    const { env } = await feeWalletDir(directory);
    const burnAddress = generateKeyPair().address;
    await execFileAsync(process.execPath, burnArgs(node.base, burnAddress), {
      cwd: CHAIN_DIR,
      env,
    });

    assert.equal(broadcast.length, 1);
    assert.equal(broadcast[0]!.fee, LEGACY_FEE);
    assert.equal(broadcast[0]!.amount, String(Number(BALANCE) - Number(LEGACY_FEE)));
  } finally {
    await node.close();
    await rm(directory, { recursive: true, force: true });
  }
});
