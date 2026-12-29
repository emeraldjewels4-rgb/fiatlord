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

test("Ember and Tide genesis funds 999 user wallets and 24 role wallets per chain with unlimited max supply", () => {
  const archive = existsSync(EMBER_TIDE_ARCHIVE)
    ? (JSON.parse(readFileSync(EMBER_TIDE_ARCHIVE, "utf8")) as WalletArchive)
    : null;
  const roleArchive = existsSync(EMBER_TIDE_ROLE_ARCHIVE)
    ? (JSON.parse(readFileSync(EMBER_TIDE_ROLE_ARCHIVE, "utf8")) as RoleWalletArchive)
    : null;
  for (const file of [EMBER_TIDE_ARCHIVE, EMBER_TIDE_ROLE_ARCHIVE]) {
    if (existsSync(file)) {
      assert.equal(statSync(file).mode & 0o777, 0o600, `${file} stays mode 600`);
    }
  }
  if (archive) {
    assert.equal(archive.funded, true, "the local user wallet archive records the genesis funding");
  }
  if (roleArchive) {
    assert.equal(roleArchive.funded, true, "the local role wallet archive records the genesis funding");
    assert.equal(roleArchive.separateFromNightowlSet, true, "role keys are in a file separate from NIGHTOWL");
    assert.equal(roleArchive.walletsPerChain, ROLE_WALLETS_PER_CHAIN, "24 role wallets per chain");
    assert.equal(roleArchive.totalWallets, ROLE_WALLETS_PER_CHAIN * 2, "48 role wallets in total");
    assert.deepEqual(
      roleArchive.rolesPerChain,
      { operator: ROLE_WALLETS_PER_ROLE, admin: ROLE_WALLETS_PER_ROLE, deployer: ROLE_WALLETS_PER_ROLE, treasury: ROLE_WALLETS_PER_ROLE },
      "six role wallets per role on each chain",
    );
    assert.equal(roleArchive.funding.walletsPerChain, ROLE_WALLETS_PER_CHAIN);
    assert.equal(roleArchive.funding.coinsPerWallet, ROLE_COINS_PER_WALLET.toString());
    assert.equal(roleArchive.funding.unitsPerWallet, ROLE_UNITS);
    assert.equal(roleArchive.funding.maxSupplyCoinsPerChain, null);
    assert.equal(roleArchive.funding.maxSupplyUnitsPerChain, null);
    assert.equal(roleArchive.funding.unlimitedMaxSupply, true);
  }

  const addressesAcrossChains = new Set<string>();
  const keysAcrossChains = new Set<string>();
  for (const key of ["ember", "tide"] as const) {
    const config = loadConfig(join(CHAIN_DIR, `${key}.config.json`), {});
    assert.equal(config.genesis.maxSupply, undefined, `${key} has unlimited max supply`);
    assert.equal(
      blockRewardAt(config, 1, 10n ** 30n),
      100_000_000n,
      `${key} pays 1 coin per block with unlimited supply`,
    );
    assert.equal(
      config.genesis.allocations.length,
      TOTAL_WALLETS_PER_CHAIN,
      `${key} has 999 user and 24 role genesis wallets`,
    );

    const addresses = new Set<string>();
    const userAddresses = new Set<string>();
    const roleAddresses = new Set<string>();
    let userAllocated = 0n;
    let roleAllocated = 0n;
    for (const allocation of config.genesis.allocations) {
      assert.equal(isValidAddress(allocation.address), true, `${key} allocation address is valid`);
      assert.equal(addresses.has(allocation.address), false, `${key} allocation addresses are unique`);
      assert.equal(
        addressesAcrossChains.has(allocation.address),
        false,
        `${key} does not reuse an Ember or Tide wallet address`,
      );
      addresses.add(allocation.address);
      addressesAcrossChains.add(allocation.address);
      if (allocation.amount === USER_UNITS) {
        userAddresses.add(allocation.address);
        userAllocated += BigInt(allocation.amount);
      } else if (allocation.amount === ROLE_UNITS) {
        roleAddresses.add(allocation.address);
        roleAllocated += BigInt(allocation.amount);
      } else {
        assert.fail(`${key} has an unexpected genesis allocation amount ${allocation.amount}`);
      }
    }
    assert.equal(userAddresses.size, USER_WALLETS_PER_CHAIN, `${key} has 999 user wallets`);
    assert.equal(roleAddresses.size, ROLE_WALLETS_PER_CHAIN, `${key} has 24 role wallets`);
    assert.equal(userAllocated, USER_ALLOCATED_COINS_PER_CHAIN * UNIT, `${key} user allocation total`);
    assert.equal(roleAllocated, ROLE_ALLOCATED_COINS_PER_CHAIN * UNIT, `${key} role allocation total`);

    const state = State.fromAllocations(config.genesis.allocations, config.genesis.coins ?? []);
    assert.equal(state.totalSupply(), TOTAL_ALLOCATED_COINS_PER_CHAIN * UNIT, `${key} genesis total supply`);
    for (const address of userAddresses) {
      assert.equal(state.balance(address), USER_COINS_PER_WALLET * UNIT, `${key} user wallet balance`);
    }
    for (const address of roleAddresses) {
      assert.equal(state.balance(address), ROLE_COINS_PER_WALLET * UNIT, `${key} role wallet balance`);
    }

    if (archive) {
      const chain = archive.chains[key];
      assert.equal(chain.chainId, config.chainId, `${key} user archive chain ID`);
      assert.equal(chain.wallets.length, USER_WALLETS_PER_CHAIN, `${key} user archive wallet count`);
      const archivedAddresses = new Set<string>();
      for (const wallet of chain.wallets) {
        assert.equal(publicKeyFromPrivate(wallet.privateKey), wallet.publicKey, `${key} user private key derives public key`);
        assert.equal(addressFromPublicKey(wallet.publicKey), wallet.address, `${key} user public key derives address`);
        assert.equal(userAddresses.has(wallet.address), true, `${key} archived user wallet is funded at genesis`);
        assert.equal(keysAcrossChains.has(wallet.privateKey), false, `${key} private keys are unique`);
        archivedAddresses.add(wallet.address);
        keysAcrossChains.add(wallet.privateKey);
      }
      assert.equal(archivedAddresses.size, USER_WALLETS_PER_CHAIN, `${key} archived user addresses are unique`);
    }

    if (roleArchive) {
      const chain = roleArchive.chains[key];
      assert.equal(chain.chainId, config.chainId, `${key} role archive chain ID`);
      assert.equal(chain.wallets.length, ROLE_WALLETS_PER_CHAIN, `${key} role archive wallet count`);
      const roleCounts: Record<string, number> = {};
      const archivedRoleAddresses = new Set<string>();
      for (const wallet of chain.wallets) {
        assert.ok(ROLE_NAMES.includes(wallet.role as (typeof ROLE_NAMES)[number]), `${key} role name`);
        assert.match(wallet.label, new RegExp(`^${key}-${wallet.role}-0[1-6]$`), `${key} role label`);
        assert.equal(publicKeyFromPrivate(wallet.privateKey), wallet.publicKey, `${key} role private key derives public key`);
        assert.equal(addressFromPublicKey(wallet.publicKey), wallet.address, `${key} role public key derives address`);
        assert.equal(roleAddresses.has(wallet.address), true, `${key} archived role wallet is funded at genesis`);
        assert.equal(addresses.has(wallet.address), true, `${key} archived role wallet uses a genesis address`);
        assert.equal(keysAcrossChains.has(wallet.privateKey), false, `${key} role private keys are unique`);
        roleCounts[wallet.role] = (roleCounts[wallet.role] ?? 0) + 1;
        archivedRoleAddresses.add(wallet.address);
        keysAcrossChains.add(wallet.privateKey);
      }
      assert.deepEqual(
        roleCounts,
        { operator: ROLE_WALLETS_PER_ROLE, admin: ROLE_WALLETS_PER_ROLE, deployer: ROLE_WALLETS_PER_ROLE, treasury: ROLE_WALLETS_PER_ROLE },
        `${key} role archive has 6 wallets per role`,
      );
      assert.equal(archivedRoleAddresses.size, ROLE_WALLETS_PER_CHAIN, `${key} archived role addresses are unique`);
    }
  }
  assert.equal(
    addressesAcrossChains.size,
    TOTAL_WALLETS_PER_CHAIN * 2,
    "all 2,046 Ember and Tide addresses are unique",
  );
  if (archive && roleArchive) {
    assert.equal(
      keysAcrossChains.size,
      TOTAL_WALLETS_PER_CHAIN * 2,
      "all 2,046 Ember and Tide private keys are unique",
    );
  }
});

test("Ember and Tide role wallets are separate from the NIGHTOWL wallet set", () => {
  const nightowlIndex = join(CHAIN_DIR, "keys", "generated", "drughub", "index.csv");
  if (!existsSync(EMBER_TIDE_ROLE_ARCHIVE) || !existsSync(nightowlIndex)) return;
  const roleArchive = JSON.parse(readFileSync(EMBER_TIDE_ROLE_ARCHIVE, "utf8")) as RoleWalletArchive;
  const [header, ...rows] = readFileSync(nightowlIndex, "utf8").trim().split("\n");
  const columns = header!.split(",");
  const nightowlAddresses = new Set<string>();
  const nightowlPrivateKeys = new Set<string>();
  for (const row of rows) {
    const values = row.split(",");
    for (const column of ["nightowl_address", "evm_chain_address"]) {
      const address = values[columns.indexOf(column)];
      if (address) nightowlAddresses.add(address);
    }
    for (const column of ["nightowl_file", "evm_file"]) {
      const file = values[columns.indexOf(column)];
      if (!file) continue;
      const wallet = JSON.parse(readFileSync(join(CHAIN_DIR, "..", file), "utf8")) as {
        address?: string;
        privateKey?: string;
      };
      if (wallet.address) nightowlAddresses.add(wallet.address);
      if (wallet.privateKey) nightowlPrivateKeys.add(wallet.privateKey);
    }
  }
  assert.ok(nightowlAddresses.size > 0, "the NIGHTOWL wallet set has public addresses");
  assert.ok(nightowlPrivateKeys.size > 0, "the NIGHTOWL wallet set has private keys");

  const roleAddresses = new Set<string>();
  const rolePrivateKeys = new Set<string>();
  for (const key of ["ember", "tide"] as const) {
    for (const wallet of roleArchive.chains[key].wallets) {
      assert.equal(
        nightowlAddresses.has(wallet.address),
        false,
        `${key} role address is not reused from the NIGHTOWL set`,
      );
      assert.equal(
        nightowlPrivateKeys.has(wallet.privateKey),
        false,
        `${key} role private key is not reused from the NIGHTOWL set`,
      );
      roleAddresses.add(wallet.address);
      rolePrivateKeys.add(wallet.privateKey);
    }
  }
  assert.equal(roleAddresses.size, ROLE_WALLETS_PER_CHAIN * 2, "all 48 role addresses are unique");
  assert.equal(rolePrivateKeys.size, ROLE_WALLETS_PER_CHAIN * 2, "all 48 role private keys are unique");
});

test("Ember and Tide configs have pinned genesis hashes", async () => {
  for (const [key, expectedHash] of [
    ["ember", "0000051f53ffb83ddd8b1edf70f5928715fd9ce690a97eb171a78c25a94663d0"],
    ["tide", "00000be4aa91b40cf66cbf9bdb91528b98b1fcb2a24201f8e8293d952786fae4"],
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
