#!/usr/bin/env node
// Generate, fund and save the Ember and Tide role wallet sets.
//
// The script derives 6 operator, 6 admin, 6 deployer and 6 treasury wallets for
// each chain from one secret seed file. The same seed file and input configs
// produce the same keys, archive bytes and config allocations.
//
//   node scripts/generate-ember-tide-role-wallets.mjs --seed-file <path> [options]
//
// Key derivation is HMAC-SHA256 over the seed file bytes and a versioned label
// that names the chain, role and wallet number. The 32-byte result is the
// ed25519 key seed. The seed file must hold at least 32 bytes and must not be
// readable by group or others. The script never prints the seed or any private
// key.
//
// Each generated wallet is funded at genesis with 999,999,999 native coins
// (99,999,999,900,000,000 base units). The script preserves the user
// allocations, removes old role allocations with the same amount, appends the
// 24 new role allocations to each config and sets genesis.maxSupply to null.
//
// Options:
//   --seed-file <path>      Secret seed file (or set EMBER_TIDE_ROLE_SEED_FILE).
//   --archive <path>        Separate role key archive
//                           (default: .archives/ember-tide-role-wallets-2026-12-29.json).
//   --ember-config <path>   Ember config (default: chain/ember.config.json).
//   --tide-config <path>    Tide config (default: chain/tide.config.json).
//   --replace               Replace existing role allocations and archive.
//   --help                  Show this text.
//
// Without --replace the script refuses to overwrite an existing archive or
// replace role allocations. The archive is written with mode 0600 and must stay
// separate from the NIGHTOWL wallet set and the Ember/Tide user wallet archive.

import { createHmac, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  addressFromPublicKey,
  encodePrivateKey,
  isValidAddress,
  publicKeyFromPrivate,
} from "../src/crypto.ts";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const CHAIN_ROOT = resolve(SCRIPT_DIR, "..");
const REPO_ROOT = resolve(CHAIN_ROOT, "..");
const DEFAULT_ARCHIVE = join(REPO_ROOT, ".archives", "ember-tide-role-wallets-2026-12-29.json");
const DEFAULT_USER_ARCHIVE = join(REPO_ROOT, ".archives", "ember-tide-wallets-2026-12-29.json");
const DEFAULT_NIGHTOWL_SET = join(CHAIN_ROOT, "keys", "generated", "drughub");
const DEFAULT_CONFIGS = {
  ember: join(CHAIN_ROOT, "ember.config.json"),
  tide: join(CHAIN_ROOT, "tide.config.json"),
};

const UNIT = 100_000_000n;
const COINS_PER_WALLET = 999_999_999n;
const UNITS_PER_WALLET = COINS_PER_WALLET * UNIT;
const ROLE_COUNT = 6;
const ROLES = ["operator", "admin", "deployer", "treasury"];
const ROLE_WALLETS_PER_CHAIN = ROLES.length * ROLE_COUNT;
const TOTAL_WALLETS = ROLE_WALLETS_PER_CHAIN * 2;
const ROLE_UNITS_TEXT = UNITS_PER_WALLET.toString();
const DERIVATION_DOMAIN = "loveriver-ember-tide-role-wallets-v1";
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

const CHAINS = [
  { key: "ember", chainId: "loveriver-ember-1", name: "Ember", symbol: "EMBR", decimals: 8 },
  { key: "tide", chainId: "loveriver-tide-1", name: "Tide", symbol: "TIDE", decimals: 8 },
];

const HELP = `Generate the Ember and Tide role wallet sets.

Usage:
  node scripts/generate-ember-tide-role-wallets.mjs --seed-file <path> [options]

Options:
  --seed-file <path>      Secret seed file (or set EMBER_TIDE_ROLE_SEED_FILE).
  --archive <path>        Separate role key archive
                          (default: .archives/ember-tide-role-wallets-2026-12-29.json).
  --ember-config <path>   Ember config (default: chain/ember.config.json).
  --tide-config <path>    Tide config (default: chain/tide.config.json).
  --replace               Replace existing role allocations and archive.
  --help                  Show this text.

The same seed file and input configs produce the same wallets, archive bytes and
config allocations. Keep the seed file private; the script never prints it or
any private key.`;

function fail(message) {
  throw new Error(message);
}

function rel(path) {
  const result = relative(REPO_ROOT, resolve(path));
  if (result === "") return ".";
  if (result.startsWith("..") || isAbsolute(result)) return resolve(path);
  return result.split(sep).join("/");
}

function isInside(parent, child) {
  const parentPath = resolve(parent);
  const childPath = resolve(child);
  return childPath === parentPath || childPath.startsWith(`${parentPath}${sep}`);
}

function parseArgs(argv, env) {
  const envSeed = env.EMBER_TIDE_ROLE_SEED_FILE?.trim();
  const options = {
    seedFile: envSeed ? resolve(process.cwd(), envSeed) : null,
    archive: DEFAULT_ARCHIVE,
    emberConfig: DEFAULT_CONFIGS.ember,
    tideConfig: DEFAULT_CONFIGS.tide,
    replace: false,
    help: false,
  };
  const valueFlags = new Map([
    ["--seed-file", "seedFile"],
    ["--archive", "archive"],
    ["--ember-config", "emberConfig"],
    ["--tide-config", "tideConfig"],
  ]);
  const seen = new Set();
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "-h" || token === "--help") {
      options.help = true;
      continue;
    }
    if (token === "--replace") {
      if (seen.has(token)) fail("duplicate option --replace");
      seen.add(token);
      options.replace = true;
      continue;
    }
    if (!valueFlags.has(token)) {
      if (token.startsWith("--")) fail(`unknown option ${token}`);
      fail(`unexpected argument ${token}`);
    }
    if (seen.has(token)) fail(`duplicate option ${token}`);
    seen.add(token);
    const value = argv[index + 1];
    if (value === undefined || value === "" || value.startsWith("--")) {
      fail(`${token} needs a value`);
    }
    options[valueFlags.get(token)] = resolve(process.cwd(), value);
    index += 1;
  }
  return options;
}

async function loadSeed(seedFile) {
  if (!seedFile) fail("--seed-file is required (or set EMBER_TIDE_ROLE_SEED_FILE)");
  let info;
  try {
    info = await stat(seedFile);
  } catch {
    fail(`seed file not found: ${rel(seedFile)}`);
  }
  if (!info.isFile()) fail(`seed file is not a file: ${rel(seedFile)}`);
  if ((info.mode & 0o077) !== 0) {
    fail(`seed file must not be readable by group or others (use chmod 600): ${rel(seedFile)}`);
  }
  const bytes = await readFile(seedFile);
  if (bytes.length < 32) fail("seed file must hold at least 32 bytes");
  return bytes;
}

function deriveWallet(seedBytes, chain, role, index) {
  const number = String(index).padStart(2, "0");
  const label = `${chain.key}-${role}-${number}`;
  const digest = createHmac("sha256", seedBytes)
    .update(`${DERIVATION_DOMAIN}\0${chain.key}\0${chain.chainId}\0${role}\0${number}`)
    .digest();
  const der = Buffer.concat([ED25519_PKCS8_PREFIX, digest]);
  const privateKey = encodePrivateKey(new Uint8Array(der));
  const publicKey = publicKeyFromPrivate(privateKey);
  const address = addressFromPublicKey(publicKey);
  if (!isValidAddress(address)) fail(`derived invalid address for ${label}`);
  return { label, role, address, publicKey, privateKey };
}

function buildChainWallets(seedBytes) {
  const byChain = {};
  const addresses = new Set();
  const privateKeys = new Set();
  for (const chain of CHAINS) {
    const wallets = [];
    for (const role of ROLES) {
      for (let index = 1; index <= ROLE_COUNT; index += 1) {
        const wallet = deriveWallet(seedBytes, chain, role, index);
        if (addresses.has(wallet.address)) fail(`duplicate derived address for ${wallet.label}`);
        if (privateKeys.has(wallet.privateKey)) fail(`duplicate derived private key for ${wallet.label}`);
        addresses.add(wallet.address);
        privateKeys.add(wallet.privateKey);
        wallets.push(wallet);
      }
    }
    byChain[chain.key] = wallets;
  }
  return byChain;
}

async function readJsonFile(path, label) {
  let text;
  try {
    text = await readFile(path, "utf8");
  } catch {
    fail(`cannot read ${label}: ${rel(path)}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    fail(`${label} is not valid JSON: ${rel(path)}`);
  }
}

function collectArchiveWallets(value, addresses, privateKeys) {
  if (Array.isArray(value)) {
    for (const item of value) collectArchiveWallets(item, addresses, privateKeys);
    return;
  }
  if (!value || typeof value !== "object") return;
  if (typeof value.address === "string") {
    addresses.add(value.address);
    addresses.add(value.address.toLowerCase());
  }
  if (typeof value.privateKey === "string") {
    privateKeys.add(value.privateKey);
    privateKeys.add(value.privateKey.toLowerCase());
  }
  for (const item of Object.values(value)) {
    if (item && typeof item === "object") collectArchiveWallets(item, addresses, privateKeys);
  }
}

async function collectNightowlSet(addresses, privateKeys) {
  if (!existsSync(DEFAULT_NIGHTOWL_SET)) return;
  const indexPath = join(DEFAULT_NIGHTOWL_SET, "index.csv");
  if (existsSync(indexPath)) {
    const text = await readFile(indexPath, "utf8");
    const [header, ...rows] = text.trim().split("\n");
    const columns = header ? header.split(",") : [];
    const addressColumns = columns
      .map((name, index) => ({ name, index }))
      .filter(({ name }) => name === "nightowl_address" || name === "evm_chain_address");
    for (const row of rows) {
      const values = row.split(",");
      for (const column of addressColumns) {
        const address = values[column.index];
        if (address) {
          addresses.add(address);
          addresses.add(address.toLowerCase());
        }
      }
    }
  }
  async function walk(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(path);
      } else if (entry.name.endsWith(".json")) {
        const raw = await readJsonFile(path, "NIGHTOWL wallet file");
        collectArchiveWallets(raw, addresses, privateKeys);
      }
    }
  }
  await walk(DEFAULT_NIGHTOWL_SET);
}

async function collectProtectedWallets() {
  const addresses = new Set();
  const privateKeys = new Set();
  if (existsSync(DEFAULT_USER_ARCHIVE)) {
    const raw = await readJsonFile(DEFAULT_USER_ARCHIVE, "Ember and Tide user wallet archive");
    collectArchiveWallets(raw, addresses, privateKeys);
  }
  await collectNightowlSet(addresses, privateKeys);
  return { addresses, privateKeys };
}

function validateConfig(raw, chain) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    fail(`${chain.key} config must be a JSON object`);
  }
  if (raw.chainId !== chain.chainId) {
    fail(`${chain.key} config chainId must be ${chain.chainId}`);
  }
  if (!raw.genesis || typeof raw.genesis !== "object" || Array.isArray(raw.genesis)) {
    fail(`${chain.key} config must have a genesis object`);
  }
  if (!Array.isArray(raw.genesis.allocations)) {
    fail(`${chain.key} config must have genesis.allocations`);
  }
  for (const allocation of raw.genesis.allocations) {
    if (!allocation || typeof allocation.address !== "string" || typeof allocation.amount !== "string") {
      fail(`${chain.key} config has an invalid genesis allocation`);
    }
  }
  return raw;
}

function updateConfig(config, chain, wallets, replace) {
  const oldRoleCount = config.genesis.allocations.filter(
    (allocation) => allocation.amount === ROLE_UNITS_TEXT,
  ).length;
  if (oldRoleCount > 0 && !replace) {
    fail(
      `${chain.key} config already has ${oldRoleCount} role allocations; ` +
        "use --replace to replace existing role wallets",
    );
  }
  const baseAllocations = config.genesis.allocations.filter(
    (allocation) => allocation.amount !== ROLE_UNITS_TEXT,
  );
  const baseAddresses = new Set(baseAllocations.map((allocation) => allocation.address));
  for (const wallet of wallets) {
    if (baseAddresses.has(wallet.address)) {
      fail(`generated ${wallet.label} address matches an existing ${chain.key} allocation`);
    }
  }
  config.genesis.maxSupply = null;
  config.genesis.allocations = [
    ...baseAllocations,
    ...wallets.map((wallet) => ({ address: wallet.address, amount: ROLE_UNITS_TEXT })),
  ];
  return baseAllocations.length;
}

function buildArchive(chainWallets) {
  const rolesPerChain = Object.fromEntries(ROLES.map((role) => [role, ROLE_COUNT]));
  const chains = {};
  for (const chain of CHAINS) {
    chains[chain.key] = {
      chainId: chain.chainId,
      name: chain.name,
      symbol: chain.symbol,
      decimals: chain.decimals,
      wallets: chainWallets[chain.key],
    };
  }
  return {
    version: 1,
    purpose: "Ember and Tide role wallets for genesis allocations",
    walletsPerChain: ROLE_WALLETS_PER_CHAIN,
    totalWallets: TOTAL_WALLETS,
    rolesPerChain,
    requestedBalanceCoinsPerWallet: COINS_PER_WALLET.toString(),
    requestedBalanceUnitsPerWallet: ROLE_UNITS_TEXT,
    funded: true,
    separateFromNightowlSet: true,
    separateFromUserWalletFile: true,
    chains,
    funding: {
      method: "genesis allocation",
      walletsPerChain: ROLE_WALLETS_PER_CHAIN,
      rolesPerChain,
      coinsPerWallet: COINS_PER_WALLET.toString(),
      unitsPerWallet: ROLE_UNITS_TEXT,
      coinsPerChain: (COINS_PER_WALLET * BigInt(ROLE_WALLETS_PER_CHAIN)).toString(),
      unitsPerChain: (UNITS_PER_WALLET * BigInt(ROLE_WALLETS_PER_CHAIN)).toString(),
      maxSupplyCoinsPerChain: null,
      maxSupplyUnitsPerChain: null,
      unlimitedMaxSupply: true,
    },
  };
}

function checkSafety(options, chainWallets, baseAddresses) {
  const archive = resolve(options.archive);
  if (archive === resolve(options.seedFile)) fail("archive path must differ from seed file");
  if (archive === resolve(options.emberConfig) || archive === resolve(options.tideConfig)) {
    fail("archive path must differ from config paths");
  }
  if (archive === resolve(DEFAULT_USER_ARCHIVE)) {
    fail("archive path must differ from the Ember and Tide user wallet archive");
  }
  if (isInside(DEFAULT_NIGHTOWL_SET, archive)) {
    fail("archive path must stay outside the NIGHTOWL wallet set");
  }
  for (const chain of CHAINS) {
    for (const wallet of chainWallets[chain.key]) {
      if (baseAddresses.has(wallet.address)) {
        fail(`generated ${wallet.label} address matches an existing genesis allocation`);
      }
    }
  }
}

async function prepareTemp(path, text, mode) {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  try {
    await writeFile(temp, text, { mode });
    await chmod(temp, mode);
    return { temp, path };
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

async function writeFilesAtomically(files) {
  const prepared = [];
  try {
    for (const file of files) {
      prepared.push(await prepareTemp(file.path, file.text, file.mode));
    }
    for (const file of prepared) await rename(file.temp, file.path);
  } finally {
    for (const file of prepared) await rm(file.temp, { force: true });
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2), process.env);
  if (options.help) {
    console.log(HELP);
    return;
  }
  const seedBytes = await loadSeed(options.seedFile);
  const archiveExists = existsSync(options.archive);
  if (archiveExists && !options.replace) {
    fail(`archive already exists at ${rel(options.archive)}; use --replace to overwrite it`);
  }
  if (archiveExists && !(await stat(options.archive)).isFile()) {
    fail(`archive path is not a file: ${rel(options.archive)}`);
  }

  const emberConfig = validateConfig(
    await readJsonFile(options.emberConfig, "Ember config"),
    CHAINS[0],
  );
  const tideConfig = validateConfig(
    await readJsonFile(options.tideConfig, "Tide config"),
    CHAINS[1],
  );
  const configs = { ember: emberConfig, tide: tideConfig };

  const chainWallets = buildChainWallets(seedBytes);
  const protectedWallets = await collectProtectedWallets();
  for (const chain of CHAINS) {
    for (const wallet of chainWallets[chain.key]) {
      if (
        protectedWallets.addresses.has(wallet.address) ||
        protectedWallets.addresses.has(wallet.address.toLowerCase())
      ) {
        fail(`generated ${wallet.label} address overlaps an existing protected wallet`);
      }
      if (
        protectedWallets.privateKeys.has(wallet.privateKey) ||
        protectedWallets.privateKeys.has(wallet.privateKey.toLowerCase())
      ) {
        fail(`generated ${wallet.label} private key overlaps an existing protected wallet`);
      }
    }
  }

  const baseAddresses = new Set();
  const userCounts = {};
  for (const chain of CHAINS) {
    const config = configs[chain.key];
    for (const allocation of config.genesis.allocations) {
      if (allocation.amount !== ROLE_UNITS_TEXT) baseAddresses.add(allocation.address);
    }
  }
  checkSafety(options, chainWallets, baseAddresses);

  for (const chain of CHAINS) {
    userCounts[chain.key] = updateConfig(
      configs[chain.key],
      chain,
      chainWallets[chain.key],
      options.replace,
    );
  }

  const archive = buildArchive(chainWallets);
  const archiveText = `${JSON.stringify(archive, null, 2)}\n`;
  const files = [
    {
      path: options.archive,
      text: archiveText,
      mode: 0o600,
    },
    {
      path: options.emberConfig,
      text: `${JSON.stringify(emberConfig, null, 2)}\n`,
      mode: (await stat(options.emberConfig)).mode & 0o777,
    },
    {
      path: options.tideConfig,
      text: `${JSON.stringify(tideConfig, null, 2)}\n`,
      mode: (await stat(options.tideConfig)).mode & 0o777,
    },
  ];
  await writeFilesAtomically(files);

  console.log(`archive      ${rel(options.archive)} (${TOTAL_WALLETS} wallets, mode 600)`);
  console.log(
    `ember config ${rel(options.emberConfig)} (${userCounts.ember} user + ${ROLE_WALLETS_PER_CHAIN} role allocations, maxSupply null)`,
  );
  console.log(
    `tide config  ${rel(options.tideConfig)} (${userCounts.tide} user + ${ROLE_WALLETS_PER_CHAIN} role allocations, maxSupply null)`,
  );
  console.log("roles        6 operator, 6 admin, 6 deployer, 6 treasury per chain");
  console.log("funding      999999999 coins per role wallet at genesis");
}

main().catch((error) => {
  console.error(error?.message ?? error);
  process.exit(1);
});
