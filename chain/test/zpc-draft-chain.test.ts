import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { blockHash, createGenesisBlock } from "../src/block.ts";
import { loadConfig } from "../src/config.ts";
import {
  addressFromPublicKey,
  generateKeyPair,
  isValidAddress,
  publicKeyFromPrivate,
} from "../src/crypto.ts";
import { sendFeeAt } from "../src/nightowl-fork.ts";
import { State } from "../src/state.ts";
import { createTransaction } from "../src/tx.ts";
import type { Block } from "../src/types.ts";

const CHAIN_DIR = new URL("..", import.meta.url).pathname;
const DRAFT_CONFIG_PATH = join(CHAIN_DIR, "zpc-draft.config.json");
const LIVE_CONFIG_PATH = join(CHAIN_DIR, "chain.config.json");
const DRAFT_AMOUNT = 99_999_999n;
const DRAFT_COUNT = 9999;
const LIVE_ZPC_COUNT = 733;
const LIVE_ZPC_SUM = 705_005_658n;
const TOTAL_ZPC = 1_000_604_995_659n;
const NEW_GENESIS_HASH = "000000bebdae2e3ff52616cc332be56c7d10532b627f6b4ad732273f3f82b9be";
const ARCHIVE_WALLETS_PATH = join(CHAIN_DIR, "..", ".archives", "zpc-draft-chain-wallets-2026-12-29.jsonl");
const ARCHIVE_KEYS_PATH = join(CHAIN_DIR, "..", ".archives", "zpc-private-keys-2026-12-29.txt");
const FEE_WALLET_KEYS_PATH = join(CHAIN_DIR, "..", ".archives", "zpc-draft-fee-wallets-2026-12-29.json");

test("the ZPC draft chain genesis allocates 99,999,999 ZPC to each archived draft address", () => {
  const draft = loadConfig(DRAFT_CONFIG_PATH, {});
  const live = loadConfig(LIVE_CONFIG_PATH, {});

  assert.equal(draft.chainId, "loveriver-entangle-zpc-1");
  assert.notEqual(draft.chainId, live.chainId);
  assert.notEqual(draft.genesis.timestamp, live.genesis.timestamp);
  assert.notEqual(draft.dataDir, live.dataDir);
  assert.notEqual(draft.p2p.port, live.p2p.port);
  assert.notEqual(draft.rpc.port, live.rpc.port);
  assert.equal(draft.fees.enabled, false, "draft wallets have no NIGHTOWL for the pre-fork legacy fee");
  assert.notEqual(draft.fees.dir, live.fees.dir);

  assert.deepEqual(
    draft.genesis.allocations,
    live.genesis.allocations,
    "the NIGHTOWL genesis allocations are copied unchanged",
  );

  const zpc = (draft.genesis.coins ?? []).find((coin) => coin.symbol === "ZPC");
  const liveZpc = (live.genesis.coins ?? []).find((coin) => coin.symbol === "ZPC");
  assert.ok(zpc, "the draft config has a ZPC genesis coin");
  assert.ok(liveZpc, "the live config has a ZPC genesis coin");
  assert.equal(zpc.name, "ZipCoin");
  assert.equal(zpc.decimals, 0);
  assert.equal(zpc.maxSupply, TOTAL_ZPC.toString());
  assert.equal(liveZpc.allocations.length, LIVE_ZPC_COUNT, "the live ZPC allocation set is unchanged");
  assert.equal(liveZpc.maxSupply, "1000000000", "the live ZPC cap is unchanged");

  assert.equal(zpc.allocations.length, LIVE_ZPC_COUNT + DRAFT_COUNT);
  assert.deepEqual(
    zpc.allocations.slice(0, LIVE_ZPC_COUNT),
    liveZpc.allocations,
    "the 733 live ZPC allocations come first and are unchanged",
  );

  const liveAddresses = new Set(liveZpc.allocations.map((allocation) => allocation.address));
  const draftAllocations = zpc.allocations.slice(LIVE_ZPC_COUNT);
  const draftAddresses = new Set(draftAllocations.map((allocation) => allocation.address));
  assert.equal(draftAddresses.size, DRAFT_COUNT, "every draft address is unique");
  assert.equal(zpc.allocations.length, new Set(zpc.allocations.map((allocation) => allocation.address)).size);
  for (const address of draftAddresses) {
    assert.equal(liveAddresses.has(address), false, `draft address ${address} does not overlap the live ZPC set`);
  }
  for (const allocation of draftAllocations) {
    assert.equal(isValidAddress(allocation.address), true, `${allocation.address} is a valid address`);
    assert.equal(allocation.amount, DRAFT_AMOUNT.toString(), `${allocation.address} gets 99,999,999 ZPC`);
  }

  const liveSum = liveZpc.allocations.reduce((sum, allocation) => sum + BigInt(allocation.amount), 0n);
  assert.equal(liveSum, LIVE_ZPC_SUM);
  const draftSum = draftAllocations.reduce((sum, allocation) => sum + BigInt(allocation.amount), 0n);
  assert.equal(draftSum, BigInt(DRAFT_COUNT) * DRAFT_AMOUNT);
  const total = zpc.allocations.reduce((sum, allocation) => sum + BigInt(allocation.amount), 0n);
  assert.equal(total, TOTAL_ZPC);
  assert.equal(BigInt(zpc.maxSupply), TOTAL_ZPC);

  assert.equal(readFileSync(DRAFT_CONFIG_PATH, "utf8").includes("privateKey"), false, "no key material is in the config");
});

test("the ZPC draft chain uses its own NIGHTOWL and ZPC fee wallets", () => {
  const draft = loadConfig(DRAFT_CONFIG_PATH, {});
  const live = loadConfig(LIVE_CONFIG_PATH, {});
  const nightowl = draft.fees.wallets.nightowl;
  const zpc = draft.fees.wallets.zpc;
  assert.ok(nightowl, "the draft chain has a NIGHTOWL fee wallet");
  assert.ok(zpc, "the draft chain has a ZPC fee wallet");
  assert.equal(isValidAddress(nightowl), true);
  assert.equal(isValidAddress(zpc), true);
  assert.notEqual(nightowl, zpc);
  assert.notEqual(nightowl, live.fees.wallets.nightowl);
  assert.notEqual(zpc, live.fees.wallets.zpc);
  const liveFeeAddresses = new Set(Object.values(live.fees.wallets));
  assert.equal(liveFeeAddresses.has(nightowl), false, "the NIGHTOWL fee address is not a live fee wallet");
  assert.equal(liveFeeAddresses.has(zpc), false, "the ZPC fee address is not a live fee wallet");
});

test("the ZPC draft genesis has a new hash and credits every archived draft address in state", () => {
  const draft = loadConfig(DRAFT_CONFIG_PATH, {});
  const live = loadConfig(LIVE_CONFIG_PATH, {});
  const zpc = (draft.genesis.coins ?? []).find((coin) => coin.symbol === "ZPC")!;

  const state = State.fromAllocations(draft.genesis.allocations, draft.genesis.coins ?? []);
  const liveState = State.fromAllocations(live.genesis.allocations, live.genesis.coins ?? []);
  const genesis = createGenesisBlock(draft, state);
  const liveGenesis = createGenesisBlock(live, liveState);

  assert.equal(blockHash(genesis.header), NEW_GENESIS_HASH);
  assert.notEqual(blockHash(genesis.header), blockHash(liveGenesis.header));
  assert.equal(state.coinSupply("ZPC"), TOTAL_ZPC);
  assert.equal(state.totalSupply(), liveState.totalSupply(), "NIGHTOWL supply matches the live genesis");

  for (const allocation of zpc.allocations.slice(LIVE_ZPC_COUNT)) {
    assert.equal(state.coinBalance("ZPC", allocation.address), DRAFT_AMOUNT);
  }
});

test("a ZPC holder can send with fee 0 before the fee fork, and pays 1 ZPC after it", () => {
  const config = loadConfig(DRAFT_CONFIG_PATH, {});
  const zpc = (config.genesis.coins ?? []).find((coin) => coin.symbol === "ZPC")!;
  const sender = generateKeyPair();
  const recipient = generateKeyPair();
  const miner = generateKeyPair();
  const state = State.fromAllocations(
    [],
    [
      {
        ...zpc,
        allocations: [{ address: sender.address, amount: DRAFT_AMOUNT.toString() }],
      },
    ],
  );
  const transaction = createTransaction(
    {
      to: recipient.address,
      amount: 123n,
      fee: 0n,
      nonce: 0,
      timestamp: config.genesis.timestamp + 1000,
      coin: "ZPC",
    },
    sender.privateKey,
  );
  const block: Block = {
    header: {
      version: 1,
      chainId: config.chainId,
      height: 1,
      prevHash: "0".repeat(64),
      merkleRoot: "0".repeat(64),
      stateRoot: "0".repeat(64),
      timestamp: config.genesis.timestamp + 1000,
      difficulty: config.genesis.difficulty,
      nonce: 0,
      miner: miner.address,
    },
    transactions: [transaction],
  };

  const applied = state.applyBlock(block, BigInt(config.genesis.blockReward), null);
  assert.equal(applied.fees, 0n);
  assert.equal(applied.surcharge, 0n);
  assert.equal(applied.state.coinBalance("ZPC", recipient.address), 123n);
  assert.equal(applied.state.coinBalance("ZPC", sender.address), DRAFT_AMOUNT - 123n);
  assert.equal(applied.state.nonce(sender.address), 1);
  assert.equal(applied.state.balance(miner.address), BigInt(config.genesis.blockReward));

  // The compiled fee fork at block 172,800 makes 1 ZPC the default ZPC fee.
  assert.equal(sendFeeAt(1, 0), 100_000n);
  assert.equal(sendFeeAt(172_800, 0), 1n);
});

test(
  "the local archived wallets match all 9,999 draft allocations",
  { skip: existsSync(ARCHIVE_WALLETS_PATH) ? false : "local archive wallet file is not present" },
  () => {
    const config = loadConfig(DRAFT_CONFIG_PATH, {});
    const zpc = (config.genesis.coins ?? []).find((coin) => coin.symbol === "ZPC")!;
    const amounts = new Map(zpc.allocations.map((allocation) => [allocation.address, BigInt(allocation.amount)]));
    const lines = readFileSync(ARCHIVE_WALLETS_PATH, "utf8").trimEnd().split("\n");
    assert.equal(lines.length, DRAFT_COUNT);
    assert.equal(statSync(ARCHIVE_WALLETS_PATH).mode & 0o777, 0o600, "the secret wallet file stays mode 600");
    const keysOnly = existsSync(ARCHIVE_KEYS_PATH)
      ? new Set(readFileSync(ARCHIVE_KEYS_PATH, "utf8").trimEnd().split("\n"))
      : null;

    const addresses: string[] = [];
    for (const line of lines) {
      const wallet = JSON.parse(line) as { address: string; publicKey: string; privateKey: string };
      assert.equal(publicKeyFromPrivate(wallet.privateKey), wallet.publicKey);
      assert.equal(addressFromPublicKey(wallet.publicKey), wallet.address);
      assert.equal(amounts.get(wallet.address), DRAFT_AMOUNT);
      if (keysOnly) assert.equal(keysOnly.has(wallet.privateKey), true, "the keys-only file has the same key");
      addresses.push(wallet.address);
    }
    assert.equal(new Set(addresses).size, DRAFT_COUNT);
    assert.deepEqual(addresses, [...addresses].sort(), "the wallet file is sorted by address");
  },
);

test(
  "the local fee wallet key file matches the new fee addresses",
  { skip: existsSync(FEE_WALLET_KEYS_PATH) ? false : "local fee wallet key file is not present" },
  () => {
    const draft = loadConfig(DRAFT_CONFIG_PATH, {});
    const raw = JSON.parse(readFileSync(FEE_WALLET_KEYS_PATH, "utf8")) as {
      chainId: string;
      wallets: Record<"nightowl" | "zpc", { address: string; publicKey: string; privateKey: string }>;
    };
    assert.equal(raw.chainId, draft.chainId);
    assert.equal(statSync(FEE_WALLET_KEYS_PATH).mode & 0o777, 0o600, "the fee wallet key file stays mode 600");
    for (const asset of ["nightowl", "zpc"] as const) {
      const wallet = raw.wallets[asset];
      assert.ok(wallet, `the key file has a ${asset} wallet`);
      assert.equal(wallet.address, draft.fees.wallets[asset]);
      assert.equal(publicKeyFromPrivate(wallet.privateKey), wallet.publicKey);
      assert.equal(addressFromPublicKey(wallet.publicKey), wallet.address);
    }
  },
);
