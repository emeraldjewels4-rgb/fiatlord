#!/usr/bin/env node
// Fund the five native liquidity addresses from five genesis wallets.
//
// Dry-run is the default and never contacts a node. Broadcast needs a writable
// node and two explicit guards: CONFIRM_FUNDING=1 and a new --record path. The
// script refuses a public read-only API, refuses target addresses that already
// hold NIGHTOWL, checks source balances, signs one transfer per source wallet,
// waits for confirmation and verifies the final balances. It never writes a
// private key to output or to the record.
//
// Run:
//   node scripts/fund-liquidity-wallets.mjs
//   CONFIRM_FUNDING=1 node scripts/fund-liquidity-wallets.mjs \
//     --broadcast --record <new-path> --node http://127.0.0.1:8545
//   node scripts/fund-liquidity-wallets.mjs --verify \
//     --node https://loveriver.93-127-143-110.sslip.io/explorer

import { existsSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.ts";
import { isValidAddress } from "../src/crypto.ts";
import {
  configuredFeeWalletFor,
  feeUnits,
  NIGHTOWL_FEE_ACTIVATION_HEIGHT,
} from "../src/fees.ts";
import { nightowlForkHeight, sendFeeAt } from "../src/nightowl-fork.ts";
import { createTransaction } from "../src/tx.ts";
import { DECIMALS, formatAmount, parseAmount } from "../src/units.ts";
import { readWallet } from "../src/wallet.ts";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const CHAIN_ROOT = resolve(SCRIPT_DIR, "..");
const DEFAULT_CONFIG = join(CHAIN_ROOT, "chain.config.json");
const DEFAULT_SOURCE_WALLET_DIR = join(CHAIN_ROOT, "keys", "generated", "users");
const DEFAULT_LIQUIDITY_WALLETS = join(
  CHAIN_ROOT,
  "keys",
  "generated",
  "drughub-9999",
  "liquidity-wallets.json",
);
const DEFAULT_AMOUNT = "999999999";
const WALLET_COUNT = 5;
const RECORD_SCHEMA = "fiatlord.native-liquidity-funding.record.v1";
const READ_ONLY_MARKER = "public explorer API is read-only";

const USAGE = `Usage:
  node scripts/fund-liquidity-wallets.mjs [options]

Modes:
  --dry-run                   Validate the files and print the plan (default)
  --broadcast                 Send five native transfers; requires a writable node
  --verify                    Read and check the five live balances only

Options:
  --node <url>                Node API base URL (default: CHAIN_RPC_URL or
                              http://127.0.0.1:8545). For --verify this may be
                              the public read-only explorer URL.
  --config <path>             Chain config (default: chain/chain.config.json)
  --source-wallet-dir <dir>   Five wallet files wallet-00001.json ..
                              wallet-00005.json (default: keys/generated/users)
  --liquidity-wallets <path>  Public list with five nightowlAddress entries
                              (default: keys/generated/drughub-9999/liquidity-wallets.json)
  --amount <decimal>          NIGHTOWL per liquidity address (default: ${DEFAULT_AMOUNT})
  --record <path>             New JSON record path (required for --broadcast)
  --wait <seconds>            Confirmation wait after broadcast (default: 120)
  --poll <ms>                 Balance poll interval (default: 1000)
  --help                      Show this text

Guards:
  --broadcast needs CONFIRM_FUNDING=1, a new --record path, a writable node,
  five distinct genesis source wallets, five zero-balance liquidity addresses,
  enough source balance, and a valid chain id. It verifies each final balance
  and the source debits before it reports success. The public explorer API is
  read-only: use it only with --verify; point --node at a writable node for
  --broadcast.`;

function fail(message) {
  throw new Error(message);
}

function safeErrorMessage(error) {
  const text = error && typeof error === "object" && error.message ? String(error.message) : String(error);
  return text.replace(/https?:\/\/[^\s)"']+/g, "<node>");
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function resolveExisting(raw, fallback) {
  const value = raw === undefined || raw === null ? fallback : String(raw);
  const candidates = isAbsolute(value)
    ? [value]
    : [resolve(process.cwd(), value), resolve(CHAIN_ROOT, value)];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return candidates[0];
}

function resolveOutput(raw) {
  const value = String(raw);
  return isAbsolute(value) ? value : resolve(process.cwd(), value);
}

function parsePositiveInteger(raw, flag, minimum = 1) {
  const text = String(raw);
  if (!/^\d+$/.test(text)) fail(`${flag} must be a whole number`);
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < minimum) {
    fail(`${flag} must be at least ${minimum}`);
  }
  return value;
}

export function parseArgs(argv = process.argv.slice(2), env = process.env) {
  const options = {
    mode: "dry-run",
    node: env.CHAIN_RPC_URL && env.CHAIN_RPC_URL.trim() !== ""
      ? env.CHAIN_RPC_URL.trim()
      : "http://127.0.0.1:8545",
    config: DEFAULT_CONFIG,
    sourceWalletDir: DEFAULT_SOURCE_WALLET_DIR,
    liquidityWallets: DEFAULT_LIQUIDITY_WALLETS,
    amountText: DEFAULT_AMOUNT,
    amount: parseAmount(DEFAULT_AMOUNT),
    record: null,
    waitSeconds: 120,
    pollMs: 1000,
    help: false,
  };
  const selectedModes = [];
  const seen = new Set();
  const valueFlags = new Set([
    "--node",
    "--config",
    "--source-wallet-dir",
    "--liquidity-wallets",
    "--amount",
    "--record",
    "--wait",
    "--poll",
  ]);
  const flagMap = new Map([
    ["--node", "node"],
    ["--config", "config"],
    ["--source-wallet-dir", "sourceWalletDir"],
    ["--liquidity-wallets", "liquidityWallets"],
    ["--amount", "amountText"],
    ["--record", "record"],
    ["--wait", "waitSeconds"],
    ["--poll", "pollMs"],
  ]);

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "-h" || arg === "--help") {
      options.help = true;
      continue;
    }
    if (arg === "--dry-run") {
      selectedModes.push("dry-run");
      continue;
    }
    if (arg === "--broadcast") {
      selectedModes.push("broadcast");
      continue;
    }
    if (arg === "--verify") {
      selectedModes.push("verify");
      continue;
    }
    if (!valueFlags.has(arg)) {
      if (arg.startsWith("--")) fail(`unknown option ${arg}`);
      fail(`unexpected argument ${arg}`);
    }
    if (seen.has(arg)) fail(`duplicate option ${arg}`);
    seen.add(arg);
    const value = argv[index + 1];
    if (value === undefined || value === "") fail(`${arg} needs a value`);
    index += 1;
    const key = flagMap.get(arg);
    if (key === "waitSeconds") options.waitSeconds = parsePositiveInteger(value, arg, 1);
    else if (key === "pollMs") options.pollMs = parsePositiveInteger(value, arg, 1);
    else if (key === "amountText") {
      options.amountText = value.trim();
      try {
        options.amount = parseAmount(options.amountText);
      } catch {
        fail("--amount must be a positive NIGHTOWL decimal with at most 8 decimals");
      }
      if (options.amount <= 0n) fail("--amount must be positive");
    } else if (key === "record") options.record = value;
    else options[key] = value;
  }

  if (options.help) return options;
  if (new Set(selectedModes).size > 1 || selectedModes.length > 1) {
    fail("use only one of --dry-run, --broadcast or --verify");
  }
  options.mode = selectedModes[0] ?? "dry-run";
  if (!/^https?:\/\//i.test(options.node)) fail("--node must use http or https");
  try {
    new URL(options.node);
  } catch {
    fail("--node is not a valid URL");
  }
  options.node = options.node.replace(/\/+$/, "");
  options.config = resolveExisting(options.config);
  options.sourceWalletDir = resolveExisting(options.sourceWalletDir);
  options.liquidityWallets = resolveExisting(options.liquidityWallets);
  if (options.mode === "broadcast" && !options.record) {
    fail("--broadcast needs a new --record <path>");
  }
  if (options.mode !== "broadcast" && options.record) {
    fail("--record is only valid with --broadcast");
  }
  return options;
}

export async function loadLiquidityTargets(filePath) {
  let data;
  try {
    data = JSON.parse(await readFile(filePath, "utf8"));
  } catch {
    fail(`cannot read liquidity wallet list ${filePath}`);
  }
  if (!data || typeof data !== "object" || !Array.isArray(data.wallets)) {
    fail("liquidity wallet list must have a wallets array");
  }
  if (data.wallets.length !== WALLET_COUNT) {
    fail(`liquidity wallet list must contain exactly ${WALLET_COUNT} wallets`);
  }
  const targets = [];
  const seen = new Set();
  for (const [index, entry] of data.wallets.entries()) {
    const address = entry && typeof entry === "object" ? entry.nightowlAddress : null;
    if (!isValidAddress(address)) {
      fail(`liquidity wallet ${index + 1} has no valid nightowlAddress`);
    }
    if (seen.has(address)) fail(`liquidity wallet ${index + 1} repeats an address`);
    seen.add(address);
    targets.push({
      label: typeof entry.label === "string" && entry.label.trim() !== ""
        ? entry.label.trim()
        : `liquidity-${String(index + 1).padStart(2, "0")}`,
      address,
    });
  }
  return targets;
}

function allocationSet(config) {
  return new Set((config.genesis.allocations ?? []).map((entry) => entry.address));
}

export async function loadSourceWallets(directory, config) {
  const allocations = allocationSet(config);
  const sources = [];
  for (let index = 1; index <= WALLET_COUNT; index += 1) {
    const fileName = `wallet-${String(index).padStart(5, "0")}.json`;
    const filePath = join(directory, fileName);
    let info;
    try {
      info = await stat(filePath);
    } catch {
      fail(`missing source wallet ${fileName} in ${directory}`);
    }
    if (!info.isFile()) fail(`source wallet ${fileName} is not a file`);
    if ((info.mode & 0o077) !== 0) {
      fail(`source wallet ${fileName} must be mode 600 (not readable by group or others)`);
    }
    let wallet;
    try {
      wallet = readWallet(filePath);
    } catch {
      fail(`source wallet ${fileName} is invalid`);
    }
    if (!allocations.has(wallet.address)) {
      fail(`source wallet ${fileName} is not a genesis allocation`);
    }
    sources.push({
      label: wallet.label?.trim() || fileName.replace(/\.json$/, ""),
      fileName,
      filePath,
      address: wallet.address,
      privateKey: wallet.privateKey,
    });
  }
  const addresses = new Set(sources.map((source) => source.address));
  if (addresses.size !== sources.length) fail("source wallets must have distinct addresses");
  return sources;
}

function computeFee(config, height) {
  if (!Number.isInteger(height) || height < 0) fail("node status height is not valid");
  const nextHeight = height + 1;
  const forkActive = nextHeight >= nightowlForkHeight();
  const fee = sendFeeAt(nextHeight);
  let surcharge = 0n;
  if (!forkActive && config.fees.enabled && nextHeight >= NIGHTOWL_FEE_ACTIVATION_HEIGHT) {
    surcharge = feeUnits(DECIMALS);
    if (!configuredFeeWalletFor(config.fees, "nightowl")) {
      fail("fees are enabled but fees.wallets.nightowl is not configured");
    }
  }
  return { nextHeight, forkActive, fee, surcharge };
}

async function request(node, path, { method = "GET", body, timeoutMs = 15000 } = {}) {
  let response;
  try {
    response = await fetch(`${node}${path}`, {
      method,
      headers: {
        accept: "application/json",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    fail(`cannot reach node: ${safeErrorMessage(error)}`);
  }
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // Callers decide whether a non-JSON response means a read-only proxy.
  }
  return { response, text, json };
}

async function getStatus(node) {
  const result = await request(node, "/api/status");
  if (!result.response.ok || !result.json || typeof result.json !== "object") {
    fail("node status endpoint did not return JSON");
  }
  const status = result.json;
  if (typeof status.chainId !== "string" || !Number.isInteger(status.height) || status.height < 0) {
    fail("node status is missing chainId or height");
  }
  return status;
}

async function getAccount(node, address) {
  const result = await request(node, `/api/account/${encodeURIComponent(address)}`);
  if (!result.response.ok || !result.json || typeof result.json !== "object") {
    fail(`cannot read account ${address}`);
  }
  const account = result.json;
  if (typeof account.balance !== "string" || !/^\d+$/.test(account.balance)) {
    fail(`account ${address} has no valid balance`);
  }
  if (!Number.isInteger(account.nonce) || account.nonce < 0) {
    fail(`account ${address} has no valid nonce`);
  }
  return { balance: BigInt(account.balance), nonce: account.nonce };
}

async function probeWritable(node) {
  const result = await request(node, "/api/tx", {
    method: "POST",
    body: {},
    timeoutMs: 15000,
  });
  const type = result.response.headers.get("content-type") ?? "";
  if (
    result.response.status >= 400 &&
    result.response.status < 500 &&
    result.json !== null &&
    type.includes("application/json")
  ) {
    return;
  }
  fail(
    `node API does not accept writes (${READ_ONLY_MARKER}); use a writable node with --node`,
  );
}

function assertNoOverlap(sources, targets) {
  const sourceAddresses = new Set(sources.map((source) => source.address));
  for (const target of targets) {
    if (sourceAddresses.has(target.address)) {
      fail(`liquidity address ${target.address} is also a source wallet`);
    }
  }
}

async function writeRecord(recordPath, record) {
  await mkdir(dirname(recordPath), { recursive: true });
  await writeFile(recordPath, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o644 });
}

function printDryRun({ config, options, targets, sources }) {
  console.log("Liquidity funding plan (dry run; no transaction sent)");
  console.log(`chain        ${config.chainId}`);
  console.log(`node         not contacted; live balances are checked with --broadcast`);
  console.log(`amount       ${formatAmount(options.amount)} NIGHTOWL per liquidity address`);
  console.log(`targets      ${targets.length}`);
  for (const target of targets) {
    console.log(`  ${target.label} ${target.address}`);
  }
  console.log(`sources      ${sources.length} genesis wallets`);
  for (const source of sources) {
    console.log(`  ${source.label} ${source.address}`);
  }
  console.log(`guards       --broadcast, CONFIRM_FUNDING=1 and a new --record path`);
  console.log("ready        files checked; live balances were not checked");
}

async function verifyBalances({ config, options, targets }) {
  const status = await getStatus(options.node);
  if (status.chainId !== config.chainId) {
    fail(`node chain id ${status.chainId} does not match config chain id ${config.chainId}`);
  }
  let failed = 0;
  console.log(`Liquidity balance check on ${status.chainId}`);
  for (const target of targets) {
    const account = await getAccount(options.node, target.address);
    const ok = account.balance === options.amount;
    if (!ok) failed += 1;
    console.log(
      `${ok ? "PASS" : "FAIL"}  ${target.label} ${target.address} ` +
        `balance=${formatAmount(account.balance)} expected=${formatAmount(options.amount)}`,
    );
  }
  if (failed > 0) {
    fail(`${failed} liquidity balance check(s) failed`);
  }
  console.log(`PASS  all ${targets.length} liquidity addresses hold ${formatAmount(options.amount)} NIGHTOWL`);
}

async function broadcastFunding({ config, options, targets, env }) {
  if (String(env.CONFIRM_FUNDING ?? "").trim() !== "1") {
    fail("CONFIRM_FUNDING must be set to 1 before liquidity wallets can be funded");
  }
  if (!options.record) fail("--broadcast needs a new --record <path>");
  const recordPath = resolveOutput(options.record);
  if (existsSync(recordPath)) {
    fail("record path already exists; choose a new --record path");
  }

  const sources = await loadSourceWallets(options.sourceWalletDir, config);
  assertNoOverlap(sources, targets);

  const status = await getStatus(options.node);
  if (status.chainId !== config.chainId) {
    fail(`node chain id ${status.chainId} does not match config chain id ${config.chainId}`);
  }
  const feeInfo = computeFee(config, status.height);
  const totalDebit = options.amount + feeInfo.fee + feeInfo.surcharge;
  const blockers = [];

  const targetAccounts = [];
  for (const target of targets) {
    const account = await getAccount(options.node, target.address);
    if (account.balance !== 0n) {
      blockers.push(`${target.label} already has ${formatAmount(account.balance)} NIGHTOWL`);
    }
    targetAccounts.push(account);
  }
  const sourceAccounts = [];
  for (const source of sources) {
    const account = await getAccount(options.node, source.address);
    if (account.balance < totalDebit) {
      blockers.push(
        `${source.label} has ${formatAmount(account.balance)} NIGHTOWL; ` +
          `needs ${formatAmount(totalDebit)} for amount and fees`,
      );
    }
    sourceAccounts.push(account);
  }
  if (blockers.length > 0) fail(`cannot broadcast: ${blockers.join("; ")}`);

  await probeWritable(options.node);

  const record = {
    schema: RECORD_SCHEMA,
    mode: "broadcast",
    status: "started",
    broadcasted: false,
    chainId: config.chainId,
    amountNightowl: formatAmount(options.amount),
    amountUnits: options.amount.toString(),
    feeNightowl: formatAmount(feeInfo.fee),
    feeUnits: feeInfo.fee.toString(),
    surchargeNightowl: formatAmount(feeInfo.surcharge),
    surchargeUnits: feeInfo.surcharge.toString(),
    nextHeight: feeInfo.nextHeight,
    forkActive: feeInfo.forkActive,
    transfers: sources.map((source, index) => ({
      label: source.label,
      from: source.address,
      to: targets[index].address,
      targetLabel: targets[index].label,
      amountNightowl: formatAmount(options.amount),
      amountUnits: options.amount.toString(),
      nonce: sourceAccounts[index].nonce,
      txHash: null,
      status: "planned",
      balanceBeforeNightowl: formatAmount(sourceAccounts[index].balance),
      targetBalanceBeforeNightowl: formatAmount(targetAccounts[index].balance),
    })),
    balances: null,
  };
  await writeRecord(recordPath, record);
  console.log(`Liquidity funding starting on ${config.chainId}; record=${recordPath}`);
  console.log(
    `amount=${formatAmount(options.amount)} NIGHTOWL per address; ` +
      `fee=${formatAmount(feeInfo.fee)}; surcharge=${formatAmount(feeInfo.surcharge)}`,
  );

  let accepted = 0;
  let finalTargets = [];
  let finalSources = [];
  try {
    for (const [index, source] of sources.entries()) {
      const target = targets[index];
      const tx = createTransaction(
        {
          to: target.address,
          amount: options.amount,
          fee: feeInfo.fee,
          nonce: sourceAccounts[index].nonce,
          timestamp: Date.now(),
        },
        source.privateKey,
      );
      const result = await request(options.node, "/api/tx", { method: "POST", body: tx });
      if (
        (result.response.status !== 200 && result.response.status !== 201 && result.response.status !== 202) ||
        !result.json ||
        result.json.accepted !== true ||
        typeof result.json.hash !== "string"
      ) {
        fail(`node refused the transfer from ${source.label}`);
      }
      record.transfers[index].txHash = result.json.hash;
      record.transfers[index].status = "accepted";
      accepted += 1;
      await writeRecord(recordPath, record);
      console.log(`accepted ${source.label} -> ${target.label} ${result.json.hash}`);
    }

    const deadline = Date.now() + options.waitSeconds * 1000;
    let confirmed = false;
    let lastError = null;
    while (Date.now() < deadline) {
      try {
        finalTargets = [];
        for (const target of targets) {
          finalTargets.push(await getAccount(options.node, target.address));
        }
        finalSources = [];
        for (const source of sources) {
          finalSources.push(await getAccount(options.node, source.address));
        }
        const targetsReady = finalTargets.every((account) => account.balance === options.amount);
        const noncesReady = finalSources.every(
          (account, index) => account.nonce >= sourceAccounts[index].nonce + 1,
        );
        if (targetsReady && noncesReady) {
          confirmed = true;
          break;
        }
      } catch (error) {
        lastError = error;
      }
      await sleep(options.pollMs);
    }
    if (!confirmed) {
      const detail = lastError ? `: ${safeErrorMessage(lastError)}` : "";
      fail(`transfers were accepted but did not confirm within ${options.waitSeconds}s${detail}`);
    }

    for (const [index, target] of targets.entries()) {
      if (finalTargets[index].balance !== options.amount) {
        fail(`${target.label} final balance does not match the requested amount`);
      }
      const expectedSource = sourceAccounts[index].balance - totalDebit;
      if (finalSources[index].balance !== expectedSource) {
        fail(`${sources[index].label} final balance does not match amount plus fees`);
      }
      record.transfers[index].status = "confirmed";
    }
    record.balances = targets.map((target, index) => ({
      label: target.label,
      address: target.address,
      balanceNightowl: formatAmount(finalTargets[index].balance),
      balanceUnits: finalTargets[index].balance.toString(),
    }));
    record.status = "confirmed";
    record.broadcasted = true;
    await writeRecord(recordPath, record);
  } catch (error) {
    if (accepted > 0) {
      record.status = "partial";
      record.error = safeErrorMessage(error);
      await writeRecord(recordPath, record);
    }
    throw error;
  }

  console.log(`Liquidity funding confirmed on ${config.chainId}`);
  for (const [index, target] of targets.entries()) {
    console.log(
      `  ${target.label} ${target.address} ${formatAmount(finalTargets[index].balance)} NIGHTOWL`,
    );
  }
  console.log(`record ${recordPath}`);
  return record;
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const options = parseArgs(argv, env);
  if (options.help) {
    console.log(USAGE);
    return null;
  }
  if (options.mode === "verify") {
    const config = loadConfig(options.config);
    const targets = await loadLiquidityTargets(options.liquidityWallets);
    return verifyBalances({ config, options, targets });
  }
  const config = loadConfig(options.config);
  const targets = await loadLiquidityTargets(options.liquidityWallets);
  if (options.mode === "dry-run") {
    const sources = await loadSourceWallets(options.sourceWalletDir, config);
    assertNoOverlap(sources, targets);
    printDryRun({ config, options, targets, sources });
    return { mode: "dry-run", config, targets, sources };
  }
  return broadcastFunding({ config, options, targets, env });
}

const invokedDirectly =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  main()
    .then(() => {
      process.exitCode = 0;
    })
    .catch((error) => {
      console.error(`error: ${safeErrorMessage(error)}`);
      process.exitCode = 1;
    });
}
