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
 * checks, not an approval of the numbers.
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
import type { ChainConfig } from "../src/config.ts";
import { EMPTY_MERKLE_ROOT, generateKeyPair, merkleRoot, ZERO_HASH } from "../src/crypto.ts";
import { parseAssetAmount } from "../src/fees.ts";
import {
  assertLvrFeeTreasuryReachable,
  assertLvrForkApproved,
  assertLvrForkApprovedReachable,
  blockVersionAt,
  LVR_BLOCK_VERSION,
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
import { State } from "../src/state.ts";
import { createTransaction, txHash } from "../src/tx.ts";
import type { Block, BlockHeader, SignedTx } from "../src/types.ts";
import { DECIMALS } from "../src/units.ts";
import { openChain, testConfig } from "./helpers.ts";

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
test("the fork numbers are still the unapproved placeholders", () => {
  assert.equal(LVR_FORK_POLICY_APPROVED, false);
  assert.equal(LVR_FORK_HEIGHT_PLACEHOLDER, 1_000_000);
  assert.equal(LVR_MINIMUM_FEE_PLACEHOLDER, parseAssetAmount("0.66", DECIMALS));
  assert.equal(LVR_MINER_BPS_PLACEHOLDER, 8_000);
  assert.equal(LVR_TREASURY_BPS_PLACEHOLDER, 2_000);
  assert.equal(LVR_MINER_BPS_PLACEHOLDER + LVR_TREASURY_BPS_PLACEHOLDER, 10_000);
  assert.throws(() => assertLvrForkApproved(), /unapproved placeholder/);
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

test("the fork height is where the versions change", () => {
  assert.equal(blockVersionAt(LVR_FORK_HEIGHT_PLACEHOLDER - 1), LVR_LEGACY_BLOCK_VERSION);
  assert.equal(blockVersionAt(LVR_FORK_HEIGHT_PLACEHOLDER), LVR_BLOCK_VERSION);
  assert.equal(blockVersionAt(LVR_FORK_HEIGHT_PLACEHOLDER + 1), LVR_BLOCK_VERSION);
});

test("a version-2 fee is split without losing a unit", () => {
  const fee = LVR_MINIMUM_FEE_PLACEHOLDER + 123n;
  const split = lvrFeeSplit(fee);
  assert.equal(split.miner + split.treasury, fee);
  assert.equal(split.treasury, (fee * BigInt(LVR_TREASURY_BPS_PLACEHOLDER)) / 10_000n);
  assert.throws(() => lvrFeeSplit(LVR_MINIMUM_FEE_PLACEHOLDER - 1n), /below the 0.66 LVR minimum/);
});

test("wallet send defaults to the protocol fee at and after the fork", () => {
  const before = sendFeeAt(LVR_FORK_HEIGHT_PLACEHOLDER - 1);
  assert.equal(before, parseAssetAmount("0.001", DECIMALS));
  assert.ok(before < LVR_MINIMUM_FEE_PLACEHOLDER, "the pre-fork default is the old network fee");

  for (const height of [LVR_FORK_HEIGHT_PLACEHOLDER, LVR_FORK_HEIGHT_PLACEHOLDER + 1, 2_000_000]) {
    assert.equal(sendFeeAt(height), LVR_MINIMUM_FEE_PLACEHOLDER, `height ${height}`);
  }

  // The default has to satisfy the check it feeds, or every post-fork send would
  // fail on the CLI's own minimum.
  const split = lvrFeeSplit(sendFeeAt(LVR_FORK_HEIGHT_PLACEHOLDER));
  assert.equal(split.miner + split.treasury, LVR_MINIMUM_FEE_PLACEHOLDER);
  assert.equal(split.treasury, (LVR_MINIMUM_FEE_PLACEHOLDER * BigInt(LVR_TREASURY_BPS_PLACEHOLDER)) / 10_000n);
});

test("the fork boundary selects version 2 but refuses it while unapproved", async () => {
  const config = await forkConfig();
  const history = historyEndingAt(LVR_FORK_HEIGHT_PLACEHOLDER - 1, config);

  const good = childOf(history, config, {
    version: 2,
    feePolicyHash: lvrFeePolicyHash(treasury.address),
  });
  assert.equal(good.header.height, LVR_FORK_HEIGHT_PLACEHOLDER);
  assert.throws(() => validateBlock(good, history, config), /unapproved placeholder/);

  const legacy = childOf(history, config, { version: 1 });
  assert.throws(() => validateBlock(legacy, history, config), /must use version 2/);

  // The policy hash is checked before the activation gate, so the error still
  // points at a malformed version-2 header rather than the placeholder policy.
  const noHash = childOf(history, config, { version: 2 });
  assert.throws(() => validateBlock(noHash, history, config), /does not match/);

  const wrongHash = childOf(history, config, {
    version: 2,
    feePolicyHash: lvrFeePolicyHash(generateKeyPair().address),
  });
  assert.throws(() => validateBlock(wrongHash, history, config), /does not match/);
});

test("the chain cannot silently cross the fork with placeholder policy", async () => {
  const config = await forkConfig();
  const chain = await openChain(config);
  try {
    assert.throws(() => chain.feePolicyAt(LVR_FORK_HEIGHT_PLACEHOLDER), /unapproved placeholder/);
    assert.throws(
      () => assertLvrForkApprovedReachable(LVR_FORK_HEIGHT_PLACEHOLDER),
      /unapproved placeholder/,
    );
  } finally {
    await chain.close();
  }

  const history = historyEndingAt(LVR_FORK_HEIGHT_PLACEHOLDER - 1, config);
  const block = childOf(history, config, {
    version: 2,
    feePolicyHash: lvrFeePolicyHash(treasury.address),
  });
  assert.throws(() => validateBlock(block, history, config), /unapproved placeholder/);
});

test("the block before the fork must stay version 1", async () => {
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

test("an uppercase LVR key reaches the fork checks before approval stops them", async () => {
  const config = await forkConfig("LVR");
  const chain = await openChain(config);
  try {
    // The uppercase key is found: this is the approval error, not the missing
    // treasury error that would result from a case-sensitive lookup.
    assert.throws(() => chain.feePolicyAt(LVR_FORK_HEIGHT_PLACEHOLDER), /unapproved placeholder/);
    assert.equal(lvrFeeTreasury(config), treasury.address);
    assert.doesNotThrow(() => assertLvrFeeTreasuryReachable(config, LVR_FORK_HEIGHT_PLACEHOLDER));
  } finally {
    await chain.close();
  }

  const history = historyEndingAt(LVR_FORK_HEIGHT_PLACEHOLDER - 1, config);
  const block = childOf(history, config, {
    version: 2,
    feePolicyHash: lvrFeePolicyHash(treasury.address),
  });
  assert.throws(() => validateBlock(block, history, config), /unapproved placeholder/);
});

test("the startup guard requires a treasury once the next block is at the fork", async () => {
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
  assert.throws(
    () => assertLvrFeeTreasuryReachable(config, LVR_FORK_HEIGHT_PLACEHOLDER),
    /fees\.wallets\.lvr is not configured/,
  );
});

test("the chain's fee policy is the surcharge before the unapproved fork", async () => {
  const config = await forkConfig();
  const chain = await openChain(config);
  try {
    const before = chain.feePolicyAt(LVR_FORK_HEIGHT_PLACEHOLDER - 1);
    assert.equal(before?.mode ?? "legacy", "legacy");

    assert.throws(
      () => chain.feePolicyAt(LVR_FORK_HEIGHT_PLACEHOLDER),
      /unapproved placeholder/,
    );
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
