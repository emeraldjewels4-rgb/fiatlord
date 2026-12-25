/**
 * `wallet send` against a stub node.
 *
 * The command decides its fee from the height of the block it is aimed at: the
 * old 0.001 NIGHTOWL network fee before the fork, the protocol fee at and after it.
 * These tests run the real CLI against a local HTTP server that answers the
 * three routes the command reads and records the transaction it broadcasts, so
 * the default is checked where it is used rather than only where it is defined.
 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { defaultConfig } from "../src/config.ts";
import { generateKeyPair } from "../src/crypto.ts";
import { NIGHTOWL_FORK_HEIGHT } from "../src/nightowl-fork.ts";
import { secp256k1AddressFromPrivate } from "../src/secp256k1.ts";
import { parseSignedTx, verifyTransaction } from "../src/tx.ts";
import { createWallet } from "../src/wallet.ts";
import { stubNode, type Broadcast } from "./stub-node.ts";

const execFileAsync = promisify(execFile);
const CHAIN_DIR = fileURLToPath(new URL("..", import.meta.url));

async function walletFile(directory: string): Promise<string> {
  const path = join(directory, "wallet.json");
  await writeFile(path, JSON.stringify(createWallet()));
  return path;
}

/** Writes a chain config whose only genesis ZPC account is `address`. */
async function zpcConfigFile(directory: string, address: string): Promise<string> {
  const config = defaultConfig();
  delete (config.fees as { activationHeight?: number }).activationHeight;
  config.fees.wallets.nightowl = generateKeyPair().address;
  config.fees.wallets.zpc = generateKeyPair().address;
  config.genesis.coins = [
    {
      symbol: "ZPC",
      name: "ZipCoin",
      decimals: 0,
      maxSupply: "1000000000",
      allocations: [{ address, amount: "100" }],
    },
  ];
  const path = join(directory, "chain.config.json");
  await writeFile(path, JSON.stringify(config));
  return path;
}

test("wallet send uses the 0.66 NIGHTOWL protocol fee for a block at the fork", async () => {
  const directory = await mkdtemp(join(tmpdir(), "loveriver-cli-fee-"));
  const broadcast: Broadcast[] = [];
  // The node is one block short of the fork, so the send targets the fork block.
  const node = await stubNode(NIGHTOWL_FORK_HEIGHT - 1, broadcast);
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
    assert.equal(broadcast[0]!.fee, "66000000", "the fee is the 0.66 NIGHTOWL protocol fee");
    assert.equal(broadcast[0]!.amount, "100000000");
    assert.match(stdout, /network fee {2}0\.66 NIGHTOWL/);
    assert.match(stdout, /fee default {2}the 0\.66 NIGHTOWL minimum for NIGHTOWL \(pass --fee to change\)/);
    assert.match(stdout, /nightowl fee 0\.66 NIGHTOWL/);
  } finally {
    await node.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("an explicit fee below the post-fork minimum names the value to pass", async () => {
  const directory = await mkdtemp(join(tmpdir(), "loveriver-cli-fee-"));
  const broadcast: Broadcast[] = [];
  const node = await stubNode(NIGHTOWL_FORK_HEIGHT - 1, broadcast);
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

test("before the fork wallet send keeps the 0.001 NIGHTOWL network fee", async () => {
  const directory = await mkdtemp(join(tmpdir(), "loveriver-cli-fee-"));
  const broadcast: Broadcast[] = [];
  const node = await stubNode(NIGHTOWL_FORK_HEIGHT - 100, broadcast);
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

test("wallet send --coin ZPC after the fork defaults to the 1 ZPC minimum", async () => {
  const directory = await mkdtemp(join(tmpdir(), "loveriver-cli-zpc-default-"));
  const broadcast: Broadcast[] = [];
  const ethKey = `0x${"44".repeat(32)}`;
  const sender = secp256k1AddressFromPrivate(ethKey);
  const recipient = generateKeyPair().address;
  const configPath = await zpcConfigFile(directory, sender);
  const node = await stubNode(NIGHTOWL_FORK_HEIGHT - 1, broadcast, {
    balance: "0",
    nonce: 2,
    coins: { ZPC: "100" },
  });
  try {
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        "src/cli.ts",
        "wallet",
        "send",
        "--config",
        configPath,
        "--eth-key",
        ethKey,
        "--coin",
        "ZPC",
        "--to",
        recipient,
        "--amount",
        "25",
        "--rpc",
        node.base,
      ],
      { cwd: CHAIN_DIR },
    );

    assert.equal(broadcast.length, 1);
    const tx = broadcast[0]!;
    assert.equal(tx.from, sender);
    assert.equal(tx.scheme, "secp256k1");
    assert.equal(tx.coin, "ZPC");
    assert.equal(tx.amount, "25");
    assert.equal(tx.fee, "1", "ZPC pays its own 1 ZPC minimum fee");
    assert.match(stdout, /network fee {2}1 ZPC/);
    assert.match(stdout, /fee default {2}the 1 ZPC minimum for ZPC \(pass --fee to change\)/);
    assert.match(stdout, /nightowl fee 1 ZPC/);
    assert.match(stdout, /coin fee {5}0 ZPC/);
    assert.match(stdout, /total debit {2}26 ZPC \(amount plus fee\)/);
  } finally {
    await node.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("wallet send --coin ZPC after the fork rejects a fee below 1 ZPC", async () => {
  const directory = await mkdtemp(join(tmpdir(), "loveriver-cli-zpc-lowfee-"));
  const broadcast: Broadcast[] = [];
  const ethKey = `0x${"66".repeat(32)}`;
  const sender = secp256k1AddressFromPrivate(ethKey);
  const recipient = generateKeyPair().address;
  const configPath = await zpcConfigFile(directory, sender);
  const node = await stubNode(NIGHTOWL_FORK_HEIGHT - 1, broadcast, {
    balance: "10000",
    nonce: 3,
    coins: { ZPC: "100" },
  });
  try {
    await assert.rejects(
      execFileAsync(
        process.execPath,
        [
          "src/cli.ts",
          "wallet",
          "send",
          "--config",
          configPath,
          "--eth-key",
          ethKey,
          "--coin",
          "ZPC",
          "--to",
          recipient,
          "--amount",
          "25",
          "--fee",
          "0",
          "--rpc",
          node.base,
        ],
        { cwd: CHAIN_DIR },
      ),
      (error: Error & { stderr?: string }) => {
        assert.match(error.stderr ?? "", /below the 1 ZPC minimum/);
        assert.match(error.stderr ?? "", /pass --fee 1 or more/);
        return true;
      },
    );
    assert.deepEqual(broadcast, [], "a refused ZPC fee must not reach the node");
  } finally {
    await node.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("wallet send --coin ZPC sends an above-minimum fee to the NIGHTOWL wallet and the rest to the ZPC wallet", async () => {
  const directory = await mkdtemp(join(tmpdir(), "loveriver-cli-zpc-split-"));
  const broadcast: Broadcast[] = [];
  const ethKey = `0x${"55".repeat(32)}`;
  const sender = secp256k1AddressFromPrivate(ethKey);
  const recipient = generateKeyPair().address;
  const configPath = await zpcConfigFile(directory, sender);
  const node = await stubNode(NIGHTOWL_FORK_HEIGHT - 1, broadcast, {
    balance: "0",
    nonce: 4,
    coins: { ZPC: "100" },
  });
  try {
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        "src/cli.ts",
        "wallet",
        "send",
        "--config",
        configPath,
        "--eth-key",
        ethKey,
        "--coin",
        "ZPC",
        "--to",
        recipient,
        "--amount",
        "25",
        "--fee",
        "3",
        "--rpc",
        node.base,
      ],
      { cwd: CHAIN_DIR },
    );

    assert.equal(broadcast.length, 1);
    const tx = broadcast[0]!;
    assert.equal(tx.from, sender);
    assert.equal(tx.scheme, "secp256k1");
    assert.equal(tx.coin, "ZPC");
    assert.equal(tx.fee, "3", "the fee is paid in ZPC");
    assert.match(stdout, /network fee {2}3 ZPC/);
    assert.match(stdout, /nightowl fee 1 ZPC/);
    assert.match(stdout, /coin fee {5}2 ZPC/);
    assert.match(stdout, /coin wallet {2}fl/);
    assert.match(stdout, /total debit {2}28 ZPC \(amount plus fee\)/);
  } finally {
    await node.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("wallet send --eth-key with a raw key sends ZPC with a zero network fee and the 0.66 NIGHTOWL pre-fork surcharge", async () => {
  const broadcast: Broadcast[] = [];
  const ethKey = `0x${"11".repeat(32)}`;
  const sender = secp256k1AddressFromPrivate(ethKey);
  const recipient = generateKeyPair().address;
  // Before the fork, with ZPC and enough NIGHTOWL for the shipped 0.66 NIGHTOWL surcharge.
  const node = await stubNode(NIGHTOWL_FORK_HEIGHT - 100, broadcast, {
    balance: "100000000",
    nonce: 7,
    coins: { ZPC: "100" },
  });
  try {
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        "src/cli.ts",
        "wallet",
        "send",
        "--eth-key",
        ethKey,
        "--coin",
        "ZPC",
        "--to",
        recipient,
        "--amount",
        "25",
        "--rpc",
        node.base,
      ],
      { cwd: CHAIN_DIR },
    );

    assert.match(stdout, /^from {9}fl/m);
    assert.match(stdout, /network fee {2}0 NIGHTOWL/);
    assert.match(stdout, /protocol fee 0\.66 NIGHTOWL/);
    assert.match(stdout, /fee wallet {3}fl/);
    assert.match(stdout, /total debit {2}0\.66 NIGHTOWL plus the ZPC amount/);
    assert.equal(broadcast.length, 1, "the CLI broadcasts one signed transaction");

    const tx = broadcast[0]!;
    // The transaction keeps a zero network fee; the block also charges the 0.66 NIGHTOWL surcharge.
    assert.equal(tx.fee, "0");
    assert.equal(tx.amount, "25");
    assert.equal(tx.coin, "ZPC");
    assert.equal(tx.to, recipient);
    assert.equal(tx.nonce, 7);

    // The broadcast transaction is signed by the key behind the --eth-key flag.
    assert.equal(tx.scheme, "secp256k1");
    assert.equal(tx.from, sender);
    assert.match(tx.publicKey, /^[0-9a-f]{128}$/);
    assert.match(tx.signature, /^[0-9a-f]{130}$/);
    assert.equal(verifyTransaction(parseSignedTx(tx)), true);
  } finally {
    await node.close();
  }
});

test("wallet send --eth-key with a key file sends ZPC with a zero network fee and the 0.66 NIGHTOWL pre-fork surcharge", async () => {
  const directory = await mkdtemp(join(tmpdir(), "loveriver-cli-eth-key-file-"));
  const broadcast: Broadcast[] = [];
  const ethKey = `0x${"22".repeat(32)}`;
  const sender = secp256k1AddressFromPrivate(ethKey);
  const recipient = generateKeyPair().address;
  // The key file shape the ZipChain wallet tools write.
  const keyPath = join(directory, "operator.json");
  await writeFile(keyPath, JSON.stringify({ privateKey: ethKey }));

  // Before the fork, with ZPC and enough NIGHTOWL for the shipped 0.66 NIGHTOWL surcharge.
  const node = await stubNode(NIGHTOWL_FORK_HEIGHT - 100, broadcast, {
    balance: "100000000",
    nonce: 3,
    coins: { ZPC: "100" },
  });
  try {
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        "src/cli.ts",
        "wallet",
        "send",
        "--eth-key",
        keyPath,
        "--coin",
        "ZPC",
        "--to",
        recipient,
        "--amount",
        "25",
        "--rpc",
        node.base,
      ],
      { cwd: CHAIN_DIR },
    );

    assert.match(stdout, /network fee {2}0 NIGHTOWL/);
    assert.match(stdout, /protocol fee 0\.66 NIGHTOWL/);
    assert.match(stdout, /fee wallet {3}fl/);
    assert.match(stdout, /total debit {2}0\.66 NIGHTOWL plus the ZPC amount/);
    assert.equal(broadcast.length, 1, "the CLI broadcasts one signed transaction");

    const tx = broadcast[0]!;
    // The transaction keeps a zero network fee; the block also charges the 0.66 NIGHTOWL surcharge.
    assert.equal(tx.fee, "0");
    assert.equal(tx.amount, "25");
    assert.equal(tx.coin, "ZPC");
    assert.equal(tx.to, recipient);
    assert.equal(tx.nonce, 3);

    // The file key gives the same account, public key and signature checks as a raw key.
    assert.equal(tx.scheme, "secp256k1");
    assert.equal(tx.from, sender);
    assert.match(tx.publicKey, /^[0-9a-f]{128}$/);
    assert.match(tx.signature, /^[0-9a-f]{130}$/);
    assert.equal(verifyTransaction(parseSignedTx(tx)), true);
  } finally {
    await node.close();
    await rm(directory, { recursive: true, force: true });
  }
});
