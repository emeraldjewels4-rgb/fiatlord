// Generate the Drughub NIGHTOWL + EVM wallet set and fund it on a local chain.
//
//   node scripts/generate-drughub-wallets.mjs [--out <dir>] [--batch <entries>] [--counts <operators,admins,deployment,treasury,users>] [--operator-amount <NIGHTOWL>] [--user-amount <NIGHTOWL>]
//   node scripts/generate-drughub-wallets.mjs --verify [--out <dir>]
//
// Wallets stay under chain/keys/generated/drughub (ignored by git) with mode
// 0600. Private keys are never printed. The default set has 6 operators, 6
// admins, 6 deployment, 6 treasury and 9,999 user wallets (short transaction
// labels user-00001 through user-09999). A faucet wallet is allocated at
// genesis, sends 9,999,999 NIGHTOWL to each operator wallet and each operator
// EVM chain address, then refills operators as they send 999,999,999 NIGHTOWL
// to every admin, deployment, treasury and user wallet and EVM chain address.
// Refills are constant and continuous with no refill cap: block rewards never
// halve and the faucet refills an operator every time it is short. An empty
// wallet requests a 0.00001 second wait; Node's timer floor makes the real wait
// 1 ms before it is topped up to its target.

import { mkdirSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { Wallet } from "ethers";
import { blockHash, hashMeetsTarget, headerWork, parseBlock } from "../src/block.ts";
import { Chain } from "../src/chain.ts";
import { defaultConfig } from "../src/config.ts";
import { addressFromPublicKey, publicKeyFromPrivate } from "../src/crypto.ts";
import { chainAddressOfEthAddress } from "../src/evm-address.ts";
import {
  REFILL_DELAY_SECONDS,
  REFILL_TIMER_MS,
  waitForEmptyRefill,
} from "../src/fill-wallets.ts";
import { silentLogger } from "../src/log.ts";
import { Mempool } from "../src/mempool.ts";
import { Miner } from "../src/miner.ts";
import { createTransaction } from "../src/tx.ts";
import { createWallet, readWallet } from "../src/wallet.ts";

const UNIT = 100_000_000n; // 1 NIGHTOWL, 8 decimals
const FEE = 1_000_000n; // 0.01 NIGHTOWL per transfer
const BATCH_ENTRIES = 24; // 24 wallet pairs = 48 transfers per block
const FAUCET_BUFFER = 1_000n * UNIT;
const INDEX_HEADER = "role,label,nightowl_address,nightowl_file,evm_address,evm_file,evm_chain_address,amount_nightowl";

const OPERATOR_AMOUNT = 9_999_999n * UNIT;
const OTHER_AMOUNT = 999_999_999n * UNIT;

const ROLE_COUNTS = [
  { role: "operators", prefix: "operator", count: 6, amount: OPERATOR_AMOUNT, pad: 2 },
  { role: "admins", prefix: "admin", count: 6, amount: OTHER_AMOUNT, pad: 2 },
  { role: "deployment", prefix: "deployment", count: 6, amount: OTHER_AMOUNT, pad: 2 },
  { role: "treasury", prefix: "treasury", count: 6, amount: OTHER_AMOUNT, pad: 2 },
  { role: "users", prefix: "user", count: 9999, amount: OTHER_AMOUNT, pad: 5 },
];

let stagingDirToRemove = null;
let stopSignal = null;
let activeWrites = 0;
let writeDrainResolvers = [];
let resolveMainDone = () => {};
const mainDone = new Promise((resolve) => {
  resolveMainDone = resolve;
});

function ensureRunning() {
  if (stopSignal !== null) throw new Error(`generator stopped by ${stopSignal}`);
}

function endWrite() {
  activeWrites -= 1;
  if (activeWrites === 0) {
    const resolvers = writeDrainResolvers;
    writeDrainResolvers = [];
    for (const resolve of resolvers) resolve();
  }
}

function waitForActiveWrites() {
  if (activeWrites === 0) return Promise.resolve();
  return new Promise((resolve) => writeDrainResolvers.push(resolve));
}

async function trackedWrite(task) {
  ensureRunning();
  activeWrites += 1;
  try {
    return await task();
  } finally {
    endWrite();
  }
}

async function finishSignalStop(code) {
  try {
    await mainDone;
    await waitForActiveWrites();
    if (stagingDirToRemove !== null) {
      await rm(stagingDirToRemove, { recursive: true, force: true });
      stagingDirToRemove = null;
    }
  } finally {
    process.exit(code);
  }
}

for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]]) {
  process.on(signal, () => {
    if (stopSignal !== null) return;
    stopSignal = signal;
    void finishSignalStop(code);
  });
}

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const CHAIN_ROOT = resolve(SCRIPT_DIR, "..");
const REPO_ROOT = resolve(CHAIN_ROOT, "..");

function rel(path) {
  return relative(REPO_ROOT, path).split(sep).join("/");
}

function formatUnits(amount) {
  const whole = amount / UNIT;
  const fraction = (amount % UNIT).toString().padStart(8, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : `${whole}`;
}

function parseUnits(value) {
  const match = /^(\d+)(?:\.(\d{1,8}))?$/.exec(String(value));
  if (!match) throw new Error(`invalid NIGHTOWL amount ${value}`);
  return BigInt(match[1]) * UNIT + BigInt((match[2] ?? "").padEnd(8, "0"));
}

function csvCell(value) {
  const text = String(value ?? "");
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

async function exists(path) {
  try {
    await readdir(path);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

async function writeSecret(path, value) {
  await trackedWrite(async () => {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    await chmod(path, 0o600);
  });
}

async function writePublic(path, text) {
  await trackedWrite(async () => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text, { mode: 0o644 });
  });
}

function createEvmWallet(label) {
  const wallet = Wallet.createRandom();
  return {
    label,
    version: 1,
    address: wallet.address,
    privateKey: wallet.privateKey,
    createdAt: new Date().toISOString(),
  };
}

const OPTION_REQUIREMENTS = new Map([
  ["--out", "a directory path"],
  ["--batch", "a positive integer"],
  ["--counts", "five comma-separated counts for operators,admins,deployment,treasury,users"],
  ["--operator-amount", "a NIGHTOWL amount"],
  ["--user-amount", "a NIGHTOWL amount"],
  ["--verify", null],
]);

function parseOptions(argv) {
  const options = new Map();
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) {
      throw new Error(`unexpected generator argument ${token}; expected a --flag`);
    }
    if (!OPTION_REQUIREMENTS.has(token)) {
      throw new Error(`unknown generator flag ${token}`);
    }
    if (options.has(token)) {
      throw new Error(`duplicate generator flag ${token}`);
    }
    if (OPTION_REQUIREMENTS.get(token) === null) {
      options.set(token, true);
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`${token} requires ${OPTION_REQUIREMENTS.get(token)}`);
    }
    options.set(token, value);
    index += 1;
  }
  return options;
}

function verifyCheck(condition, message) {
  if (!condition) throw new Error(message);
}

function verifyAddUnique(set, value, label) {
  const before = set.size;
  set.add(value);
  verifyCheck(set.size === before + 1, `duplicate ${label}`);
}

function parseIndexRows(text) {
  const lines = text.trim().split("\n");
  verifyCheck(lines.length >= 3, "index.csv must hold a header, wallet rows and a faucet row");
  verifyCheck(lines[0] === INDEX_HEADER, `index.csv header must be ${INDEX_HEADER}`);
  return lines.slice(1).map((line) => {
    const cells = line.split(",");
    verifyCheck(cells.length === 8, `index.csv row must have 8 columns: ${line}`);
    const [role, label, nightowlAddress, nightowlFile, evmAddress, evmFile, evmChainAddress, amountNightowl] = cells;
    return {
      role,
      label,
      nightowlAddress,
      nightowlFile,
      evmAddress,
      evmFile,
      evmChainAddress,
      amountNightowl,
    };
  });
}

async function requireOutputFile(path, label) {
  let info;
  try {
    info = await stat(path);
  } catch {
    throw new Error(`missing ${label}: ${path}`);
  }
  verifyCheck(info.isFile(), `${label} is not a file: ${path}`);
}

function isInside(parent, child) {
  return child === parent || child.startsWith(`${parent}${sep}`);
}

async function verifyWalletTree(root, listedFiles) {
  const foundFiles = new Set();
  async function walk(dir) {
    const info = await stat(dir);
    verifyCheck(info.isDirectory(), `key path is not a folder: ${dir}`);
    verifyCheck((info.mode & 0o777) === 0o700, `key folder must be mode 0700: ${dir}`);
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(path);
      } else if (entry.name.endsWith(".json")) {
        const fileInfo = await stat(path);
        verifyCheck((fileInfo.mode & 0o777) === 0o600, `wallet file must be mode 0600: ${path}`);
        foundFiles.add(path);
      }
    }
  }
  await walk(root);
  verifyCheck(
    [...foundFiles].every((path) => listedFiles.has(path)),
    "every saved wallet file must have an index row",
  );
  return foundFiles;
}

function textContainsCandidateKey(text, candidates, directScan) {
  if (directScan) {
    for (const key of candidates) {
      if (text.includes(key)) return true;
    }
    return false;
  }
  // Large sets hold hex EVM keys (64 hex digits, optional 0x) and base58
  // NightOwl keys (longer than any address). Scan each public file once and
  // compare each token with the key set instead of scanning once per key.
  for (const match of text.matchAll(/(?:0x)?[0-9a-fA-F]{64}/g)) {
    const token = match[0];
    const bare = token.startsWith("0x") ? token.slice(2) : token;
    for (const value of [token, bare, token.toLowerCase(), bare.toLowerCase(), token.toUpperCase(), bare.toUpperCase()]) {
      if (candidates.has(value)) return true;
    }
  }
  for (const match of text.matchAll(/[1-9A-HJ-NP-Za-km-z]{40,}/g)) {
    const token = match[0];
    if (candidates.has(token) || candidates.has(token.toLowerCase()) || candidates.has(token.toUpperCase())) {
      return true;
    }
  }
  return false;
}

async function verifyKeyLeaks(outputDir, keys) {
  const candidates = new Set(keys);
  for (const key of keys) {
    candidates.add(key.toLowerCase());
    candidates.add(key.toUpperCase());
  }
  const directScan = candidates.size <= 1000;
  async function walk(dir, topLevel) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (topLevel && (entry.name === "nightowl" || entry.name === "evm")) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(path, false);
      } else {
        const text = await readFile(path, "utf8");
        verifyCheck(!text.includes("privateKey"), `public file must not mention privateKey: ${path}`);
        verifyCheck(
          !textContainsCandidateKey(text, candidates, directScan),
          `public file must not contain a private key: ${path}`,
        );
      }
    }
  }
  await walk(outputDir, true);
}

async function verifyOutput(outputDir) {
  const indexPath = join(outputDir, "index.csv");
  const summaryPath = join(outputDir, "summary.json");
  const blocksPath = join(outputDir, "chain", "blocks.jsonl");
  const chainConfigPath = join(outputDir, "chain.config.json");
  await requireOutputFile(indexPath, "index.csv");
  await requireOutputFile(summaryPath, "summary.json");
  await requireOutputFile(blocksPath, "saved chain blocks.jsonl");
  await requireOutputFile(chainConfigPath, "chain.config.json");
  const chainMetaPath = join(outputDir, "chain", "meta");
  let chainMetaInfo;
  try {
    chainMetaInfo = await stat(chainMetaPath);
  } catch {
    throw new Error(`missing saved chain meta folder: ${chainMetaPath}`);
  }
  verifyCheck(chainMetaInfo.isDirectory(), `saved chain meta path is not a folder: ${chainMetaPath}`);

  const rows = parseIndexRows(await readFile(indexPath, "utf8"));
  const faucetRows = rows.filter((row) => row.role === "faucet");
  verifyCheck(faucetRows.length === 1, `index.csv must have exactly one faucet row, found ${faucetRows.length}`);
  const faucetRow = faucetRows[0];

  const allKeys = new Set();
  const nightowlAddresses = new Set();
  const evmAddresses = new Set();
  const evmChainAddresses = new Set();
  const listedFiles = new Set();

  for (const row of rows) {
    const nightowlPath = resolve(REPO_ROOT, row.nightowlFile);
    const evmPath = resolve(REPO_ROOT, row.evmFile);
    verifyCheck(isInside(outputDir, nightowlPath), `index NIGHTOWL file is outside the output: ${row.nightowlFile}`);
    verifyCheck(isInside(outputDir, evmPath), `index EVM file is outside the output: ${row.evmFile}`);
    listedFiles.add(nightowlPath);
    listedFiles.add(evmPath);

    let nightowl;
    try {
      nightowl = JSON.parse(await readFile(nightowlPath, "utf8"));
    } catch {
      throw new Error(`cannot read NIGHTOWL wallet JSON: ${nightowlPath}`);
    }
    verifyCheck(typeof nightowl.privateKey === "string", `${row.label} NIGHTOWL file has a private key`);
    verifyCheck(typeof nightowl.publicKey === "string", `${row.label} NIGHTOWL file has a public key`);
    const nightowlPublicKey = publicKeyFromPrivate(nightowl.privateKey);
    verifyCheck(nightowl.publicKey === nightowlPublicKey, `${row.label} saved NIGHTOWL public key does not match its private key`);
    const nightowlAddress = addressFromPublicKey(nightowlPublicKey);
    verifyCheck(nightowl.address === nightowlAddress, `${row.label} saved NIGHTOWL address does not match its private key`);
    verifyCheck(nightowlAddress === row.nightowlAddress, `${row.label} index NIGHTOWL address does not match its private key`);

    let evm;
    try {
      evm = JSON.parse(await readFile(evmPath, "utf8"));
    } catch {
      throw new Error(`cannot read EVM wallet JSON: ${evmPath}`);
    }
    verifyCheck(typeof evm.privateKey === "string", `${row.label} EVM file has a private key`);
    verifyCheck(/^0x[0-9a-fA-F]{64}$/.test(evm.privateKey), `${row.label} EVM private key has an invalid format`);
    const evmWallet = new Wallet(evm.privateKey);
    verifyCheck(evm.address === evmWallet.address, `${row.label} saved EVM address does not match its private key`);
    verifyCheck(evmWallet.address === row.evmAddress, `${row.label} index EVM address does not match its private key`);
    const evmChainAddress = chainAddressOfEthAddress(evmWallet.address);
    verifyCheck(evmChainAddress === row.evmChainAddress, `${row.label} index EVM chain address does not match its private key`);

    verifyAddUnique(allKeys, nightowl.privateKey, `${row.label} NIGHTOWL private key`);
    verifyAddUnique(allKeys, evm.privateKey.toLowerCase(), `${row.label} EVM private key`);
    verifyAddUnique(nightowlAddresses, nightowlAddress, `${row.label} NIGHTOWL address`);
    verifyAddUnique(evmAddresses, evmWallet.address.toLowerCase(), `${row.label} EVM address`);
    verifyAddUnique(evmChainAddresses, evmChainAddress, `${row.label} EVM chain address`);
  }
  verifyCheck(allKeys.size === rows.length * 2, "index rows must have one unique private key per NIGHTOWL and EVM wallet");

  const foundWalletFiles = new Set([
    ...(await verifyWalletTree(join(outputDir, "nightowl"), listedFiles)),
    ...(await verifyWalletTree(join(outputDir, "evm"), listedFiles)),
  ]);
  verifyCheck(
    foundWalletFiles.size === listedFiles.size && [...listedFiles].every((path) => foundWalletFiles.has(path)),
    "every index wallet file must exist on disk",
  );
  await verifyKeyLeaks(outputDir, allKeys);

  let blocks;
  try {
    const lines = (await readFile(blocksPath, "utf8")).trim().split("\n");
    verifyCheck(lines.length >= 2, "saved chain must include the genesis block and mined blocks");
    verifyCheck(lines.every((line) => line.trim().length > 0), "saved chain file must not contain blank lines");
    blocks = lines.map((line) => parseBlock(JSON.parse(line)));
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("saved chain")) throw error;
    throw new Error(`cannot parse saved chain: ${error instanceof Error ? error.message : error}`);
  }

  const genesis = blocks[0].header;
  verifyCheck(genesis.chainId === "drughub-local-1", `saved chain id must be drughub-local-1, found ${genesis.chainId}`);
  verifyCheck(genesis.difficulty === 2, `saved genesis difficulty must be 2, found ${genesis.difficulty}`);
  const blockHashes = [];
  let totalWork = 0n;
  for (let height = 0; height < blocks.length; height += 1) {
    const block = blocks[height];
    const header = block.header;
    verifyCheck(header.height === height, `block height mismatch at ${height}, found ${header.height}`);
    verifyCheck(header.chainId === genesis.chainId, `block ${height} has chain id ${header.chainId}`);
    const hash = blockHash(header);
    verifyCheck(hashMeetsTarget(hash, header.difficulty), `block ${height} hash does not meet difficulty ${header.difficulty}`);
    if (height === 0) {
      verifyCheck(header.prevHash === "0".repeat(64), "genesis block prevHash must be zero");
    } else {
      verifyCheck(header.prevHash === blockHashes[height - 1], `block ${height} hash does not match its parent`);
    }
    blockHashes.push(hash);
    totalWork += headerWork(header.difficulty);
  }
  const savedHeight = blocks.length - 1;

  let totalTarget = 0n;
  for (const row of rows) {
    if (row.role === "faucet") {
      verifyCheck(row.amountNightowl === "", "faucet row must have an empty amount");
      continue;
    }
    const amount = parseUnits(row.amountNightowl);
    verifyCheck(amount > 0n, `${row.label} amount must be positive`);
    totalTarget += amount * 2n;
  }
  const expectedAllocation = totalTarget + FAUCET_BUFFER;
  const expectedTotalSupply = expectedAllocation + BigInt(savedHeight) * UNIT;

  let savedConfig;
  try {
    savedConfig = JSON.parse(await readFile(chainConfigPath, "utf8"));
  } catch {
    throw new Error("chain.config.json is not valid JSON");
  }
  verifyCheck(savedConfig.chainId === genesis.chainId, "chain.config.json chainId does not match the saved genesis");
  verifyCheck(savedConfig.dataDir === join(outputDir, "chain"), "chain.config.json dataDir does not match the saved chain folder");
  verifyCheck(savedConfig.genesis?.timestamp === genesis.timestamp, "chain.config.json genesis timestamp does not match the saved genesis");
  verifyCheck(savedConfig.genesis?.difficulty === genesis.difficulty, "chain.config.json genesis difficulty does not match the saved genesis");
  verifyCheck(savedConfig.genesis?.blockReward === UNIT.toString(), "chain.config.json block reward must be 1 NIGHTOWL");
  verifyCheck(savedConfig.genesis?.halvingInterval === 0, "chain.config.json halving interval must be 0");
  verifyCheck(
    Array.isArray(savedConfig.genesis?.allocations) &&
      savedConfig.genesis.allocations.length === 1 &&
      savedConfig.genesis.allocations[0]?.address === faucetRow.nightowlAddress &&
      savedConfig.genesis.allocations[0]?.amount === expectedAllocation.toString(),
    "chain.config.json genesis allocation does not match the index and faucet buffer",
  );

  const config = defaultConfig();
  config.chainId = genesis.chainId;
  config.dataDir = join(outputDir, "chain");
  config.genesis = {
    ...config.genesis,
    timestamp: genesis.timestamp,
    difficulty: genesis.difficulty,
    minDifficulty: 1,
    blockTimeMs: 1_000,
    retargetInterval: 1_000_000,
    blockReward: UNIT.toString(),
    halvingInterval: 0,
    allocations: [{ address: faucetRow.nightowlAddress, amount: expectedAllocation.toString() }],
  };
  // The generated chain is uncapped; defaultConfig() may carry a cap.
  delete config.genesis.maxSupply;

  const chain = await Chain.open(config, { log: silentLogger });
  try {
    verifyCheck(chain.height === savedHeight, `reopened chain height ${chain.height} does not match saved blocks ${savedHeight}`);
    verifyCheck(chain.genesisHash === blockHashes[0], "reopened chain genesis hash does not match the saved genesis block");
    verifyCheck(chain.bestHash === blockHashes[savedHeight], "reopened chain best hash does not match the saved tip block");
    verifyCheck(chain.totalWork === totalWork, `reopened chain work ${chain.totalWork} does not match saved work ${totalWork}`);
    // Chain.open already revalidated every block's state root during replay.
    // Check the tip here without replaying the chain once per height.
    verifyCheck(
      chain.stateView.root() === blocks[savedHeight].header.stateRoot,
      `tip state root does not match the saved state at height ${savedHeight}`,
    );
    for (const row of rows) {
      const nightowlBalance = chain.stateView.balance(row.nightowlAddress);
      const evmChainBalance = chain.stateView.balance(row.evmChainAddress);
      if (row.role === "faucet") {
        verifyCheck(
          nightowlBalance === FAUCET_BUFFER + BigInt(savedHeight) * UNIT,
          `faucet row NIGHTOWL balance is ${nightowlBalance}, expected ${FAUCET_BUFFER + BigInt(savedHeight) * UNIT}`,
        );
        verifyCheck(evmChainBalance === 0n, `faucet row EVM chain balance is ${evmChainBalance}, expected 0`);
      } else {
        const expected = parseUnits(row.amountNightowl);
        verifyCheck(nightowlBalance === expected, `${row.label} NIGHTOWL balance is ${nightowlBalance}, expected ${expected}`);
        verifyCheck(evmChainBalance === expected, `${row.label} EVM chain balance is ${evmChainBalance}, expected ${expected}`);
      }
    }
    verifyCheck(
      chain.stateView.totalSupply() === expectedTotalSupply,
      `total supply is ${chain.stateView.totalSupply()}, expected ${expectedTotalSupply}`,
    );
  } finally {
    await chain.close();
  }

  console.log(`verify       ${rel(outputDir)}`);
  console.log(`blocks       ${savedHeight} mined, work ${totalWork}, hashes, links and state roots ok`);
  console.log(`index        ${rows.length} rows, balances and total supply ${formatUnits(expectedTotalSupply)} ok`);
  console.log(`keys         ${allKeys.size} keys match addresses; all keys and addresses unique`);
  console.log(`modes        wallet files 0600 and key folders 0700`);
  console.log(`leaks        no private keys in public files`);
  console.log("verify PASS");
}

async function main() {
  const options = parseOptions(process.argv.slice(2));
  if (options.has("--verify")) {
    for (const flag of ["--batch", "--counts", "--operator-amount", "--user-amount"]) {
      if (options.has(flag)) throw new Error(`${flag} cannot be used with --verify`);
    }
    const verifyDir = options.has("--out")
      ? resolve(options.get("--out"))
      : join(CHAIN_ROOT, "keys", "generated", "drughub");
    await verifyOutput(verifyDir);
    return;
  }
  const outputDirValue = options.get("--out");
  const finalOutputDir = outputDirValue === undefined
    ? join(CHAIN_ROOT, "keys", "generated", "drughub")
    : resolve(outputDirValue);
  const batchValue = options.get("--batch");
  const batchEntries = batchValue === undefined ? BATCH_ENTRIES : Number(batchValue);
  if (!Number.isInteger(batchEntries) || batchEntries < 1) {
    throw new Error("--batch must be a positive integer");
  }
  const operatorAmountValue = options.get("--operator-amount");
  let operatorAmount = OPERATOR_AMOUNT;
  if (operatorAmountValue !== undefined) {
    try {
      operatorAmount = parseUnits(operatorAmountValue);
    } catch {
      throw new Error(`--operator-amount has an invalid NIGHTOWL amount ${operatorAmountValue}`);
    }
  }
  const userAmountValue = options.get("--user-amount");
  let userAmount = OTHER_AMOUNT;
  if (userAmountValue !== undefined) {
    try {
      userAmount = parseUnits(userAmountValue);
    } catch {
      throw new Error(`--user-amount has an invalid NIGHTOWL amount ${userAmountValue}`);
    }
  }
  const countsValue = options.get("--counts");
  let roleCounts = ROLE_COUNTS;
  if (countsValue !== undefined) {
    const values = countsValue.split(",").map(Number);
    if (
      values.length !== ROLE_COUNTS.length ||
      values.some((value) => !Number.isInteger(value) || value < 0) ||
      values[0] < 1
    ) {
      throw new Error(
        "--counts must list non-negative integers for operators,admins,deployment,treasury,users with at least one operator",
      );
    }
    roleCounts = ROLE_COUNTS.map((config, index) => ({ ...config, count: values[index] }));
  }

  if (await exists(join(finalOutputDir, "index.csv")) || await exists(join(finalOutputDir, "nightowl"))) {
    throw new Error(
      `wallet output already exists at ${rel(finalOutputDir)}; choose another --out directory`,
    );
  }

  // Write into a sibling staging directory. Rename it to the final output
  // directory only after filling succeeds, so a failed run leaves no partial
  // wallet files and does not block a later run into the same --out path.
  mkdirSync(dirname(finalOutputDir), { recursive: true, mode: 0o700 });
  const stagingDir = `${finalOutputDir}.staging-${randomBytes(16).toString("hex")}`;
  mkdirSync(stagingDir, { recursive: false, mode: 0o700 });
  const outputDir = stagingDir;
  const finalRel = (path) => {
    if (path === stagingDir || path.startsWith(`${stagingDir}${sep}`)) {
      return rel(join(finalOutputDir, relative(stagingDir, path)));
    }
    return rel(path);
  };

  stagingDirToRemove = stagingDir;

  await trackedWrite(async () => {
    for (const directory of [
      "nightowl/operators",
      "nightowl/admins",
      "nightowl/deployment",
      "nightowl/treasury",
      "nightowl/users",
      "evm/operators",
      "evm/admins",
      "evm/deployment",
      "evm/treasury",
      "evm/users",
      "chain",
    ]) {
      ensureRunning();
      await mkdir(join(outputDir, ...directory.split("/")), { recursive: true, mode: 0o700 });
    }
  });

  // Faucet: one NIGHTOWL wallet and one EVM wallet.
  const faucetNightowl = createWallet("faucet");
  const faucetNightowlFile = join(outputDir, "nightowl", "faucet.json");
  await writeSecret(faucetNightowlFile, faucetNightowl);
  const faucetEvm = createEvmWallet("faucet");
  const faucetEvmFile = join(outputDir, "evm", "faucet.json");
  await writeSecret(faucetEvmFile, faucetEvm);
  const faucet = {
    role: "faucet",
    label: "faucet",
    amount: 0n,
    nightowl: { address: faucetNightowl.address, file: faucetNightowlFile },
    evm: { address: faucetEvm.address, file: faucetEvmFile },
    evmChainAddress: chainAddressOfEthAddress(faucetEvm.address),
  };

  const entries = [];
  for (const config of roleCounts) {
    for (let index = 1; index <= config.count; index += 1) {
      const suffix = String(index).padStart(config.pad, "0");
      const label = `${config.prefix}-${suffix}`;
      const nightowlWallet = createWallet(label);
      const nightowlFile = join(outputDir, "nightowl", config.role, `${label}.json`);
      await writeSecret(nightowlFile, nightowlWallet);
      const evmWallet = createEvmWallet(label);
      const evmFile = join(outputDir, "evm", config.role, `${label}.json`);
      await writeSecret(evmFile, evmWallet);
      entries.push({
        role: config.role,
        label,
        amount: config.role === "operators" ? operatorAmount : config.role === "users" ? userAmount : config.amount,
        nightowl: { address: nightowlWallet.address, file: nightowlFile },
        evm: { address: evmWallet.address, file: evmFile },
        evmChainAddress: chainAddressOfEthAddress(evmWallet.address),
      });
    }
  }

  const operatorEntries = entries.filter((entry) => entry.role === "operators");
  const recipientEntries = entries.filter((entry) => entry.role !== "operators");
  let totalTarget = 0n;
  for (const entry of entries) totalTarget += entry.amount * 2n; // NIGHTOWL + EVM chain address
  const faucetAllocation = totalTarget + FAUCET_BUFFER;

  const chainDataDir = join(outputDir, "chain");
  const config = defaultConfig();
  config.chainId = "drughub-local-1";
  config.dataDir = chainDataDir;
  config.genesis = {
    ...config.genesis,
    timestamp: Date.now() - 3_600_000,
    difficulty: 2,
    minDifficulty: 1,
    blockTimeMs: 1_000,
    retargetInterval: 1_000_000,
    blockReward: UNIT.toString(),
    halvingInterval: 0, // continuous refills: rewards never halve
    allocations: [{ address: faucet.nightowl.address, amount: faucetAllocation.toString() }],
  };
  // The generated chain is uncapped; defaultConfig() may carry a cap.
  delete config.genesis.maxSupply;
  config.p2p = { ...config.p2p, host: "127.0.0.1", port: 0, peers: [] };
  config.rpc = { ...config.rpc, host: "127.0.0.1", port: 0, mineEnabled: false };
  config.mining = { ...config.mining, enabled: false, minerKey: null };
  // Config validation always requires the fork fee wallet, even with fees off.
  config.fees = {
    ...config.fees,
    wallets: { ...config.fees.wallets, nightowl: faucet.nightowl.address },
  };

  const faucetWallet = readWallet(faucetNightowlFile);
  const operatorWallets = operatorEntries.map((entry) => ({
    entry,
    wallet: readWallet(entry.nightowl.file),
  }));

  const chain = await Chain.open(config, { log: silentLogger });
  const mempool = new Mempool(5000);
  let blocksMined = 0;
  let transfers = 0;
  let faucetTransfers = 0;
  let operatorTransfers = 0;
  let refills = 0;
  let finalOperatorTopUps = 0;
  let zeroBalanceWaits = 0;
  let nonzeroTopUps = 0;
  let zeroBalanceWaitMs = 0;
  let maxZeroBalanceWaitMs = 0;
  const pendingNonces = new Map();

  async function waitForRefill(balance) {
    const startedAt = performance.now();
    const waited = await waitForEmptyRefill(balance);
    if (!waited) {
      nonzeroTopUps += 1;
      return;
    }
    const elapsedMs = performance.now() - startedAt;
    zeroBalanceWaits += 1;
    zeroBalanceWaitMs += elapsedMs;
    maxZeroBalanceWaitMs = Math.max(maxZeroBalanceWaitMs, elapsedMs);
  }

  function nonceFor(address) {
    const used = pendingNonces.get(address) ?? 0;
    pendingNonces.set(address, used + 1);
    return chain.stateView.nonce(address) + used;
  }

  function send(fromWallet, to, amount) {
    ensureRunning();
    const tx = createTransaction(
      {
        to,
        amount,
        fee: FEE,
        nonce: nonceFor(fromWallet.address),
        timestamp: Date.now(),
      },
      fromWallet.privateKey,
    );
    mempool.add(tx, chain.stateView);
    transfers += 1;
  }

  async function mineBlock() {
    ensureRunning();
    const miner = new Miner(chain, mempool, faucet.nightowl.address, { log: silentLogger });
    const block = await miner.mineOnce();
    if (!block) throw new Error("mining was interrupted");
    blocksMined += 1;
    pendingNonces.clear();
  }

  let faucetBalance = 0n;
  let supply = 0n;
  try {
    if (process.env.DRUGHUB_GENERATOR_TEST_FAIL_FILL === "1") {
      throw new Error("simulated fill failure");
    }
    // Faucet fills each operator's NIGHTOWL wallet and EVM chain address.
    for (const operator of operatorWallets) {
      send(faucetWallet, operator.entry.nightowl.address, operatorAmount);
      send(faucetWallet, operator.entry.evmChainAddress, operatorAmount);
      faucetTransfers += 2;
    }
    await mineBlock();

    // Operators fill admins, deployment, treasury and users, in batches.
    // Faucet refills an operator before a batch when its balance is too low.
    for (let start = 0; start < recipientEntries.length; start += batchEntries) {
      const batch = recipientEntries.slice(start, start + batchEntries);
      const groups = new Map();
      for (const [offset, entry] of batch.entries()) {
        const operatorIndex = (start + offset) % operatorWallets.length;
        const group = groups.get(operatorIndex) ?? [];
        group.push(entry);
        groups.set(operatorIndex, group);
      }

      let refilled = 0;
      for (const [operatorIndex, group] of groups) {
        const operator = operatorWallets[operatorIndex];
        const need = group.reduce((sum, entry) => sum + (entry.amount + FEE) * 2n, 0n);
        const balance = chain.stateView.balance(operator.wallet.address);
        if (balance < need) {
          const target = operatorAmount > need ? operatorAmount : need;
          const topUp = target - balance;
          await waitForRefill(balance);
          send(faucetWallet, operator.wallet.address, topUp);
          faucetTransfers += 1;
          refills += 1;
          refilled += 1;
        }
      }
      if (refilled > 0) await mineBlock();

      for (const [operatorIndex, group] of groups) {
        const operator = operatorWallets[operatorIndex];
        for (const entry of group) {
          send(operator.wallet, entry.nightowl.address, entry.amount);
          send(operator.wallet, entry.evmChainAddress, entry.amount);
          operatorTransfers += 2;
        }
      }
      await mineBlock();

      const first = String(start + 1).padStart(3, "0");
      const last = String(start + batch.length).padStart(3, "0");
      console.log(
        `batch ${first}-${last}: ${batch.length} wallet pairs filled in block ${chain.height}` +
          (refilled > 0 ? ` (${refilled} operator refills)` : ""),
      );
    }

    // Leave each operator wallet at its full target.
    // The faucet holds the small remainder of the operator allocation after the
    // batches, so these final top-ups use that remainder.
    for (const operator of operatorWallets) {
      const balance = chain.stateView.balance(operator.wallet.address);
      if (balance < operatorAmount) {
        await waitForRefill(balance);
        send(faucetWallet, operator.wallet.address, operatorAmount - balance);
        faucetTransfers += 1;
        finalOperatorTopUps += 1;
      }
    }
    if (finalOperatorTopUps > 0) await mineBlock();

    // Verify every NIGHTOWL address and EVM chain address holds its target.
    const short = [];
    for (const entry of entries) {
      const nightowlBalance = chain.stateView.balance(entry.nightowl.address);
      const evmBalance = chain.stateView.balance(entry.evmChainAddress);
      if (nightowlBalance !== entry.amount) {
        short.push(`${entry.label} nightowl ${formatUnits(nightowlBalance)}`);
      }
      if (evmBalance !== entry.amount) {
        short.push(`${entry.label} evm ${formatUnits(evmBalance)}`);
      }
    }
    if (short.length > 0) {
      throw new Error(`not filled: ${short.slice(0, 10).join("; ")}`);
    }
    faucetBalance = chain.stateView.balance(faucet.nightowl.address);
    supply = chain.stateView.totalSupply();
  } finally {
    await chain.close();
  }

  // Write index.csv: one row per wallet pair, then the faucet row.
  const lines = [
    "role,label,nightowl_address,nightowl_file,evm_address,evm_file,evm_chain_address,amount_nightowl",
  ];
  for (const entry of [...entries, faucet]) {
    lines.push(
      [
        entry.role,
        entry.label,
        entry.nightowl.address,
        finalRel(entry.nightowl.file),
        entry.evm.address,
        finalRel(entry.evm.file),
        entry.evmChainAddress,
        entry.role === "faucet" ? "" : formatUnits(entry.amount),
      ]
        .map(csvCell)
        .join(","),
    );
  }
  const indexPath = join(outputDir, "index.csv");
  await writePublic(indexPath, `${lines.join("\n")}\n`);

  const chainConfigPath = join(outputDir, "chain.config.json");
  const savedConfig = {
    chainId: config.chainId,
    dataDir: join(finalOutputDir, "chain"),
    genesis: config.genesis,
    p2p: config.p2p,
    rpc: config.rpc,
    evm: config.evm,
    mining: config.mining,
    mempool: config.mempool,
    fees: {
      enabled: config.fees.enabled,
      wallets: config.fees.wallets,
      burnAddresses: config.fees.burnAddresses,
      dir: config.fees.dir,
    },
  };
  await writePublic(chainConfigPath, `${JSON.stringify(savedConfig, null, 2)}\n`);

  const counts = Object.fromEntries(roleCounts.map((config) => [config.role, config.count]));
  const summary = {
    generatedAt: new Date().toISOString(),
    outputDir: finalRel(outputDir),
    network: "local-chain",
    counts: {
      ...counts,
      total: entries.length,
      walletPairs: entries.length,
      faucetWallets: 1,
      nightowlWallets: entries.length + 1,
      evmWallets: entries.length + 1,
    },
    formats: ["nightowl", "evm"],
    amounts: {
      operator: formatUnits(operatorAmount),
      admin: formatUnits(OTHER_AMOUNT),
      deployment: formatUnits(OTHER_AMOUNT),
      treasury: formatUnits(OTHER_AMOUNT),
      user: formatUnits(userAmount),
    },
    fill: {
      method: "local chain genesis allocation to faucet, then faucet and operator transfers",
      chainId: config.chainId,
      chainDataDir: finalRel(chainDataDir),
      chainConfig: finalRel(chainConfigPath),
      batchEntries,
      halvingInterval: config.genesis.halvingInterval,
      fee: "0.01 NIGHTOWL",
      refillDelaySeconds: REFILL_DELAY_SECONDS,
      refillTimerMs: REFILL_TIMER_MS,
      realRefillWaitSeconds: REFILL_TIMER_MS / 1000,
      zeroBalanceWaits,
      nonzeroTopUps,
      zeroBalanceWaitMs,
      maxZeroBalanceWaitMs,
      faucetAllocation: formatUnits(faucetAllocation),
      faucetWallet: finalRel(faucet.nightowl.file),
      faucetEvmWallet: finalRel(faucet.evm.file),
      filledNighowlWallets: entries.length,
      filledEvmChainAddresses: entries.length,
      faucetTransfers,
      operatorTransfers,
      operatorRefills: refills,
      finalOperatorTopUps,
      transfers,
      blocksMined,
      totalSupply: formatUnits(supply),
      faucetBalance: formatUnits(faucetBalance),
      faucetBalanceUnits: faucetBalance.toString(),
    },
  };

  const summaryPath = join(outputDir, "summary.json");
  await writePublic(summaryPath, `${JSON.stringify(summary, null, 2)}\n`);

  ensureRunning();
  await rename(stagingDir, finalOutputDir);
  stagingDirToRemove = null;

  console.log("");
  console.log(`output       ${finalRel(outputDir)}`);
  console.log(`index        ${finalRel(indexPath)} (${entries.length + 1} rows)`);
  console.log(`summary      ${finalRel(summaryPath)}`);
  console.log(`chain config ${finalRel(chainConfigPath)}`);
  console.log(`counts       operators ${counts.operators}, admins ${counts.admins}, deployment ${counts.deployment}, treasury ${counts.treasury}, users ${counts.users}`);
  console.log(`faucet       ${faucet.nightowl.address} / ${faucet.evm.address}`);
  for (const entry of entries.filter((item) => item.role !== "users")) {
    console.log(
      `${entry.role.padEnd(10)} ${entry.label.padEnd(12)} ${entry.nightowl.address} / ${entry.evm.address} / chain ${entry.evmChainAddress} = ${formatUnits(entry.amount)} NIGHTOWL each`,
    );
  }
  console.log(`users        ${counts.users} wallets in ${finalRel(indexPath)} (all ${formatUnits(userAmount)} NIGHTOWL each)`);
  console.log(`blocks       ${blocksMined} mined, ${refills} operator refills, ${transfers} transfers`);
  console.log(`faucet left  ${formatUnits(faucetBalance)} NIGHTOWL`);
}

main()
  .catch(async (error) => {
    if (stopSignal !== null) return;
    if (stagingDirToRemove !== null) {
      await waitForActiveWrites();
      await rm(stagingDirToRemove, { recursive: true, force: true });
    }
    console.error(error && error.message ? error.message : error);
    process.exit(1);
  })
  .finally(() => resolveMainDone());
