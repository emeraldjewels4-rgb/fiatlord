/**
 * The fork boundary.
 *
 * A live chain cannot reach the fork height in a test -- at the configured 15 s
 * target it is months away -- so the boundary is built by hand: a run of
 * version-1 blocks that ends one block before the fork, then the block at the
 * fork height itself. That is the only height where the two versions meet, and
 * `validateBlock()` is what decides which one is legal there.
 *
 * The schedule and rates under test are `_PLACEHOLDER` constants: mechanism
 * checks, not an approval of the numbers. The active fork height is `Infinity`
 * until approval, so the tests assert that the proposed height stays version 1.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  blockHash,
  blockRewardAt,
  mineHeaderSync,
  nextDifficulty,
  validateBlock,
} from "../src/block.ts";
import { loadConfig, type ChainConfig } from "../src/config.ts";
import { EMPTY_MERKLE_ROOT, generateKeyPair, merkleRoot, ZERO_HASH } from "../src/crypto.ts";
import { parseAssetAmount } from "../src/fees.ts";
import {
  assertLvrBurnReducesSupply,
  assertLvrFeeTreasuryReachable,
  assertLvrForkApproved,
  assertLvrForkApprovedReachable,
  blockVersionAt,
  DEFAULT_SEND_FEE,
  LVR_BLOCK_VERSION,
  LVR_FORK_HEIGHT,
  LVR_FORK_HEIGHT_PLACEHOLDER,
  LVR_FORK_POLICY_APPROVED,
  LVR_LEGACY_BLOCK_VERSION,
  LVR_MINIMUM_FEE_PLACEHOLDER,
  LVR_MINER_BPS_PLACEHOLDER,
  LVR_TREASURY_BPS_PLACEHOLDER,
  lvrFeePolicy,
  lvrFeePolicyHash,
  lvrFeeSplit,
  lvrFeeTreasury,
  sendFeeAt,
} from "../src/lvr-fork.ts";
import { Mempool } from "../src/mempool.ts";
import { State } from "../src/state.ts";
import { createTransaction, txHash } from "../src/tx.ts";
import type { Block, BlockHeader, SignedTx } from "../src/types.ts";
import { DECIMALS } from "../src/units.ts";
import { openChain, tempDir, testConfig } from "./helpers.ts";

const treasury = generateKeyPair();
const miner = generateKeyPair();

const FIRST_TIMESTAMP = Date.now() - 120_000;
const BLOCK_MS = 1_000;
const DIFFICULTY = 2;

async function forkConfig(walletKey: "lvr" | "LVR" = "lvr"): Promise<ChainConfig> {
  return testConfig({
    fees: {
      enabled: true,
      activationHeight: 0,
      wallets: { [walletKey]: treasury.address },
      burnAddresses: {},
      dir: "./fee-wallets",
    },
  });
}

/** A run of one-second-spaced blocks that ends at `lastHeight`. */
function historyEndingAt(lastHeight: number, config: ChainConfig, length = 12): Block[] {
  const blocks: Block[] = [];
  let prevHash = ZERO_HASH;
  for (let index = 0; index < length; index += 1) {
    const height = lastHeight - length + 1 + index;
    const header = mineHeaderSync(
      {
        version: blockVersionAt(height),
        chainId: config.chainId,
        height,
        prevHash,
        merkleRoot: EMPTY_MERKLE_ROOT,
        stateRoot: ZERO_HASH,
        timestamp: FIRST_TIMESTAMP + index * BLOCK_MS,
        difficulty: DIFFICULTY,
        nonce: 0,
        miner: miner.address,
      },
      DIFFICULTY,
    );
    blocks.push({ header, transactions: [] });
    prevHash = blockHash(header);
  }
  return blocks;
}

/** The block that follows `history`, with any header field overridden. */
function childOf(
  history: readonly Block[],
  config: ChainConfig,
  overrides: Partial<BlockHeader>,
): Block {
  const parent = history[history.length - 1]!;
  const height = parent.header.height + 1;
  const difficulty = nextDifficulty(history, config);
  const header = mineHeaderSync(
    {
      version: blockVersionAt(height),
      chainId: config.chainId,
      height,
      prevHash: blockHash(parent.header),
      merkleRoot: EMPTY_MERKLE_ROOT,
      stateRoot: ZERO_HASH,
      timestamp: parent.header.timestamp + BLOCK_MS,
      difficulty,
      nonce: 0,
      miner: miner.address,
      ...overrides,
    },
    difficulty,
  );
  return { header, transactions: [] };
}

/**
 * Tripwire. These are the unapproved placeholders, not consensus values: an
 * approved fork changes the constant and this test in one commit, so a silent
 * edit to any of the three cannot reach main unnoticed.
 */
test("the fork numbers remain unapproved and the active height is unreachable", () => {
  assert.equal(LVR_FORK_POLICY_APPROVED, false);
  assert.equal(LVR_FORK_HEIGHT, Number.POSITIVE_INFINITY);
  assert.equal(LVR_FORK_HEIGHT_PLACEHOLDER, 1_000_000);
  assert.equal(LVR_MINIMUM_FEE_PLACEHOLDER, parseAssetAmount("0.66", DECIMALS));
  assert.equal(LVR_MINER_BPS_PLACEHOLDER, 8_000);
  assert.equal(LVR_TREASURY_BPS_PLACEHOLDER, 2_000);
  assert.equal(LVR_MINER_BPS_PLACEHOLDER + LVR_TREASURY_BPS_PLACEHOLDER, 10_000);
  assert.equal(blockVersionAt(LVR_FORK_HEIGHT_PLACEHOLDER), LVR_LEGACY_BLOCK_VERSION);
  assert.throws(() => assertLvrForkApproved(), /unapproved placeholder/);
});

test("the shipped config has no treasury and opens without activating the fork", async () => {
  const config = loadConfig("chain.config.json", { CHAIN_DATA_DIR: await tempDir() });
  assert.equal(lvrFeeTreasury(config), null);

  const chain = await openChain(config);
  try {
    assert.equal(chain.height, 0);
    assert.equal(chain.feePolicyAt(LVR_FORK_HEIGHT_PLACEHOLDER), null);
    assert.equal(blockVersionAt(LVR_FORK_HEIGHT_PLACEHOLDER), LVR_LEGACY_BLOCK_VERSION);
  } finally {
    await chain.close();
  }
});

test("the compiled policy is the 0.66 LVR protocol fee split 80/20", () => {
  assert.equal(LVR_MINIMUM_FEE_PLACEHOLDER, parseAssetAmount("0.66", DECIMALS));

  const policy = lvrFeePolicy(treasury.address);
  assert.equal(policy.mode, "split");
  assert.equal(policy.minimumFee, LVR_MINIMUM_FEE_PLACEHOLDER);
  assert.equal(policy.treasury, treasury.address);
  assert.equal(policy.minerBps, LVR_MINER_BPS_PLACEHOLDER);
  assert.equal(policy.treasuryBps, LVR_TREASURY_BPS_PLACEHOLDER);
  assert.match(policy.policyHash, /^[0-9a-f]{64}$/);

  assert.notEqual(lvrFeePolicyHash(generateKeyPair().address), policy.policyHash);
  assert.throws(() => lvrFeePolicy("not-an-address"), /not a valid address/);
});

test("the proposed fork height does not activate while unapproved", () => {
  assert.equal(LVR_FORK_HEIGHT, Number.POSITIVE_INFINITY);
  for (const height of [
    LVR_FORK_HEIGHT_PLACEHOLDER - 1,
    LVR_FORK_HEIGHT_PLACEHOLDER,
    LVR_FORK_HEIGHT_PLACEHOLDER + 1,
    2_000_000,
    Number.MAX_SAFE_INTEGER,
  ]) {
    assert.equal(blockVersionAt(height), LVR_LEGACY_BLOCK_VERSION, `height ${height}`);
  }
});

test("a version-2 fee is split without losing a unit", () => {
  const fee = LVR_MINIMUM_FEE_PLACEHOLDER + 123n;
  const split = lvrFeeSplit(fee);
  assert.equal(split.miner + split.treasury, fee);
  assert.equal(split.treasury, (fee * BigInt(LVR_TREASURY_BPS_PLACEHOLDER)) / 10_000n);
  assert.throws(() => lvrFeeSplit(LVR_MINIMUM_FEE_PLACEHOLDER - 1n), /below the 0.66 LVR minimum/);
});

test("wallet send keeps the pre-fork default while the fork is unapproved", () => {
  const before = sendFeeAt(LVR_FORK_HEIGHT_PLACEHOLDER - 1);
  assert.equal(before, parseAssetAmount("0.001", DECIMALS));
  assert.ok(before < LVR_MINIMUM_FEE_PLACEHOLDER, "the pre-fork default is the old network fee");

  for (const height of [LVR_FORK_HEIGHT_PLACEHOLDER, LVR_FORK_HEIGHT_PLACEHOLDER + 1, 2_000_000]) {
    assert.equal(sendFeeAt(height), before, `height ${height}`);
  }
});

test("the mempool admits a pre-fork fee at the proposed height", async () => {
  const config = await forkConfig();
  const chain = await openChain(config);
  try {
    const sender = generateKeyPair();
    const recipient = generateKeyPair();
    const state = State.fromAllocations([
      { address: sender.address, amount: parseAssetAmount("10", DECIMALS).toString() },
    ]);
    const tx = createTransaction(
      {
        to: recipient.address,
        amount: parseAssetAmount("1", DECIMALS),
        fee: DEFAULT_SEND_FEE,
        nonce: 0,
        timestamp: Date.now(),
      },
      sender.privateKey,
    );
    const mempool = new Mempool(10);
    mempool.add(tx, state);

    assert.equal(mempool.size, 1);
    const policy = chain.feePolicyAt(LVR_FORK_HEIGHT_PLACEHOLDER);
    assert.equal(policy?.mode ?? "legacy", "legacy");
    assert.deepEqual(
      mempool.selectForBlock(state, 10, policy).map(txHash),
      [txHash(tx)],
    );
  } finally {
    await chain.close();
  }
});

test("the proposed fork height still requires version 1 while unapproved", async () => {
  const config = await forkConfig();
  const history = historyEndingAt(LVR_FORK_HEIGHT_PLACEHOLDER - 1, config);

  const legacy = childOf(history, config, { version: 1 });
  assert.equal(legacy.header.height, LVR_FORK_HEIGHT_PLACEHOLDER);
  assert.doesNotThrow(() => validateBlock(legacy, history, config));

  const versionTwo = childOf(history, config, {
    version: 2,
    feePolicyHash: lvrFeePolicyHash(treasury.address),
  });
  assert.throws(
    () => validateBlock(versionTwo, history, config),
    /must use version 1/,
  );
});

test("the chain stays on version 1 past the proposed height while unapproved", async () => {
  const config = await forkConfig();
  const chain = await openChain(config);
  try {
    const at = chain.feePolicyAt(LVR_FORK_HEIGHT_PLACEHOLDER);
    assert.equal(at?.mode ?? "legacy", "legacy");
    assert.doesNotThrow(() => assertLvrForkApprovedReachable(LVR_FORK_HEIGHT_PLACEHOLDER));
  } finally {
    await chain.close();
  }

  const history = historyEndingAt(LVR_FORK_HEIGHT_PLACEHOLDER - 1, config);
  const block = childOf(history, config, {
    version: 2,
    feePolicyHash: lvrFeePolicyHash(treasury.address),
  });
  assert.throws(() => validateBlock(block, history, config), /must use version 1/);
});

test("blocks at the proposed height stay version 1", async () => {
  const config = await forkConfig();
  const history = historyEndingAt(LVR_FORK_HEIGHT_PLACEHOLDER - 2, config);

  const legacy = childOf(history, config, { version: 1 });
  assert.equal(legacy.header.height, LVR_FORK_HEIGHT_PLACEHOLDER - 1);
  assert.doesNotThrow(() => validateBlock(legacy, history, config));

  const early = childOf(history, config, {
    version: 2,
    feePolicyHash: lvrFeePolicyHash(treasury.address),
  });
  assert.throws(() => validateBlock(early, history, config), /must use version 1/);
});

test("an uppercase-only LVR key does not activate the version-1 surcharge", async () => {
  const config = await forkConfig("LVR");
  const chain = await openChain(config);
  try {
    assert.equal(chain.feePolicyAt(LVR_FORK_HEIGHT_PLACEHOLDER), null);
  } finally {
    await chain.close();
  }
});

test("an uppercase LVR key is resolved for the fork treasury, not the version-1 surcharge", async () => {
  const config = await forkConfig("LVR");
  const chain = await openChain(config);
  try {
    assert.equal(lvrFeeTreasury(config), treasury.address);
    assert.doesNotThrow(() => assertLvrFeeTreasuryReachable(config, LVR_FORK_HEIGHT_PLACEHOLDER));
    assert.equal(chain.feePolicyAt(LVR_FORK_HEIGHT_PLACEHOLDER), null);
  } finally {
    await chain.close();
  }

  const history = historyEndingAt(LVR_FORK_HEIGHT_PLACEHOLDER - 1, config);
  const block = childOf(history, config, {
    version: 2,
    feePolicyHash: lvrFeePolicyHash(treasury.address),
  });
  assert.throws(() => validateBlock(block, history, config), /must use version 1/);
});

test("the treasury startup guard stays dormant while the fork is inactive", async () => {
  const config = await testConfig({
    fees: {
      enabled: false,
      activationHeight: 0,
      wallets: {},
      burnAddresses: {},
      dir: "./fee-wallets",
    },
  });

  assert.doesNotThrow(() =>
    assertLvrFeeTreasuryReachable(config, LVR_FORK_HEIGHT_PLACEHOLDER - 1),
  );
  assert.doesNotThrow(() =>
    assertLvrFeeTreasuryReachable(config, LVR_FORK_HEIGHT_PLACEHOLDER),
  );
  assert.doesNotThrow(() => assertLvrForkApprovedReachable(LVR_FORK_HEIGHT_PLACEHOLDER));
  assert.throws(() => assertLvrForkApproved(), /unapproved placeholder/);
});

test("an approved fork requires the treasury at startup before the boundary", async () => {
  const approved = { approved: true, height: LVR_FORK_HEIGHT_PLACEHOLDER };
  const earlyHeight = LVR_FORK_HEIGHT_PLACEHOLDER - 10_000;
  const withoutTreasury = await testConfig({
    fees: {
      enabled: false,
      activationHeight: 0,
      wallets: {},
      burnAddresses: {},
      dir: "./fee-wallets",
    },
  });

  // A node started months before the boundary has to fail here: it would
  // otherwise serve until the fork and then halt on `missing_fee_treasury`.
  assert.throws(
    () => assertLvrFeeTreasuryReachable(withoutTreasury, earlyHeight, approved),
    /approved at height 1000000, but fees\.wallets\.lvr is not configured/,
  );

  const withTreasury = await forkConfig();
  assert.doesNotThrow(() =>
    assertLvrFeeTreasuryReachable(withTreasury, earlyHeight, approved),
  );
});

test("an LVR burn is refused once a split block would credit the burn address", () => {
  const fork = LVR_FORK_HEIGHT_PLACEHOLDER;

  assert.doesNotThrow(() => assertLvrBurnReducesSupply(fork - 1, fork));
  assert.throws(
    () => assertLvrBurnReducesSupply(fork, fork),
    /split block credits every transfer, including the burn address/,
  );
  // The shipped fork is inactive, so the monthly burn still runs.
  assert.doesNotThrow(() => assertLvrBurnReducesSupply(LVR_FORK_HEIGHT_PLACEHOLDER));
});

test("the chain's fee policy stays legacy at the proposed height", async () => {
  const config = await forkConfig();
  const chain = await openChain(config);
  try {
    const before = chain.feePolicyAt(LVR_FORK_HEIGHT_PLACEHOLDER - 1);
    assert.equal(before?.mode ?? "legacy", "legacy");

    const at = chain.feePolicyAt(LVR_FORK_HEIGHT_PLACEHOLDER);
    assert.equal(at?.mode ?? "legacy", "legacy");
  } finally {
    await chain.close();
  }
});

/**
 * A block at `height` carrying `transactions`, mined and ready to validate.
 * `stateRoot` is supplied by the caller because it is the state after the block.
 */
function blockAt(
  history: readonly Block[],
  config: ChainConfig,
  height: number,
  transactions: readonly SignedTx[],
  stateRoot: string,
  fields: Partial<BlockHeader>,
): Block {
  const parent = history[history.length - 1]!;
  const difficulty = nextDifficulty(history, config);
  const header = mineHeaderSync(
    {
      version: blockVersionAt(height),
      chainId: config.chainId,
      height,
      prevHash: blockHash(parent.header),
      merkleRoot: merkleRoot(transactions.map((tx) => txHash(tx))),
      stateRoot,
      timestamp: parent.header.timestamp + BLOCK_MS,
      difficulty,
      nonce: 0,
      miner: miner.address,
      ...fields,
    },
    difficulty,
  );
  return { header, transactions: [...transactions] };
}

/**
 * The split mechanics are kept separate from activation. The chain refuses to
 * activate the fork while its values are placeholders, but the compiled policy
 * still has to divide fees without creating or destroying a unit once approved.
 */
test("the split policy divides a version-2 fee 80/20 with nothing created or lost", async () => {
  const config = await forkConfig();
  const height = LVR_FORK_HEIGHT_PLACEHOLDER;
  const policy = lvrFeePolicy(treasury.address);

  const sender = generateKeyPair();
  const recipient = generateKeyPair();
  const blockMiner = generateKeyPair();
  const starting = 1_000_000_000n; // 10 LVR
  const amount = 500_000_000n; // 5 LVR
  const fee = LVR_MINIMUM_FEE_PLACEHOLDER; // 0.66 LVR, the policy minimum

  const state = State.fromAllocations([{ address: sender.address, amount: starting.toString() }]);
  const tx = createTransaction(
    { to: recipient.address, amount, fee, nonce: 0, timestamp: Date.now() },
    sender.privateKey,
  );

  const history = historyEndingAt(height - 1, config);
  // The header's state root is the state after the block, so apply first, then
  // rebuild the header with the root it produced.
  const draft = blockAt(history, config, height, [tx], state.root(), {
    version: LVR_BLOCK_VERSION,
    feePolicyHash: policy.policyHash,
    miner: blockMiner.address,
  });
  const reward = blockRewardAt(config, height);
  const first = state.applyBlock(draft, reward, policy);

  const block = blockAt(history, config, height, [tx], first.state.root(), {
    version: LVR_BLOCK_VERSION,
    feePolicyHash: policy.policyHash,
    miner: blockMiner.address,
  });
  const applied = state.applyBlock(block, reward, policy);
  const treasuryShare = (fee * BigInt(policy.treasuryBps)) / 10_000n;
  const minerShare = fee - treasuryShare;

  // The fee is divided once: 80% to the miner, 20% to the treasury, no dust.
  assert.equal(applied.fees, fee);
  assert.equal(applied.surcharge, 0n, "a version-2 block charges no surcharge");
  assert.equal(applied.treasury, treasuryShare);
  assert.equal(minerShare, (fee * BigInt(policy.minerBps)) / 10_000n);
  assert.equal(minerShare + applied.treasury, fee);
  assert.equal(minerShare, treasuryShare * 4n, "80/20 exactly at the minimum fee");

  // Every account moved by exactly the split and nothing else.
  assert.equal(applied.state.balance(sender.address), starting - amount - fee);
  assert.equal(applied.state.balance(recipient.address), amount);
  assert.equal(applied.state.balance(blockMiner.address), reward + minerShare);
  assert.equal(applied.state.balance(treasury.address), treasuryShare);

  // Supply is conserved: the only new value is the block reward.
  const total = [...applied.state.accounts.values()].reduce(
    (sum, account) => sum + account.balance,
    0n,
  );
  assert.equal(total, starting + reward);

  // Applying the same block twice from the same state is deterministic.
  const again = state.applyBlock(block, reward, policy);
  assert.equal(again.state.root(), applied.state.root());
});
