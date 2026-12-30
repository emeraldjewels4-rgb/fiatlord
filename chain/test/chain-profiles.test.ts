import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CHAIN_PROFILES, chainProfile, resolveChainProfile } from "../src/chain-profiles.ts";
import { blockRewardAt } from "../src/block.ts";
import { loadConfig } from "../src/config.ts";
import type { ChainConfig } from "../src/config.ts";
import {
  addressFromPublicKey,
  generateKeyPair,
  isValidAddress,
  publicKeyFromPrivate,
} from "../src/crypto.ts";
import { Mempool } from "../src/mempool.ts";
import { minerFor, openChain } from "./helpers.ts";
import {
  blockVersionForProfile,
  feePolicyForProfile,
  feePolicyHashForProfile,
  minimumFeeForProfile,
  sendFeeForProfile,
  splitStartHeight,
} from "../src/fee-policy.ts";
import {
  NIGHTOWL_BLOCK_VERSION,
  NIGHTOWL_FORK_HEIGHT,
  NIGHTOWL_LEGACY_BLOCK_VERSION,
  NIGHTOWL_MINIMUM_FEE,
  nightowlFeePolicyHash,
  setNightowlForkHeightForTests,
} from "../src/nightowl-fork.ts";
import { State, minimumFeeForTransaction } from "../src/state.ts";

const CHAIN_DIR = join(import.meta.dirname, "..");
const EMBER_TIDE_ARCHIVE = join(CHAIN_DIR, "..", ".archives", "ember-tide-wallets-2026-12-29.json");
const EMBER_TIDE_ROLE_ARCHIVE = join(CHAIN_DIR, "..", ".archives", "ember-tide-role-wallets-2026-12-29.json");
const UNIT = 100_000_000n;
const USER_WALLETS_PER_CHAIN = 999;
const USER_COINS_PER_WALLET = 9_999_999n;
const USER_ALLOCATED_COINS_PER_CHAIN = 9_989_999_001n;
const ROLE_WALLETS_PER_CHAIN = 24;
const ROLE_WALLETS_PER_ROLE = 6;
const ROLE_COINS_PER_WALLET = 999_999_999n;
const ROLE_ALLOCATED_COINS_PER_CHAIN = 23_999_999_976n;
const TOTAL_WALLETS_PER_CHAIN = 1_023;
const TOTAL_ALLOCATED_COINS_PER_CHAIN = 33_989_998_977n;
const USER_UNITS = (USER_COINS_PER_WALLET * UNIT).toString();
const ROLE_UNITS = (ROLE_COINS_PER_WALLET * UNIT).toString();
const ROLE_NAMES = ["operator", "admin", "deployer", "treasury"] as const;

interface ArchivedWallet {
  address: string;
  publicKey: string;
  privateKey: string;
}

interface WalletArchive {
  funded: boolean;
  chains: Record<"ember" | "tide", { chainId: string; wallets: ArchivedWallet[] }>;
}

interface ArchivedRoleWallet extends ArchivedWallet {
  label: string;
  role: string;
}

interface RoleWalletArchive {
  funded: boolean;
  walletsPerChain: number;
  totalWallets: number;
  rolesPerChain: Record<string, number>;
  separateFromNightowlSet: boolean;
  chains: Record<"ember" | "tide", { chainId: string; wallets: ArchivedRoleWallet[] }>;
  funding: {
    walletsPerChain: number;
    rolesPerChain: Record<string, number>;
    coinsPerWallet: string;
    unitsPerWallet: string;
    maxSupplyCoinsPerChain: string | null;
    maxSupplyUnitsPerChain: string | null;
    unlimitedMaxSupply: boolean;
  };
}

test("compiled chain profiles have distinct identities and local chain IDs use the Entangle fallback", () => {
  assert.deepEqual(
    [CHAIN_PROFILES["loveriver-entangle-1"]?.key, CHAIN_PROFILES["loveriver-ember-1"]?.key, CHAIN_PROFILES["loveriver-tide-1"]?.key],
    ["entangle", "ember", "tide"],
  );
  assert.equal(chainProfile("ember")?.chainId, "loveriver-ember-1");
  assert.equal(chainProfile("tide")?.chainId, "loveriver-tide-1");
  assert.deepEqual(chainProfile("ember")?.nativeCoin, { name: "Ember", symbol: "EMBR", decimals: 8 });
  assert.deepEqual(chainProfile("tide")?.nativeCoin, { name: "Tide", symbol: "TIDE", decimals: 8 });
  assert.equal(chainProfile("loveriver-entangle-zpc-1")?.chainId, "loveriver-entangle-zpc-1");
  assert.equal(chainProfile("loveriver-not-a-chain-1"), undefined);
  for (const chainId of ["drughub-local-1", "loveriver-entangle-test-1", "loveriver-entangle-rehearsal-3"]) {
    const local = resolveChainProfile({ chainId, evm: { chainId: 7712 } } as ChainConfig);
    assert.equal(local.key, "entangle", chainId);
    assert.equal(local.chainId, chainId);
    assert.equal(local.nativeCoin.symbol, "NIGHTOWL");
    assert.equal(splitStartHeight(local), NIGHTOWL_FORK_HEIGHT);
    assert.equal(blockVersionForProfile(local, 1), NIGHTOWL_LEGACY_BLOCK_VERSION);
  }
});

test("Ember and Tide configs match the live 21,000,000-cap launch allocation", async () => {
  for (const key of ["ember", "tide"] as const) {
    const config = loadConfig(join(CHAIN_DIR, `${key}.config.json`), {});
    assert.equal(config.genesis.maxSupply, "2100000000000000", `${key} has the 21,000,000 coin cap`);
    assert.equal(config.genesis.halvingInterval, 10_000_000, `${key} halves every 10,000,000 blocks`);
    assert.equal(config.genesis.blockReward, "100000000", `${key} starts at 1 coin per block`);
    assert.equal(config.genesis.allocations.length, 2, `${key} has two genesis allocations`);
    assert.deepEqual(
      config.genesis.allocations.map((allocation) => allocation.amount).sort(),
      ["5000000000000", "95000000000000"],
      `${key} has the deployment and treasury allocations`,
    );
    for (const allocation of config.genesis.allocations) {
      assert.equal(isValidAddress(allocation.address), true, `${key} allocation address is valid`);
    }
    assert.equal(
      config.genesis.allocations.reduce((sum, allocation) => sum + BigInt(allocation.amount), 0n),
      1_000_000n * UNIT,
      `${key} genesis allocation is 1,000,000 coins`,
    );
    const state = State.fromAllocations(config.genesis.allocations, config.genesis.coins ?? []);
    assert.equal(state.totalSupply(), 1_000_000n * UNIT, `${key} genesis total supply`);
    assert.equal(blockRewardAt(config, 1, 0n), 100_000_000n, `${key} first block reward is 1 coin`);
    assert.equal(blockRewardAt(config, 10_000_001, 0n), 50_000_000n, `${key} reward halves at 10,000,000 blocks`);
    assert.equal(
      blockRewardAt(config, 1, 2_100_000_000_000_000n),
      0n,
      `${key} block reward stops at the 21,000,000 cap`,
    );
  }
});

test("Ember and Tide configs have pinned genesis hashes", async () => {
  for (const [key, expectedHash] of [
    ["ember", "00363c77d5cc400d254fbc02f0efddda0c27aaf8b57b8332578f52400eec032c"],
    ["tide", "0028fa617ee3a06c2bcbbef43263a417a275b1f0637181ead02eeddb4a50b271"],
  ] as const) {
    const config = loadConfig(join(CHAIN_DIR, `${key}.config.json`), {});
    config.dataDir = await mkdtemp(join(tmpdir(), `chain-genesis-${key}-`));
    config.p2p.port = 0;
    config.rpc.port = 0;
    const chain = await openChain(config);
    try {
      assert.equal(chain.genesisHash, expectedHash, `${key} genesis hash`);
    } finally {
      await chain.close();
      await rm(config.dataDir, { recursive: true, force: true });
    }
  }
});

test("an Ember or Tide block cannot take native supply past its maxSupply", async () => {
  for (const key of ["ember", "tide"] as const) {
    const config = loadConfig(join(import.meta.dirname, "..", `${key}.config.json`), {});
    config.dataDir = await mkdtemp(join(tmpdir(), `chain-cap-${key}-`));
    config.p2p.port = 0;
    config.rpc.port = 0;
    config.genesis.coins = [];
    config.genesis.allocations = [{ address: generateKeyPair().address, amount: "101" }];
    config.genesis.maxSupply = "100";
    const chain = await openChain(config);
    try {
      const block = await minerFor(chain, new Mempool(10), generateKeyPair().address).mineOnce();
      assert.equal(block, null, `${key} block that leaves native supply above maxSupply is rejected`);
      assert.equal(chain.height, 0);
      assert.equal(chain.stateView.totalSupply(), 101n);
    } finally {
      await chain.close();
      await rm(config.dataDir, { recursive: true, force: true });
    }
  }
});

test("unknown loveriver-* chain IDs and other unknown chain IDs fail clearly", () => {
  for (const typo of ["loveriver-embr-1", "loveriver-entangle-2", "loveriver-zpc-draft-1"]) {
    assert.throws(
      () => resolveChainProfile({ chainId: typo, evm: { chainId: 7712 } } as ChainConfig),
      new RegExp(`chain id "${typo}" has no compiled chain profile`),
    );
  }
  assert.throws(
    () => resolveChainProfile({ chainId: "some-other-local-chain-1", evm: { chainId: 7712 } } as ChainConfig),
    /has no compiled chain profile/,
  );
});

test("Ember and Tide start their fee fork and version-2 blocks at block 1", () => {
  const entangle = chainProfile("entangle")!;
  const ember = chainProfile("ember")!;
  const tide = chainProfile("tide")!;

  assert.equal(splitStartHeight(entangle), NIGHTOWL_FORK_HEIGHT);
  assert.equal(splitStartHeight(ember), 1);
  assert.equal(splitStartHeight(tide), 1);

  for (const profile of [ember, tide]) {
    assert.equal(blockVersionForProfile(profile, 0), NIGHTOWL_LEGACY_BLOCK_VERSION);
    assert.equal(blockVersionForProfile(profile, 1), NIGHTOWL_BLOCK_VERSION);
    assert.equal(blockVersionForProfile(profile, 250_000), NIGHTOWL_BLOCK_VERSION);
    assert.equal(sendFeeForProfile(profile, 1), minimumFeeForProfile(profile));
    assert.equal(sendFeeForProfile(profile, 1, 0), 1n);
  }
  assert.equal(blockVersionForProfile(entangle, 1), NIGHTOWL_LEGACY_BLOCK_VERSION);
  assert.equal(blockVersionForProfile(entangle, NIGHTOWL_FORK_HEIGHT - 1), NIGHTOWL_LEGACY_BLOCK_VERSION);
  assert.equal(blockVersionForProfile(entangle, NIGHTOWL_FORK_HEIGHT), NIGHTOWL_BLOCK_VERSION);
  assert.equal(sendFeeForProfile(entangle, NIGHTOWL_FORK_HEIGHT - 1, 0), 100_000n);
  assert.equal(sendFeeForProfile(entangle, NIGHTOWL_FORK_HEIGHT, 0), 1n);

  setNightowlForkHeightForTests(7);
  try {
    assert.equal(splitStartHeight(entangle), 7);
    assert.equal(blockVersionForProfile(entangle, 7), NIGHTOWL_BLOCK_VERSION);
    assert.equal(splitStartHeight(ember), 1, "the Entangle test seam does not move Ember");
    assert.equal(splitStartHeight(tide), 1, "the Entangle test seam does not move Tide");
  } finally {
    setNightowlForkHeightForTests(null);
  }
});

test("Ember and Tide policy hashes include chain identity and keep Entangle's hash exact", () => {
  const entangle = chainProfile("entangle")!;
  const ember = chainProfile("ember")!;
  const tide = chainProfile("tide")!;
  const nativeFee = generateKeyPair().address;
  const zpcFee = generateKeyPair().address;
  const coin = { symbol: "ZPC", decimals: 0, allocations: [{ address: nativeFee }] };

  const emberPolicy = feePolicyForProfile(ember, nativeFee, [coin], { embr: nativeFee, zpc: zpcFee });
  const tidePolicy = feePolicyForProfile(tide, nativeFee, [coin], { tide: nativeFee, zpc: zpcFee });
  const entanglePolicy = feePolicyForProfile(entangle, nativeFee, [coin], { nightowl: nativeFee, zpc: zpcFee });

  assert.equal(emberPolicy.mode, "split");
  assert.equal(tidePolicy.mode, "split");
  assert.equal(emberPolicy.minimumFee, NIGHTOWL_MINIMUM_FEE);
  assert.equal(tidePolicy.minimumFee, NIGHTOWL_MINIMUM_FEE);
  assert.equal(minimumFeeForProfile(ember), NIGHTOWL_MINIMUM_FEE);
  assert.equal(minimumFeeForProfile(tide), NIGHTOWL_MINIMUM_FEE);
  assert.equal(emberPolicy.treasury, nativeFee);
  assert.equal(tidePolicy.treasury, nativeFee);
  assert.equal(emberPolicy.coinMinimumFees.ZPC, 1n);
  assert.equal(tidePolicy.coinMinimumFees.ZPC, 1n);
  assert.equal(emberPolicy.coinFeeWallets.ZPC, zpcFee);
  assert.equal(tidePolicy.coinFeeWallets.ZPC, zpcFee);
  assert.equal(minimumFeeForTransaction({ coin: "ZPC" }, emberPolicy), 1n);
  assert.equal(minimumFeeForTransaction({ coin: "ZPC" }, tidePolicy), 1n);

  assert.notEqual(emberPolicy.policyHash, tidePolicy.policyHash, "Ember and Tide must not share a policy hash");
  assert.notEqual(emberPolicy.policyHash, entanglePolicy.policyHash);
  assert.notEqual(tidePolicy.policyHash, entanglePolicy.policyHash);
  assert.equal(emberPolicy.policyHash, feePolicyHashForProfile(ember, nativeFee, [coin], { embr: nativeFee, zpc: zpcFee }));
  assert.equal(tidePolicy.policyHash, feePolicyHashForProfile(tide, nativeFee, [coin], { tide: nativeFee, zpc: zpcFee }));
  assert.equal(
    entanglePolicy.policyHash,
    nightowlFeePolicyHash(nativeFee, [coin], { nightowl: nativeFee, zpc: zpcFee }),
    "the live Entangle policy hash is unchanged",
  );
  assert.throws(
    () => feePolicyForProfile(ember, "not-an-address"),
    /the EMBR fee treasury .* is not a valid address/,
  );
});

async function withConfig<T>(body: unknown, run: (path: string) => T | Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "chain-profile-test-"));
  try {
    const path = join(directory, "chain.config.json");
    await writeFile(path, JSON.stringify(body), "utf8");
    return await run(path);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("Ember and Tide configs require their native fee wallet and keep EVM off", async () => {
  for (const [chainId, key, symbol, evmChainId] of [
    ["loveriver-ember-1", "embr", "EMBR", 7713],
    ["loveriver-tide-1", "tide", "TIDE", 7714],
  ] as const) {
    await withConfig({ chainId, fees: { wallets: { [key]: generateKeyPair().address } } }, (path) => {
      const config = loadConfig(path, {});
      assert.equal(config.chainId, chainId);
    });
    await withConfig({ chainId, fees: { wallets: { nightowl: generateKeyPair().address } } }, (path) => {
      assert.throws(
        () => loadConfig(path, {}),
        new RegExp(`fees\\.wallets\\.${key} is required for the ${symbol} fee fork`),
      );
    });
    await withConfig(
      {
        chainId,
        fees: { wallets: { [key]: generateKeyPair().address } },
        evm: { enabled: true, chainId: evmChainId },
      },
      (path) => {
        const profileKey = key === "embr" ? "ember" : "tide";
        assert.throws(
          () => loadConfig(path, {}),
          new RegExp(`evm\\.enabled is not supported for the ${profileKey} profile`),
        );
      },
    );
  }
});

test("a local wallet-script chain ID uses the default NIGHTOWL fee wallet", async () => {
  await withConfig(
    { chainId: "drughub-local-1", fees: { wallets: { nightowl: generateKeyPair().address } } },
    (path) => {
      const config = loadConfig(path, {});
      assert.equal(config.chainId, "drughub-local-1");
    },
  );
});

test("a typo loveriver-* chain ID fails clearly at config load", async () => {
  await withConfig(
    { chainId: "loveriver-embr-1", fees: { wallets: { nightowl: generateKeyPair().address } } },
    (path) => {
      assert.throws(
        () => loadConfig(path, {}),
        /chain id "loveriver-embr-1" has no compiled chain profile/,
      );
    },
  );
});
