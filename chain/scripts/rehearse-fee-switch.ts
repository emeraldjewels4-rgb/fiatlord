/**
 * Fee-switch rehearsal on throwaway test chains.
 *
 * Production reaches block 172,800 after about 30 days of mining, so this
 * rehearsal lowers only the fork height with the test seam and uses tiny
 * difficulty and temporary data. It never reads or writes
 * `chain/chain.config.json`.
 *
 * Run from chain/: `node scripts/rehearse-fee-switch.ts`
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { blockRewardAt } from "../src/block.ts";
import { Chain } from "../src/chain.ts";
import { defaultConfig, loadConfig, validateConfig } from "../src/config.ts";
import type { ChainConfig } from "../src/config.ts";
import { generateKeyPair } from "../src/crypto.ts";
import { ChainError } from "../src/errors.ts";
import { createFeeWallet, feeWalletPath } from "../src/fee-wallet.ts";
import { silentLogger } from "../src/log.ts";
import {
  NIGHTOWL_BLOCK_VERSION,
  NIGHTOWL_FORK_HEIGHT,
  NIGHTOWL_MINIMUM_FEE,
  NIGHTOWL_MINER_BPS,
  NIGHTOWL_TREASURY_BPS,
  blockVersionAt,
  nightowlFeePolicy,
  nightowlFeeSplit,
  sendFeeAt,
  setNightowlForkHeightForTests,
} from "../src/nightowl-fork.ts";
import { startNode } from "../src/node.ts";
import type { RunningNode } from "../src/node.ts";
import { createTransaction, txHash } from "../src/tx.ts";
import type { Block, SignedTx } from "../src/types.ts";
import { UNIT, formatAmount } from "../src/units.ts";
import { createWallet } from "../src/wallet.ts";

const CHAIN_DIR = fileURLToPath(new URL("..", import.meta.url));
const STARTING = 100n * UNIT; // 100 NIGHTOWL
const TRANSFER = UNIT; // 1 NIGHTOWL
const FORK_AMOUNT = 50_000_000n; // 0.5 NIGHTOWL
const LEGACY_NETWORK_FEE = 100_000n; // 0.001 NIGHTOWL
const PROTOCOL_FEE = 66_000_000n; // 0.66 NIGHTOWL
const REWARD = 100_000_000n; // 1 NIGHTOWL per block

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

interface Scenario {
  directory: string;
  config: ChainConfig;
  configPath: string;
  wrapperPath: string;
  feesDir: string;
  feeAddress: string;
  burnAddress: string;
  sender: ReturnType<typeof generateKeyPair>;
  recipient: ReturnType<typeof generateKeyPair>;
  minerAddress: string;
}

interface BurnRow {
  asset: string;
  ok: boolean;
  skipped?: boolean;
  reason?: string;
  error?: string;
  result?: {
    asset: string;
    address: string;
    amount: string;
    burnAddress: string;
    tx: string;
    keyDeleted: boolean;
  };
}

async function prepareScenario(chainId: string, forkHeight: number): Promise<Scenario> {
  const directory = await mkdtemp(join(tmpdir(), "nightowl-fee-rehearsal-"));
  const feesDir = join(directory, "fee-wallets");
  const dataDir = join(directory, "data");
  const sender = generateKeyPair();
  const recipient = generateKeyPair();
  const burnAddress = generateKeyPair().address;
  const minerWallet = createWallet();
  const minerKeyPath = join(directory, "miner.json");
  await writeFile(minerKeyPath, JSON.stringify(minerWallet), "utf8");

  const base = defaultConfig();
  const config: ChainConfig = {
    ...base,
    chainId,
    dataDir,
    genesis: {
      ...base.genesis,
      timestamp: Date.now() - 3_600_000,
      difficulty: 1,
      minDifficulty: 1,
      blockTimeMs: 1000,
      retargetInterval: 4,
      halvingInterval: 1_000_000,
      allocations: [{ address: sender.address, amount: STARTING.toString() }],
    },
    p2p: { ...base.p2p, host: "127.0.0.1", port: 0, peers: [], maxPeers: 8 },
    rpc: { ...base.rpc, host: "127.0.0.1", port: 0, mineEnabled: true },
    evm: { ...base.evm, enabled: false },
    mining: { ...base.mining, enabled: false, minerKey: minerKeyPath },
    fees: { ...base.fees, enabled: true, dir: feesDir, wallets: {}, burnAddresses: {} },
  };

  const feeWallet = await createFeeWallet(config, "nightowl");
  config.fees.wallets.nightowl = feeWallet.address;
  config.fees.burnAddresses.nightowl = burnAddress;
  validateConfig(config);

  // `fees.activationHeight` is compiled, not a config-file field; drop it from
  // the JSON so the rehearsal also loads through the real config validator.
  const { activationHeight: _compiledActivationHeight, ...feeFile } = config.fees;
  const configPath = join(directory, "chain.config.json");
  await writeFile(configPath, `${JSON.stringify({ ...config, fees: feeFile }, null, 2)}\n`, "utf8");
  const loaded = loadConfig(configPath, {});

  // The CLI runs in its own process, so give that process the same lowered
  // fork height before its real `fee-wallet burn-all` command runs. This keeps
  // the monthly command's default fee path under test, not just the node.
  const wrapperPath = join(directory, "run-burn-cli.mjs");
  const forkModule = pathToFileURL(join(CHAIN_DIR, "src", "nightowl-fork.ts")).href;
  const cliModule = pathToFileURL(join(CHAIN_DIR, "src", "cli.ts")).href;
  await writeFile(
    wrapperPath,
    [
      `import { setNightowlForkHeightForTests } from ${JSON.stringify(forkModule)};`,
      `setNightowlForkHeightForTests(${forkHeight});`,
      `await import(${JSON.stringify(cliModule)});`,
      "",
    ].join("\n"),
    "utf8",
  );

  return {
    directory,
    config: loaded,
    configPath,
    wrapperPath,
    feesDir,
    feeAddress: feeWallet.address,
    burnAddress,
    sender,
    recipient,
    minerAddress: minerWallet.address,
  };
}

async function postSignedTx(node: RunningNode, tx: SignedTx): Promise<string> {
  const response = await fetch(`http://127.0.0.1:${node.ports.rpc}/api/tx`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(tx),
  });
  const body = (await response.json()) as { accepted?: boolean; hash?: string; error?: string };
  if (!response.ok || !body.accepted || typeof body.hash !== "string") {
    throw new Error(`transaction rejected: ${JSON.stringify(body)}`);
  }
  return body.hash;
}

async function mineOnce(node: RunningNode): Promise<Block> {
  if (!node.miner) throw new Error("the rehearsal node has no miner");
  const block = await node.miner.mineOnce();
  if (!block) throw new Error("the rehearsal miner returned no block");
  return block;
}

/**
 * Run the real `fee-wallet burn-all` CLI against the node and mine its pending
 * burn transaction. The CLI waits for the transaction to enter a block, just
 * like the monthly timer does in production, and uses its normal default fee.
 */
async function runBurnAll(node: RunningNode, scenario: Scenario): Promise<BurnRow[]> {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("CHAIN_") && value !== undefined) env[key] = value;
  }
  env.CHAIN_FEES_DIR = scenario.feesDir;

  const child = spawn(
    process.execPath,
    [
      scenario.wrapperPath,
      "fee-wallet",
      "burn-all",
      "--config",
      scenario.configPath,
      "--rpc",
      `http://127.0.0.1:${node.ports.rpc}`,
      "--evm-rpc=",
      "--wait",
      "5000",
      "--poll",
      "20",
    ],
    { cwd: CHAIN_DIR, env, stdio: ["ignore", "pipe", "pipe"] },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  const state: { exitCode: number | null; spawnError: Error | undefined } = {
    exitCode: null,
    spawnError: undefined,
  };
  child.on("error", (error) => {
    state.spawnError = error;
    state.exitCode = -1;
  });
  child.on("close", (code) => {
    state.exitCode = code ?? -1;
  });

  const deadline = Date.now() + 20_000;
  try {
    while (state.exitCode === null) {
      if (Date.now() > deadline) {
        child.kill();
        throw new Error("fee-wallet burn-all timed out waiting for its block");
      }
      if (node.mempool.size > 0) await mineOnce(node);
      await sleep(10);
    }
  } catch (error) {
    child.kill();
    throw error;
  }
  if (state.spawnError) throw state.spawnError;
  if (state.exitCode !== 0) {
    throw new Error(
      `fee-wallet burn-all exited ${state.exitCode}: ${stderr.trim()} ${stdout.trim()}`,
    );
  }
  return JSON.parse(stdout) as BurnRow[];
}

/** Pre-fork: the surcharge goes to the fee wallet, and the monthly burn reduces supply. */
async function rehearsePreForkBurn(): Promise<string[]> {
  setNightowlForkHeightForTests(100);
  const scenario = await prepareScenario("loveriver-entangle-rehearsal-1", 100);
  let node: RunningNode | null = null;
  try {
    node = await startNode({ config: scenario.config, mine: false, log: silentLogger });
    assert.equal(node.chain.height, 0);
    assert.equal(blockVersionAt(1), 1);

    const reward1 = blockRewardAt(scenario.config, 1);
    assert.equal(reward1, REWARD);
    const tx = createTransaction(
      {
        to: scenario.recipient.address,
        amount: TRANSFER,
        fee: LEGACY_NETWORK_FEE,
        nonce: 0,
        timestamp: Date.now(),
      },
      scenario.sender.privateKey,
    );
    await postSignedTx(node, tx);
    const block1 = await mineOnce(node);
    assert.equal(block1.header.height, 1);
    assert.equal(block1.header.version, 1);
    assert.equal(node.chain.feePolicyAt(1)?.mode ?? "legacy", "legacy");
    assert.equal(node.chain.feePolicyAt(100)?.mode, "split");

    assert.equal(node.chain.stateView.balance(scenario.recipient.address), TRANSFER);
    assert.equal(node.chain.stateView.balance(scenario.feeAddress), PROTOCOL_FEE);
    assert.equal(node.chain.stateView.balance(scenario.minerAddress), reward1 + LEGACY_NETWORK_FEE);
    assert.equal(
      node.chain.stateView.balance(scenario.sender.address),
      STARTING - TRANSFER - LEGACY_NETWORK_FEE - PROTOCOL_FEE,
    );
    const supplyAfterBlock1 = node.chain.stateView.totalSupply();
    assert.equal(supplyAfterBlock1, STARTING + reward1);

    const rows = await runBurnAll(node, scenario);
    assert.equal(rows.length, 1);
    const row = rows[0]!;
    assert.equal(row.asset, "nightowl");
    assert.equal(row.ok, true);
    assert.ok(row.result);
    const burned = PROTOCOL_FEE - LEGACY_NETWORK_FEE;
    assert.equal(row.result.burnAddress, scenario.burnAddress);
    assert.equal(row.result.amount, burned.toString());
    assert.equal(row.result.keyDeleted, true);
    assert.equal(existsSync(feeWalletPath(scenario.config, "nightowl")), false);

    assert.equal(node.chain.stateView.balance(scenario.feeAddress), 0n);
    assert.equal(node.chain.stateView.balance(scenario.burnAddress), 0n, "pre-fork burn address is not credited");
    assert.equal(
      node.chain.stateView.balance(scenario.minerAddress),
      reward1 + LEGACY_NETWORK_FEE + REWARD + LEGACY_NETWORK_FEE,
    );
    assert.equal(node.chain.stateView.totalSupply(), supplyAfterBlock1 + REWARD - burned);
    assert.equal(node.chain.height, 2);

    return [
      `pre-fork burn: surcharge ${formatAmount(PROTOCOL_FEE)} NIGHTOWL to the fee wallet, monthly network fee ${formatAmount(LEGACY_NETWORK_FEE)} NIGHTOWL`,
      `pre-fork burn: ${formatAmount(burned)} NIGHTOWL sent to the burn address, uncredited; key deleted; total supply fell by ${formatAmount(burned)} NIGHTOWL`,
    ];
  } finally {
    await node?.stop();
    setNightowlForkHeightForTests(null);
    await rm(scenario.directory, { recursive: true, force: true });
  }
}

/** At the fork: 0.66 NIGHTOWL fee split 20/80, then the post-fork monthly burn. */
async function rehearseForkAndBurn(): Promise<string[]> {
  setNightowlForkHeightForTests(2);
  const scenario = await prepareScenario("loveriver-entangle-rehearsal-2", 2);
  let node: RunningNode | null = null;
  try {
    node = await startNode({ config: scenario.config, mine: false, log: silentLogger });
    assert.equal(NIGHTOWL_FORK_HEIGHT, 172_800);
    assert.equal(NIGHTOWL_MINIMUM_FEE, PROTOCOL_FEE);
    assert.equal(NIGHTOWL_MINER_BPS, 2_000);
    assert.equal(NIGHTOWL_TREASURY_BPS, 8_000);
    assert.equal(blockVersionAt(1), 1);
    assert.equal(blockVersionAt(2), NIGHTOWL_BLOCK_VERSION);

    const reward1 = blockRewardAt(scenario.config, 1);
    const tx1 = createTransaction(
      {
        to: scenario.recipient.address,
        amount: TRANSFER,
        fee: LEGACY_NETWORK_FEE,
        nonce: 0,
        timestamp: Date.now(),
      },
      scenario.sender.privateKey,
    );
    await postSignedTx(node, tx1);
    const block1 = await mineOnce(node);
    assert.equal(block1.header.height, 1);
    assert.equal(block1.header.version, 1);
    assert.equal(node.chain.stateView.balance(scenario.feeAddress), PROTOCOL_FEE);

    const policy = node.chain.feePolicyAt(2);
    if (!policy || policy.mode !== "split") {
      throw new Error("expected the split fee policy at the fork height");
    }
    assert.equal(policy.minimumFee, PROTOCOL_FEE);
    assert.equal(policy.treasury, scenario.feeAddress);
    assert.equal(policy.minerBps, NIGHTOWL_MINER_BPS);
    assert.equal(policy.treasuryBps, NIGHTOWL_TREASURY_BPS);
    assert.equal(policy.policyHash, nightowlFeePolicy(scenario.feeAddress).policyHash);
    assert.equal(sendFeeAt(1), LEGACY_NETWORK_FEE);
    assert.equal(sendFeeAt(2), PROTOCOL_FEE);
    assert.throws(() => nightowlFeeSplit(PROTOCOL_FEE - 1n), /below the 0\.66 NIGHTOWL minimum/);
    const split = nightowlFeeSplit(PROTOCOL_FEE);
    assert.equal(split.miner, 13_200_000n);
    assert.equal(split.treasury, 52_800_000n);
    assert.equal(split.miner + split.treasury, PROTOCOL_FEE);
    assert.equal(split.miner * 4n, split.treasury);

    const reward2 = blockRewardAt(scenario.config, 2);
    assert.equal(reward2, REWARD);
    const lowFeeTx = createTransaction(
      {
        to: scenario.recipient.address,
        amount: 1_000_000n,
        fee: LEGACY_NETWORK_FEE,
        nonce: 1,
        timestamp: Date.now() + 500,
      },
      scenario.sender.privateKey,
    );
    node.mempool.add(lowFeeTx, node.chain.stateView);
    assert.equal(
      node.mempool.selectForBlock(node.chain.stateView, 10, policy).length,
      0,
      "a below-minimum transfer is not selected at the fork",
    );
    assert.throws(
      () =>
        node!.chain.stateView.applyBlock(
          {
            header: {
              ...block1.header,
              height: 2,
              version: NIGHTOWL_BLOCK_VERSION,
              feePolicyHash: policy.policyHash,
            },
            transactions: [lowFeeTx],
          },
          reward2,
          policy,
        ),
      (error: unknown) => error instanceof ChainError && error.code === "fee_below_minimum",
      "the fork state transition refuses a below-minimum fee",
    );
    node.mempool.remove(txHash(lowFeeTx));

    const tx2 = createTransaction(
      {
        to: scenario.recipient.address,
        amount: FORK_AMOUNT,
        fee: PROTOCOL_FEE,
        nonce: 1,
        timestamp: Date.now() + 1000,
      },
      scenario.sender.privateKey,
    );
    await postSignedTx(node, tx2);
    const block2 = await mineOnce(node);
    assert.equal(block2.header.height, 2);
    assert.equal(block2.header.version, NIGHTOWL_BLOCK_VERSION);
    assert.equal(block2.header.feePolicyHash, policy.policyHash);
    assert.deepEqual(block2.transactions.map(txHash), [txHash(tx2)]);

    assert.equal(
      node.chain.stateView.balance(scenario.feeAddress),
      PROTOCOL_FEE + split.treasury,
    );
    assert.equal(
      node.chain.stateView.balance(scenario.minerAddress),
      reward1 + LEGACY_NETWORK_FEE + reward2 + split.miner,
    );
    assert.equal(
      node.chain.stateView.balance(scenario.recipient.address),
      TRANSFER + FORK_AMOUNT,
    );
    assert.equal(
      node.chain.stateView.balance(scenario.sender.address),
      STARTING - TRANSFER - LEGACY_NETWORK_FEE - PROTOCOL_FEE - FORK_AMOUNT - PROTOCOL_FEE,
    );
    const supplyAfterFork = node.chain.stateView.totalSupply();
    assert.equal(supplyAfterFork, STARTING + reward1 + reward2);

    const feeBalanceBeforeBurn = node.chain.stateView.balance(scenario.feeAddress);
    assert.equal(feeBalanceBeforeBurn, PROTOCOL_FEE + split.treasury);
    // The wrapper child sets the same lowered fork height for the CLI, so the
    // monthly command runs with its normal default fee: 0.66 NIGHTOWL here.
    const rows = await runBurnAll(node, scenario);
    assert.equal(rows.length, 1);
    const row = rows[0]!;
    assert.equal(row.asset, "nightowl");
    assert.equal(row.ok, true);
    assert.ok(row.result);
    const moved = feeBalanceBeforeBurn - PROTOCOL_FEE;
    assert.equal(moved, split.treasury);
    assert.equal(row.result.amount, moved.toString());
    assert.equal(row.result.burnAddress, scenario.burnAddress);
    assert.equal(row.result.keyDeleted, true);
    assert.equal(existsSync(feeWalletPath(scenario.config, "nightowl")), false);

    const burnBlock = node.chain.tip;
    assert.equal(burnBlock.header.height, 3);
    assert.equal(burnBlock.header.version, NIGHTOWL_BLOCK_VERSION);
    assert.equal(burnBlock.transactions.length, 1);
    assert.equal(burnBlock.transactions[0]!.fee, PROTOCOL_FEE.toString());
    const reward3 = blockRewardAt(scenario.config, 3);
    assert.equal(
      node.chain.stateView.balance(scenario.burnAddress),
      moved,
      "a split block credits every transfer, including the burn address",
    );
    assert.equal(
      node.chain.stateView.balance(scenario.feeAddress),
      split.treasury,
      "the treasury share of the burn fee returns to the treasury address",
    );
    assert.equal(
      node.chain.stateView.balance(scenario.minerAddress),
      reward1 + LEGACY_NETWORK_FEE + reward2 + split.miner + reward3 + split.miner,
    );
    assert.equal(
      node.chain.stateView.totalSupply(),
      supplyAfterFork + reward3,
      "a post-fork burn does not change total supply",
    );

    return [
      `fork block 2: version ${block2.header.version}, policy hash ${policy.policyHash.slice(0, 16)}...`,
      `fee split at fork: miner ${formatAmount(split.miner)} NIGHTOWL, treasury ${formatAmount(split.treasury)} NIGHTOWL (${NIGHTOWL_MINER_BPS / 100}/${NIGHTOWL_TREASURY_BPS / 100}); minimum 0.66 NIGHTOWL enforced`,
      `pre-fork fee wallet balance: ${formatAmount(PROTOCOL_FEE)} NIGHTOWL surcharge + ${formatAmount(split.treasury)} NIGHTOWL fork treasury share`,
      `post-fork burn: fee ${formatAmount(PROTOCOL_FEE)} NIGHTOWL, ${formatAmount(moved)} NIGHTOWL sent to the burn address, key deleted`,
      "post-fork note: split blocks credit the burn address, so total supply changed only by the block reward",
    ];
  } finally {
    await node?.stop();
    setNightowlForkHeightForTests(null);
    await rm(scenario.directory, { recursive: true, force: true });
  }
}

/** The fork cannot be produced without the treasury address configured. */
async function rehearseMissingTreasury(): Promise<string[]> {
  const directory = await mkdtemp(join(tmpdir(), "nightowl-fee-rehearsal-treasury-"));
  const base = defaultConfig();
  const config: ChainConfig = {
    ...base,
    chainId: "loveriver-entangle-rehearsal-3",
    dataDir: join(directory, "data"),
    genesis: {
      ...base.genesis,
      timestamp: Date.now() - 3_600_000,
      difficulty: 1,
      minDifficulty: 1,
      blockTimeMs: 1000,
      retargetInterval: 4,
      halvingInterval: 1_000_000,
      allocations: [],
    },
    p2p: { ...base.p2p, host: "127.0.0.1", port: 0 },
    rpc: { ...base.rpc, host: "127.0.0.1", port: 0 },
    fees: { ...base.fees, enabled: false, dir: join(directory, "fee-wallets"), wallets: {}, burnAddresses: {} },
  };
  validateConfig(config);
  const chain = await Chain.open(config, { log: silentLogger });
  try {
    assert.equal(chain.feePolicyAt(NIGHTOWL_FORK_HEIGHT - 1), null);
    assert.throws(
      () => chain.feePolicyAt(NIGHTOWL_FORK_HEIGHT),
      (error: unknown) => error instanceof ChainError && error.code === "missing_fee_treasury",
      "the fork refuses without fees.wallets.nightowl",
    );
    return [
      "missing treasury: fees.wallets.nightowl absent, so the fork policy is refused with missing_fee_treasury",
    ];
  } finally {
    await chain.close();
    await rm(directory, { recursive: true, force: true });
  }
}

/** Run all rehearse cases and return the report lines. */
export async function rehearseFeeSwitch(): Promise<string[]> {
  const lines = [
    "NIGHTOWL fee switch rehearsal on throwaway test chains",
    `approved fork: height ${NIGHTOWL_FORK_HEIGHT}, minimum fee 0.66 NIGHTOWL, split ${NIGHTOWL_MINER_BPS / 100}/${NIGHTOWL_TREASURY_BPS / 100} (miner/treasury); test chains use a lowered fork height`,
  ];
  lines.push(...(await rehearsePreForkBurn()));
  lines.push(...(await rehearseForkAndBurn()));
  lines.push(...(await rehearseMissingTreasury()));
  lines.push("rehearsal passed; chain/chain.config.json was not changed");
  return lines;
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(resolve(entry)).href) {
  rehearseFeeSwitch().then(
    (lines) => {
      process.stdout.write(`${lines.join("\n")}\n`);
    },
    (error: unknown) => {
      const message = error instanceof Error ? error.stack ?? error.message : String(error);
      process.stderr.write(`fee switch rehearsal failed: ${message}\n`);
      process.exitCode = 1;
    },
  );
}
