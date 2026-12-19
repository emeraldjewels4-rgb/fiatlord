// Generate the Drughub NIGHTOWL + EVM wallet set and fund it on a local chain.
//
//   node scripts/generate-drughub-wallets.mjs [--out <dir>] [--batch <entries>] [--counts <operators,admins,deployment,treasury,users>] [--operator-amount <NIGHTOWL>]
//
// Wallets stay under chain/keys/generated/drughub (ignored by git) with mode
// 0600. Private keys are never printed. A faucet wallet is allocated at
// genesis, sends 99,999,999,999 NIGHTOWL to each operator wallet and each
// operator EVM chain address, then refills operators as they send
// 9,999,999,999 NIGHTOWL to every admin, deployment, treasury and user wallet
// and EVM chain address. Refills are constant and continuous: block rewards
// never halve. An empty wallet requests a 0.00001 second wait; Node's timer
// floor makes the real wait 1 ms before it is topped up to its maximum amount.

import { rmSync } from "node:fs";
import { chmod, mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { Wallet } from "ethers";
import { Chain } from "../src/chain.ts";
import { defaultConfig } from "../src/config.ts";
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

const OPERATOR_AMOUNT = 99_999_999_999n * UNIT;
const OTHER_AMOUNT = 9_999_999_999n * UNIT;

const ROLE_COUNTS = [
  { role: "operators", prefix: "operator", count: 6, amount: OPERATOR_AMOUNT, pad: 2 },
  { role: "admins", prefix: "admin", count: 6, amount: OTHER_AMOUNT, pad: 2 },
  { role: "deployment", prefix: "deployment", count: 6, amount: OTHER_AMOUNT, pad: 2 },
  { role: "treasury", prefix: "treasury", count: 6, amount: OTHER_AMOUNT, pad: 2 },
  { role: "users", prefix: "user", count: 666, amount: OTHER_AMOUNT, pad: 5 },
];

let stagingDirToRemove = null;
let stopSignal = null;

for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]]) {
  process.on(signal, () => {
    if (stopSignal !== null) return;
    stopSignal = signal;
    if (stagingDirToRemove !== null) {
      rmSync(stagingDirToRemove, { recursive: true, force: true });
      stagingDirToRemove = null;
    }
    process.exit(code);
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
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await chmod(path, 0o600);
}

async function writePublic(path, text) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text, { mode: 0o644 });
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
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`${token} requires ${OPTION_REQUIREMENTS.get(token)}`);
    }
    options.set(token, value);
    index += 1;
  }
  return options;
}

async function main() {
  const options = parseOptions(process.argv.slice(2));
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
  const stagingDir = `${finalOutputDir}.staging-${process.pid}-${Date.now()}`;
  const outputDir = stagingDir;
  const finalRel = (path) => {
    if (path === stagingDir || path.startsWith(`${stagingDir}${sep}`)) {
      return rel(join(finalOutputDir, relative(stagingDir, path)));
    }
    return rel(path);
  };

  stagingDirToRemove = stagingDir;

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
    await mkdir(join(outputDir, ...directory.split("/")), { recursive: true, mode: 0o700 });
  }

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
        amount: config.role === "operators" ? operatorAmount : config.amount,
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
  config.p2p = { ...config.p2p, host: "127.0.0.1", port: 0, peers: [] };
  config.rpc = { ...config.rpc, host: "127.0.0.1", port: 0, mineEnabled: false };
  config.mining = { ...config.mining, enabled: false, minerKey: null };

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
        const need = BigInt(group.length * 2) * (OTHER_AMOUNT + FEE);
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
          send(operator.wallet, entry.nightowl.address, OTHER_AMOUNT);
          send(operator.wallet, entry.evmChainAddress, OTHER_AMOUNT);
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

    // Leave each operator wallet at its full 99,999,999,999 NIGHTOWL target.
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

  // Write index.csv: 690 wallet pairs, then the faucet row.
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
      user: formatUnits(OTHER_AMOUNT),
    },
    fill: {
      method: "local chain genesis allocation to faucet, then faucet and operator transfers",
      chainId: config.chainId,
      chainDataDir: finalRel(chainDataDir),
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

  await rename(stagingDir, finalOutputDir);
  stagingDirToRemove = null;

  console.log("");
  console.log(`output       ${finalRel(outputDir)}`);
  console.log(`index        ${finalRel(indexPath)} (${entries.length + 1} rows)`);
  console.log(`summary      ${finalRel(summaryPath)}`);
  console.log(`counts       operators ${counts.operators}, admins ${counts.admins}, deployment ${counts.deployment}, treasury ${counts.treasury}, users ${counts.users}`);
  console.log(`faucet       ${faucet.nightowl.address} / ${faucet.evm.address}`);
  for (const entry of entries.filter((item) => item.role !== "users")) {
    console.log(
      `${entry.role.padEnd(10)} ${entry.label.padEnd(12)} ${entry.nightowl.address} / ${entry.evm.address} / chain ${entry.evmChainAddress} = ${formatUnits(entry.amount)} NIGHTOWL each`,
    );
  }
  console.log(`users        ${counts.users} wallets in ${finalRel(indexPath)} (all ${formatUnits(OTHER_AMOUNT)} NIGHTOWL each)`);
  console.log(`blocks       ${blocksMined} mined, ${refills} operator refills, ${transfers} transfers`);
  console.log(`faucet left  ${formatUnits(faucetBalance)} NIGHTOWL`);
}

main().catch(async (error) => {
  if (stagingDirToRemove !== null) {
    await rm(stagingDirToRemove, { recursive: true, force: true });
  }
  console.error(error && error.message ? error.message : error);
  process.exit(1);
});
