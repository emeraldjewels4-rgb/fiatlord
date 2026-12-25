/**
 * The fork boundary.
 *
 * A live chain cannot reach the fork height in a test -- at the configured 15 s
 * target it is a month of continuous mining away -- so the boundary is built by
 * hand: a run of version-1 blocks that ends one block before the fork, then the
 * fork height itself. That is the only height where the two versions meet, and
 * `validateBlock()` is what decides which one is legal there.
 *
 * The schedule and rates under test are the approved fork policy. They are
 * consensus values, so the tripwire test below pins all three: changing one is
 * another fork, not an edit.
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
import {
  EMPTY_MERKLE_ROOT,
  generateKeyPair,
  merkleRoot,
  sha256Hex,
  ZERO_HASH,
} from "../src/crypto.ts";
import { parseAssetAmount } from "../src/fees.ts";
import {
  blockVersionAt,
  NIGHTOWL_BLOCK_VERSION,
  NIGHTOWL_FORK_HEIGHT,
  NIGHTOWL_LEGACY_BLOCK_VERSION,
  NIGHTOWL_MINIMUM_FEE,
  NIGHTOWL_MINER_BPS,
  NIGHTOWL_TREASURY_BPS,
  nightowlFeePolicy,
  nightowlFeePolicyHash,
  nightowlFeeSplit,
  sendFeeAt,
  setNightowlForkHeightForTests,
} from "../src/nightowl-fork.ts";
import { Mempool } from "../src/mempool.ts";
import { State } from "../src/state.ts";
import { createTransaction, txHash } from "../src/tx.ts";
import type { Block, BlockHeader, SignedTx } from "../src/types.ts";
import { DECIMALS } from "../src/units.ts";
import { minerFor, openChain, testConfig } from "./helpers.ts";

const treasury = generateKeyPair();
const miner = generateKeyPair();

const FIRST_TIMESTAMP = Date.now() - 120_000;
const BLOCK_MS = 1_000;
const DIFFICULTY = 2;

async function forkConfig(): Promise<ChainConfig> {
  return testConfig({
    fees: {
      enabled: true,
      activationHeight: 0,
      wallets: { nightowl: treasury.address },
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
 * Tripwire. These are the approved consensus values: a change is another fork,
 * and it has to change the constant and this test in the same commit, so a
 * silent edit to any of the three cannot reach main unnoticed.
 */
test("the fork height, minimum fee and fee-wallet split are the approved policy", () => {
  assert.equal(NIGHTOWL_FORK_HEIGHT, 172_800);
  assert.equal(NIGHTOWL_MINIMUM_FEE, parseAssetAmount("0.66", DECIMALS));
  assert.equal(NIGHTOWL_MINER_BPS, 0);
  assert.equal(NIGHTOWL_TREASURY_BPS, 10_000);
  assert.equal(NIGHTOWL_MINER_BPS + NIGHTOWL_TREASURY_BPS, 10_000);
});

test("the compiled policy is the 0.66 NIGHTOWL protocol fee paid to the fee wallet", () => {
  assert.equal(NIGHTOWL_MINIMUM_FEE, parseAssetAmount("0.66", DECIMALS));

  const policy = nightowlFeePolicy(treasury.address);
  assert.equal(policy.mode, "split");
  assert.equal(policy.minimumFee, NIGHTOWL_MINIMUM_FEE);
  assert.equal(policy.treasury, treasury.address);
  assert.equal(policy.minerBps, NIGHTOWL_MINER_BPS);
  assert.equal(policy.treasuryBps, NIGHTOWL_TREASURY_BPS);
  assert.deepEqual(policy.coinMinimumFees, {});
  assert.deepEqual(policy.coinFeeWallets, {});
  assert.match(policy.policyHash, /^[0-9a-f]{64}$/);

  assert.notEqual(nightowlFeePolicyHash(generateKeyPair().address), policy.policyHash);
  assert.throws(() => nightowlFeePolicy("not-an-address"), /not a valid address/);
});

test("the fork policy gives each genesis coin its own minimum and fee wallet", () => {
  const zpcWallet = generateKeyPair().address;
  const coins = [
    { symbol: "ZPC", decimals: 0, allocations: [] },
    { symbol: "TWO", decimals: 2, allocations: [] },
  ];
  const wallets = { nightowl: treasury.address, zpc: zpcWallet };
  const policy = nightowlFeePolicy(treasury.address, coins, wallets);
  assert.equal(policy.minimumFee, NIGHTOWL_MINIMUM_FEE);
  assert.equal(policy.coinMinimumFees.ZPC, 1n);
  assert.equal(policy.coinMinimumFees.TWO, 66n);
  assert.equal(policy.coinFeeWallets.ZPC, zpcWallet);
  assert.equal(policy.coinFeeWallets.TWO, undefined);
  assert.equal(policy.policyHash, nightowlFeePolicyHash(treasury.address, coins, wallets));
  assert.notEqual(policy.policyHash, nightowlFeePolicyHash(treasury.address, coins, {
    nightowl: treasury.address,
    zpc: generateKeyPair().address,
  }));
});

test("the fork height is where the versions change", () => {
  assert.equal(blockVersionAt(NIGHTOWL_FORK_HEIGHT - 1), NIGHTOWL_LEGACY_BLOCK_VERSION);
  assert.equal(blockVersionAt(NIGHTOWL_FORK_HEIGHT), NIGHTOWL_BLOCK_VERSION);
  assert.equal(blockVersionAt(NIGHTOWL_FORK_HEIGHT + 1), NIGHTOWL_BLOCK_VERSION);
});

test("a native version-2 fee goes to the NIGHTOWL fee wallet and a coin fee keeps its base and excess", () => {
  const fee = NIGHTOWL_MINIMUM_FEE + 123n;
  const native = nightowlFeeSplit(fee);
  assert.equal(native.miner, 0n);
  assert.equal(native.treasury, fee);
  assert.equal(native.coinWallet, 0n);
  assert.throws(() => nightowlFeeSplit(NIGHTOWL_MINIMUM_FEE - 1n), /below the 0.66 minimum/);

  const coin = nightowlFeeSplit(5n, 1n, { coin: true, hasOwnWallet: true });
  assert.equal(coin.miner, 0n);
  assert.equal(coin.treasury, 1n, "the 1 ZPC minimum goes to the NIGHTOWL fee wallet");
  assert.equal(coin.coinWallet, 4n, "the rest goes to the coin's own fee wallet");
  assert.throws(
    () => nightowlFeeSplit(5n, 1n, { coin: true, hasOwnWallet: false }),
    /own fee wallet/,
  );
});

test("wallet send defaults to the protocol fee at and after the fork", () => {
  const before = sendFeeAt(NIGHTOWL_FORK_HEIGHT - 1);
  assert.equal(before, parseAssetAmount("0.001", DECIMALS));
  assert.ok(before < NIGHTOWL_MINIMUM_FEE, "the pre-fork default is the old network fee");

  for (const height of [NIGHTOWL_FORK_HEIGHT, NIGHTOWL_FORK_HEIGHT + 1, 2_000_000]) {
    assert.equal(sendFeeAt(height), NIGHTOWL_MINIMUM_FEE, `height ${height}`);
  }

  // The default has to satisfy the check it feeds, or every post-fork send would
  // fail on the CLI's own minimum.
  const split = nightowlFeeSplit(sendFeeAt(NIGHTOWL_FORK_HEIGHT));
  assert.equal(split.miner, 0n);
  assert.equal(split.treasury, NIGHTOWL_MINIMUM_FEE);
  assert.equal(sendFeeAt(NIGHTOWL_FORK_HEIGHT, 0), 1n);
});

test("the block at the fork height must be version 2 and commit to the policy", async () => {
  const config = await forkConfig();
  const history = historyEndingAt(NIGHTOWL_FORK_HEIGHT - 1, config);

  const good = childOf(history, config, {
    version: 2,
    feePolicyHash: nightowlFeePolicyHash(treasury.address),
  });
  assert.equal(good.header.height, NIGHTOWL_FORK_HEIGHT);
  assert.doesNotThrow(() => validateBlock(good, history, config));

  const legacy = childOf(history, config, { version: 1 });
  assert.throws(() => validateBlock(legacy, history, config), /must use version 2/);

  const noHash = childOf(history, config, { version: 2 });
  assert.throws(() => validateBlock(noHash, history, config), /does not match/);

  const wrongHash = childOf(history, config, {
    version: 2,
    feePolicyHash: sha256Hex("someone else's treasury"),
  });
  assert.throws(() => validateBlock(wrongHash, history, config), /does not match/);
});

test("the block before the fork must stay version 1", async () => {
  const config = await forkConfig();
  const history = historyEndingAt(NIGHTOWL_FORK_HEIGHT - 2, config);

  const legacy = childOf(history, config, { version: 1 });
  assert.equal(legacy.header.height, NIGHTOWL_FORK_HEIGHT - 1);
  assert.doesNotThrow(() => validateBlock(legacy, history, config));

  const early = childOf(history, config, {
    version: 2,
    feePolicyHash: nightowlFeePolicyHash(treasury.address),
  });
  assert.throws(() => validateBlock(early, history, config), /must use version 1/);
});

test("the chain's fee policy is the surcharge before the fork and the split after", async () => {
  const config = await forkConfig();
  const chain = await openChain(config);
  try {
    const before = chain.feePolicyAt(NIGHTOWL_FORK_HEIGHT - 1);
    assert.equal(before?.mode ?? "legacy", "legacy");

    const at = chain.feePolicyAt(NIGHTOWL_FORK_HEIGHT);
    assert.equal(at?.mode, "split");
    assert.equal(at?.mode === "split" ? at.treasury : null, treasury.address);
    assert.equal(at?.mode === "split" ? at.minimumFee : null, NIGHTOWL_MINIMUM_FEE);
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
 * The state transition the fork exists for. The boundary test above proves a
 * version-2 header is accepted; this proves the fee it carries is actually
 * divided, and that dividing it creates and destroys nothing.
 *
 * The block is mined at `NIGHTOWL_FORK_HEIGHT` against a real version-1
 * history, validated, and then applied to a funded state with a signed transfer
 * whose fee is exactly the policy minimum.
 */
test("a real version-2 block sends its fee to the NIGHTOWL wallet with nothing created or lost", async () => {
  const config = await forkConfig();
  const chain = await openChain(config);
  try {
    const height = NIGHTOWL_FORK_HEIGHT;
    const policy = chain.feePolicyAt(height);
    assert.equal(policy?.mode, "split");
    if (policy?.mode !== "split") throw new Error("the fork height did not produce a split policy");

    const sender = generateKeyPair();
    const recipient = generateKeyPair();
    const blockMiner = generateKeyPair();
    const starting = 1_000_000_000n; // 10 NIGHTOWL
    const amount = 500_000_000n; // 5 NIGHTOWL
    const fee = NIGHTOWL_MINIMUM_FEE; // 0.66 NIGHTOWL, the policy minimum

    const state = State.fromAllocations([{ address: sender.address, amount: starting.toString() }]);
    const tx = createTransaction(
      { to: recipient.address, amount, fee, nonce: 0, timestamp: Date.now() },
      sender.privateKey,
    );

    const history = historyEndingAt(height - 1, config);
    // The header's state root is the state after the block, so apply first, then
    // rebuild the header with the root it produced and check the result again.
    const draft = blockAt(history, config, height, [tx], state.root(), {
      version: NIGHTOWL_BLOCK_VERSION,
      feePolicyHash: policy.policyHash,
      miner: blockMiner.address,
    });
    const reward = blockRewardAt(config, height);
    const first = state.applyBlock(draft, reward, policy);

    const block = blockAt(history, config, height, [tx], first.state.root(), {
      version: NIGHTOWL_BLOCK_VERSION,
      feePolicyHash: policy.policyHash,
      miner: blockMiner.address,
    });
    assert.doesNotThrow(() => validateBlock(block, history, config));

    const applied = state.applyBlock(block, reward, policy);

    // The whole native fee goes to the NIGHTOWL fee wallet; the miner gets only
    // the block reward.
    assert.equal(applied.fees, fee);
    assert.equal(applied.surcharge, 0n, "a version-2 block charges no surcharge");
    assert.equal(applied.treasury, fee);

    // Every account moved by exactly the fee transfer and reward.
    assert.equal(applied.state.balance(sender.address), starting - amount - fee);
    assert.equal(applied.state.balance(recipient.address), amount);
    assert.equal(applied.state.balance(blockMiner.address), reward);
    assert.equal(applied.state.balance(treasury.address), fee);

    // Supply is conserved: the only new value is the block reward.
    const total = [...applied.state.accounts.values()].reduce(
      (sum, account) => sum + account.balance,
      0n,
    );
    assert.equal(total, starting + reward);

    // Applying the same block twice from the same state is deterministic.
    const again = state.applyBlock(block, reward, policy);
    assert.equal(again.state.root(), applied.state.root());
  } finally {
    await chain.close();
  }
});

/**
 * The mining path, not just the state transition. With the fork lowered to
 * block 1, the real miner builds a version-2 block and `Chain.addBlock`
 * appends it, so the balances below come from the chain's own state rather
 * than from a state the test assembled. The test above applies a hand-built
 * block; this one proves a node mining one produces the same split.
 */
test("a mined version-2 block is appended by the chain and pays both parties", async () => {
  const sender = generateKeyPair();
  const recipient = generateKeyPair();
  const blockMiner = generateKeyPair();
  const treasury = generateKeyPair();
  const starting = 1_000_000_000n; // 10 NIGHTOWL
  const amount = 500_000_000n; // 5 NIGHTOWL
  const fee = NIGHTOWL_MINIMUM_FEE; // 0.66 NIGHTOWL, the policy minimum

  const config = await testConfig();
  config.genesis.allocations = [{ address: sender.address, amount: starting.toString() }];
  config.fees.wallets.nightowl = treasury.address;

  // The approved fork is 172,800 blocks away; the test does not mine them.
  setNightowlForkHeightForTests(1);
  const chain = await openChain(config);
  try {
    assert.equal(chain.height, 0);
    assert.equal(blockVersionAt(0), NIGHTOWL_LEGACY_BLOCK_VERSION);
    assert.equal(blockVersionAt(1), NIGHTOWL_BLOCK_VERSION, "the override moves the boundary");

    const mempool = new Mempool(config.mempool.maxTransactions);
    const tx = createTransaction(
      { to: recipient.address, amount, fee, nonce: 0, timestamp: Date.now() },
      sender.privateKey,
    );
    mempool.add(tx, chain.stateView);

    const block = await minerFor(chain, mempool, blockMiner.address).mineOnce();
    assert.ok(block, "the miner produced a block");
    assert.equal(chain.height, 1, "the chain appended the mined block");
    assert.equal(
      blockHash(chain.tip.header),
      blockHash(block.header),
      "the returned block is the chain's tip, not just a height change",
    );
    assert.equal(mempool.has(txHash(tx)), false, "the mined transaction left the mempool");
    assert.equal(mempool.size, 0, "the mempool kept nothing it included");
    assert.equal(block.header.version, NIGHTOWL_BLOCK_VERSION);
    assert.equal(block.header.feePolicyHash, nightowlFeePolicy(treasury.address).policyHash);
    assert.deepEqual(block.transactions.map(txHash), [txHash(tx)]);

    const reward = blockRewardAt(config, 1);

    // Read from the chain, after the append: the fee wallet got the fee and the
    // miner got the block reward.
    assert.equal(chain.stateView.balance(blockMiner.address), reward);
    assert.equal(chain.stateView.balance(treasury.address), fee);
    assert.equal(chain.stateView.balance(sender.address), starting - amount - fee);
    assert.equal(chain.stateView.balance(recipient.address), amount);

    // The mined block is supply-conserving too: fees moved, nothing was created.
    const total = [...chain.stateView.accounts.values()].reduce(
      (sum, account) => sum + account.balance,
      0n,
    );
    assert.equal(total, starting + reward);
  } finally {
    await chain.close();
    setNightowlForkHeightForTests(null);
  }
});
