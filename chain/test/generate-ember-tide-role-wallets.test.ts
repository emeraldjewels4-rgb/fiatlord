import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, copyFile, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { addressFromPublicKey, publicKeyFromPrivate } from "../src/crypto.ts";

const CHAIN_DIR = join(import.meta.dirname, "..");
const SCRIPT = join(CHAIN_DIR, "scripts", "generate-ember-tide-role-wallets.mjs");
const ROLE_UNITS = "99999999900000000";
const USER_UNITS = "999999900000000";
const SEED_A = "ember-tide-role-wallet-test-seed-aaaaaaaaaaaaaaaaaaaaaaaa";
const SEED_B = "ember-tide-role-wallet-test-seed-bbbbbbbbbbbbbbbbbbbbbbbb";

interface Wallet {
  label: string;
  role: string;
  address: string;
  publicKey: string;
  privateKey: string;
}

interface RoleArchive {
  funded: boolean;
  walletsPerChain: number;
  totalWallets: number;
  rolesPerChain: Record<string, number>;
  separateFromNightowlSet: boolean;
  chains: Record<"ember" | "tide", { chainId: string; wallets: Wallet[] }>;
  funding: {
    walletsPerChain: number;
    coinsPerWallet: string;
    unitsPerWallet: string;
    coinsPerChain: string;
    unitsPerChain: string;
    maxSupplyCoinsPerChain: null;
    unlimitedMaxSupply: boolean;
  };
}

interface Config {
  chainId: string;
  genesis: {
    maxSupply: string | null;
    allocations: Array<{ address: string; amount: string }>;
  };
}

async function makeWorkspace(seedText: string) {
  const root = await mkdtemp(join(tmpdir(), "ember-tide-role-"));
  const seedFile = join(root, "seed.txt");
  const emberConfig = join(root, "ember.config.json");
  const tideConfig = join(root, "tide.config.json");
  const archive = join(root, "role-wallets.json");
  await copyFile(join(CHAIN_DIR, "ember.config.json"), emberConfig);
  await copyFile(join(CHAIN_DIR, "tide.config.json"), tideConfig);
  await writeFile(seedFile, seedText, { mode: 0o600 });
  await chmod(seedFile, 0o600);
  return { root, seedFile, emberConfig, tideConfig, archive };
}

function runScript(args: string[]) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: CHAIN_DIR,
    encoding: "utf8",
    env: { ...process.env, EMBER_TIDE_ROLE_SEED_FILE: "" },
  });
}

test("role wallet script is reproducible, funds both chains and writes a mode 600 archive", async (t) => {
  const first = await makeWorkspace(SEED_A);
  const second = await makeWorkspace(SEED_A);
  t.after(async () => {
    await rm(first.root, { recursive: true, force: true });
    await rm(second.root, { recursive: true, force: true });
  });
  const outputs: string[] = [];
  for (const workspace of [first, second]) {
    const result = runScript([
      "--seed-file", workspace.seedFile,
      "--archive", workspace.archive,
      "--ember-config", workspace.emberConfig,
      "--tide-config", workspace.tideConfig,
      "--replace",
    ]);
    assert.equal(result.status, 0, result.stderr);
    outputs.push(`${result.stdout}\n${result.stderr}`);
    assert.doesNotMatch(outputs.at(-1)!, /privateKey/);
  }

  const archiveTextA = await readFile(first.archive, "utf8");
  const archiveTextB = await readFile(second.archive, "utf8");
  assert.equal(archiveTextA, archiveTextB, "same seed produces the same archive bytes");
  assert.equal(
    await readFile(first.emberConfig, "utf8"),
    await readFile(second.emberConfig, "utf8"),
    "same seed produces the same Ember config bytes",
  );
  assert.equal(
    await readFile(first.tideConfig, "utf8"),
    await readFile(second.tideConfig, "utf8"),
    "same seed produces the same Tide config bytes",
  );
  assert.equal((await stat(first.archive)).mode & 0o777, 0o600, "archive is mode 600");

  const archive = JSON.parse(archiveTextA) as RoleArchive;
  assert.equal(archive.funded, true);
  assert.equal(archive.separateFromNightowlSet, true);
  assert.equal(archive.walletsPerChain, 24);
  assert.equal(archive.totalWallets, 48);
  assert.deepEqual(archive.rolesPerChain, { operator: 6, admin: 6, deployer: 6, treasury: 6 });
  assert.equal(archive.funding.walletsPerChain, 24);
  assert.equal(archive.funding.coinsPerWallet, "999999999");
  assert.equal(archive.funding.unitsPerWallet, ROLE_UNITS);
  assert.equal(archive.funding.coinsPerChain, "23999999976");
  assert.equal(archive.funding.unitsPerChain, "2399999997600000000");
  assert.equal(archive.funding.maxSupplyCoinsPerChain, null);
  assert.equal(archive.funding.unlimitedMaxSupply, true);

  const allAddresses = new Set<string>();
  const allPrivateKeys = new Set<string>();
  for (const chainKey of ["ember", "tide"] as const) {
    const chainArchive = archive.chains[chainKey];
    assert.equal(chainArchive.wallets.length, 24);
    assert.equal(new Set(chainArchive.wallets.map((wallet) => wallet.label)).size, 24);
    const roleCounts: Record<string, number> = {};
    for (const wallet of chainArchive.wallets) {
      assert.match(wallet.label, new RegExp(`^${chainKey}-${wallet.role}-0[1-6]$`));
      assert.equal(publicKeyFromPrivate(wallet.privateKey), wallet.publicKey);
      assert.equal(addressFromPublicKey(wallet.publicKey), wallet.address);
      assert.equal(allAddresses.has(wallet.address), false);
      assert.equal(allPrivateKeys.has(wallet.privateKey), false);
      allAddresses.add(wallet.address);
      allPrivateKeys.add(wallet.privateKey);
      roleCounts[wallet.role] = (roleCounts[wallet.role] ?? 0) + 1;
    }
    assert.deepEqual(roleCounts, { operator: 6, admin: 6, deployer: 6, treasury: 6 });

    const configPath = chainKey === "ember" ? first.emberConfig : first.tideConfig;
    const config = JSON.parse(await readFile(configPath, "utf8")) as Config;
    assert.equal(config.chainId, chainKey === "ember" ? "loveriver-ember-1" : "loveriver-tide-1");
    assert.equal(config.genesis.maxSupply, null);
    assert.equal(config.genesis.allocations.length, 1023);
    assert.equal(config.genesis.allocations.filter((item) => item.amount === USER_UNITS).length, 999);
    const roleAllocations = config.genesis.allocations.filter((item) => item.amount === ROLE_UNITS);
    assert.equal(roleAllocations.length, 24);
    assert.deepEqual(
      roleAllocations.map((item) => item.address),
      chainArchive.wallets.map((wallet) => wallet.address),
      "config role allocations match archive wallet order",
    );
  }
  assert.equal(allAddresses.size, 48);
  assert.equal(allPrivateKeys.size, 48);
  for (const output of outputs) {
    for (const privateKey of allPrivateKeys) {
      assert.equal(output.includes(privateKey), false, "script output must not include a private key");
    }
  }
});

test("role wallet script refuses to overwrite without --replace and changes keys with a new seed", async (t) => {
  const workspace = await makeWorkspace(SEED_A);
  const other = await makeWorkspace(SEED_B);
  t.after(async () => {
    await rm(workspace.root, { recursive: true, force: true });
    await rm(other.root, { recursive: true, force: true });
  });
  const args = [
    "--seed-file", workspace.seedFile,
    "--archive", workspace.archive,
    "--ember-config", workspace.emberConfig,
    "--tide-config", workspace.tideConfig,
  ];
  const created = runScript([...args, "--replace"]);
  assert.equal(created.status, 0, created.stderr);
  const originalArchive = await readFile(workspace.archive, "utf8");

  const refused = runScript(args);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /--replace/);
  assert.equal(await readFile(workspace.archive, "utf8"), originalArchive, "refused run keeps the archive");

  const differentSeed = runScript([
    "--seed-file", other.seedFile,
    "--archive", other.archive,
    "--ember-config", other.emberConfig,
    "--tide-config", other.tideConfig,
    "--replace",
  ]);
  assert.equal(differentSeed.status, 0, differentSeed.stderr);
  const firstArchive = JSON.parse(originalArchive) as RoleArchive;
  const secondArchive = JSON.parse(await readFile(other.archive, "utf8")) as RoleArchive;
  assert.notDeepEqual(
    firstArchive.chains.ember.wallets.map((wallet) => wallet.address),
    secondArchive.chains.ember.wallets.map((wallet) => wallet.address),
  );
});
