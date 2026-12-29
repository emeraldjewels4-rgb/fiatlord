import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const CHAIN_DIR = fileURLToPath(new URL("..", import.meta.url));
const SNAPSHOT = join(CHAIN_DIR, "scripts", "snapshot.mjs");
const WALLET = join(CHAIN_DIR, "scripts", "wallet-recovery.mjs");
const BACKUP = join(CHAIN_DIR, "scripts", "backup.sh");
const TEST_MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

function run(command: string, args: string[], env: Record<string, string> = {}) {
  return spawnSync(command, args, {
    cwd: CHAIN_DIR,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "loveriver-ops-"));
}

function block(height: number, prevHash: string): string {
  return JSON.stringify({ header: { height, prevHash, timestamp: height }, transactions: [] });
}

test("wallet recovery derives a stable wallet and round-trips a keystore", () => {
  const dir = tempDir();
  try {
    const first = run(process.execPath, [WALLET, "import", TEST_MNEMONIC]);
    assert.equal(first.status, 0, first.stderr);
    const second = run(process.execPath, [WALLET, "import", TEST_MNEMONIC]);
    assert.equal(second.status, 0, second.stderr);
    assert.equal(first.stdout, second.stdout);
    assert.match(first.stdout, /fl address\s+fl[1-9A-HJ-NP-Za-km-z]+/);
    assert.match(first.stdout, /0x address\s+0x[0-9a-f]{40}/);
    assert.match(first.stdout, /private key\s+[1-9A-HJ-NP-Za-km-z]+/);

    const out = join(dir, "wallet.json");
    const created = run(process.execPath, [WALLET, "new", "--words", "12", "--out", out]);
    assert.equal(created.status, 0, created.stderr);
    const wallet = JSON.parse(readFileSync(out, "utf8"));
    assert.match(wallet.address, /^fl/);
    assert.match(wallet.evmAddress, /^0x[0-9a-f]{40}$/);
    assert.equal(wallet.mnemonic, undefined, "the wallet file must not store the mnemonic");

    const keystore = join(dir, "wallet.keystore.json");
    const encrypted = run(
      process.execPath,
      [WALLET, "encrypt", TEST_MNEMONIC, "--out", keystore],
      { WALLET_PASSWORD: "test-password-123" },
    );
    assert.equal(encrypted.status, 0, encrypted.stderr);
    const decrypted = run(process.execPath, [WALLET, "decrypt", keystore], {
      WALLET_PASSWORD: "test-password-123",
    });
    assert.equal(decrypted.status, 0, decrypted.stderr);
    for (const line of first.stdout.split("\n").filter((l) => /^(mnemonic|fl address|0x address|private key)/.test(l))) {
      assert.ok(decrypted.stdout.includes(line), `decrypted output keeps ${line}`);
    }
    const wrong = run(process.execPath, [WALLET, "decrypt", keystore], {
      WALLET_PASSWORD: "wrong-password",
    });
    assert.notEqual(wrong.status, 0);
    assert.match(wrong.stderr, /wrong password/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("snapshot creates, verifies, detects tampering, and restores safely", () => {
  const dir = tempDir();
  try {
    const data = join(dir, "data");
    mkdirSync(join(data, "meta"), { recursive: true });
    writeFileSync(join(data, "blocks.jsonl"), `${block(0, "0".repeat(64))}\n${block(1, "a".repeat(64))}\n`);
    writeFileSync(join(data, "meta", "identity.json"), '{"nodeId":"test"}\n');
    // A trailing partial line from a live append is dropped, not fatal.
    writeFileSync(
      join(data, "blocks.jsonl"),
      `${block(0, "0".repeat(64))}\n${block(1, "a".repeat(64))}\n{"header":{"hei`,
      { flag: "w" },
    );

    const snap = join(dir, "snap");
    const created = run(process.execPath, [SNAPSHOT, "create", data, snap]);
    assert.equal(created.status, 0, created.stderr);
    assert.match(created.stdout, /height\s+1/);
    assert.match(created.stderr, /dropped an incomplete final line/);
    const manifest = JSON.parse(readFileSync(join(snap, "manifest.json"), "utf8"));
    assert.equal(manifest.height, 1);
    assert.equal(manifest.blockCount, 2);
    assert.match(manifest.genesisHash, /^[0-9a-f]{64}$/);
    assert.equal(
      manifest.files.some((entry: { path: string }) => entry.path === "meta/identity.json"),
      false,
      "node identity must not be copied into a snapshot",
    );

    const verified = run(process.execPath, [SNAPSHOT, "verify", snap]);
    assert.equal(verified.status, 0, verified.stderr);

    // Tampering is detected.
    const tampered = join(dir, "tampered");
    const copied = run("cp", ["-r", snap, tampered]);
    assert.equal(copied.status, 0, copied.stderr);
    writeFileSync(join(tampered, "blocks.jsonl"), `${block(0, "0".repeat(64))}\n`);
    const bad = run(process.execPath, [SNAPSHOT, "verify", tampered]);
    assert.notEqual(bad.status, 0);

    const restored = join(dir, "restored");
    const restore = run(process.execPath, [SNAPSHOT, "restore", snap, restored]);
    assert.equal(restore.status, 0, restore.stderr);
    assert.equal(readFileSync(join(restored, "blocks.jsonl"), "utf8"), readFileSync(join(snap, "blocks.jsonl"), "utf8"));
    assert.equal(existsSync(join(restored, "meta", "identity.json")), false, "restored node keeps its own identity");

    // A non-empty target is refused without --force.
    const again = run(process.execPath, [SNAPSHOT, "restore", snap, restored]);
    assert.notEqual(again.status, 0);
    assert.match(again.stderr, /already has chain data/);
    const forced = run(process.execPath, [SNAPSHOT, "restore", snap, restored, "--force"]);
    assert.equal(forced.status, 0, forced.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("snapshot verifies chain and genesis against a profile config", () => {
  const dir = tempDir();
  try {
    const genesisScript = [
      "const [configPath, configUrl, stateUrl, blockUrl] = process.argv.slice(1);",
      "const { loadConfig } = await import(configUrl);",
      "const { State } = await import(stateUrl);",
      "const { createGenesisBlock } = await import(blockUrl);",
      "const config = loadConfig(configPath, {});",
      "const state = State.fromAllocations(config.genesis.allocations, config.genesis.coins ?? [], config.genesis.bridgeAuthority ?? null);",
      "process.stdout.write(JSON.stringify(createGenesisBlock(config, state)));",
    ].join(" ");
    const genesis = run(process.execPath, [
      "--input-type=module",
      "-e",
      genesisScript,
      join(CHAIN_DIR, "ember.config.json"),
      new URL("../src/config.ts", import.meta.url).href,
      new URL("../src/state.ts", import.meta.url).href,
      new URL("../src/block.ts", import.meta.url).href,
    ]);
    assert.equal(genesis.status, 0, genesis.stderr);

    const data = join(dir, "data");
    mkdirSync(join(data, "meta"), { recursive: true });
    writeFileSync(join(data, "blocks.jsonl"), `${genesis.stdout}\n`);
    writeFileSync(join(data, "meta", "identity.json"), '{"nodeId":"seed"}\n');
    const snap = join(dir, "snap");
    const created = run(process.execPath, [SNAPSHOT, "create", data, snap]);
    assert.equal(created.status, 0, created.stderr);
    const manifest = JSON.parse(readFileSync(join(snap, "manifest.json"), "utf8"));
    assert.equal(manifest.chainId, "loveriver-ember-1");

    const ember = run(process.execPath, [SNAPSHOT, "verify", snap, "--config", join(CHAIN_DIR, "ember.config.json")]);
    assert.equal(ember.status, 0, ember.stderr);
    assert.match(ember.stdout, /chain\s+loveriver-ember-1/);

    const tide = run(process.execPath, [SNAPSHOT, "verify", snap, "--config", join(CHAIN_DIR, "tide.config.json")]);
    assert.notEqual(tide.status, 0);
    assert.match(tide.stderr, /does not match config loveriver-tide-1/);

    const target = join(dir, "follower");
    const wrongRestore = run(process.execPath, [
      SNAPSHOT,
      "restore",
      snap,
      target,
      "--config",
      join(CHAIN_DIR, "tide.config.json"),
    ]);
    assert.notEqual(wrongRestore.status, 0);
    assert.equal(existsSync(join(target, "blocks.jsonl")), false, "a wrong-chain restore must not write data");

    const restore = run(process.execPath, [
      SNAPSHOT,
      "restore",
      snap,
      target,
      "--config",
      join(CHAIN_DIR, "ember.config.json"),
    ]);
    assert.equal(restore.status, 0, restore.stderr);
    assert.equal(existsSync(join(target, "blocks.jsonl")), true);
    assert.equal(existsSync(join(target, "meta", "identity.json")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("backup archives chain snapshot and faucet files, and enforces retention", () => {
  const dir = tempDir();
  try {
    const data = join(dir, "data");
    mkdirSync(join(data, "meta"), { recursive: true });
    writeFileSync(join(data, "blocks.jsonl"), `${block(0, "0".repeat(64))}\n`);
    writeFileSync(join(data, "faucet-audit.log"), '{"to":"x"}\n');
    writeFileSync(join(data, "faucet-state.json"), '{"version":1}\n');
    const backups = join(dir, "backups");

    const first = run("bash", [BACKUP, "--data-dir", data, "--backup-dir", backups, "--keep", "2"]);
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /backup written/);
    const archive = readdirSync(backups).find((name) => name.endsWith(".tar.gz"));
    assert.ok(archive, "an archive is written");
    assert.ok(existsSync(join(backups, `${archive}.sha256`)), "a checksum file is written");
    const listing = run("tar", ["-tzf", join(backups, archive!)]);
    assert.equal(listing.status, 0, listing.stderr);
    for (const expected of ["blocks.jsonl", "manifest.json", "faucet-audit.log", "faucet-state.json"]) {
      assert.match(listing.stdout, new RegExp(expected.replace(".", "\\.")));
    }

    // Three archive timestamps need distinct seconds; wait is not needed when
    // retention is tested with extra synthetic files.
    for (let i = 0; i < 3; i += 1) {
      writeFileSync(join(backups, `loveriver-backup-2020010${i}T000000Z.tar.gz`), "old");
    }
    const second = run("bash", [BACKUP, "--data-dir", data, "--backup-dir", backups, "--keep", "2"]);
    assert.equal(second.status, 0, second.stderr);
    const left = readdirSync(backups).filter((name) => name.endsWith(".tar.gz"));
    assert.equal(left.length, 2, `retention keeps 2 archives, got ${left.join(", ")}`);
    assert.ok(left.every((name) => !name.includes("20200100")), "old archives are pruned");

    const missing = run("bash", [BACKUP, "--data-dir", join(dir, "missing"), "--backup-dir", backups]);
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /no blocks\.jsonl/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
