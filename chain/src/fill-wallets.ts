// Fill user wallets from admin wallets, in batches, on a local chain.
//
// Coins can only come from block rewards. One mining wallet mines every block
// and supplies refills. When an admin is empty, the mining wallet sends it a
// refill; the admin then pays its share of the batch. Admins take turns in
// order, and each batch of sends lands in one block. Refills are constant and
// continuous: block rewards never halve. The requested empty-wallet delay is
// 0.00001 seconds, but Node clamps setTimeout delays below 1 ms to 1 ms, so the
// real wait is 1 ms; it is still far below one second.
//
// The CLI wrapper is scripts/fill-wallets.mjs.

import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Chain } from "./chain.ts";
import { CHAIN_PROFILES } from "./chain-profiles.ts";
import type { ChainProfile, ChainProfileKey } from "./chain-profiles.ts";
import { defaultConfig, DEFAULT_NIGHTOWL_FEE_WALLET } from "./config.ts";
import { generateKeyPair } from "./crypto.ts";
import { minimumFeeForProfile } from "./fee-policy.ts";
import { silentLogger } from "./log.ts";
import { Mempool } from "./mempool.ts";
import { Miner } from "./miner.ts";
import { createTransaction } from "./tx.ts";
import type { WalletFile } from "./wallet.ts";
import { readWallet } from "./wallet.ts";

export const UNIT = 100_000_000n; // 8 decimals: 1 native coin
export const FEE = 1_000_000n; // 0.01 NIGHTOWL on the legacy Entangle local chain

const FILL_PROFILES: Readonly<Record<ChainProfileKey, ChainProfile>> = {
  entangle: CHAIN_PROFILES["loveriver-entangle-1"]!,
  ember: CHAIN_PROFILES["loveriver-ember-1"]!,
  tide: CHAIN_PROFILES["loveriver-tide-1"]!,
};

export function fillProfile(name: string | undefined): ChainProfile {
  const key = String(name ?? "entangle").toLowerCase();
  if (!Object.hasOwn(FILL_PROFILES, key)) {
    throw new Error(`fill-wallets needs profile entangle, ember or tide; got ${JSON.stringify(name)}`);
  }
  return FILL_PROFILES[key as ChainProfileKey];
}

export function fillFeeForProfile(profile: ChainProfile): bigint {
  return profile.key === "entangle" ? FEE : minimumFeeForProfile(profile);
}
/** Requested delay before an empty wallet is refilled: 0.00001 seconds. */
export const REFILL_DELAY_SECONDS = 0.00001;
export const REFILL_DELAY_MS = REFILL_DELAY_SECONDS * 1000; // 0.01 ms requested
/** Node setTimeout clamps any delay below 1 ms to 1 ms. */
export const NODE_TIMER_MIN_MS = 1;
/** Real timer delay: the requested 0.00001 s is clamped to Node's 1 ms minimum. */
export const REFILL_TIMER_MS = Math.max(REFILL_DELAY_MS, NODE_TIMER_MIN_MS);
/** Refills must start in less than one second, so a wallet never stays empty for a second. */
export const MAX_EMPTY_SECONDS = 1;
if (!(REFILL_TIMER_MS > 0 && REFILL_TIMER_MS < MAX_EMPTY_SECONDS * 1000)) {
  throw new Error("REFILL_TIMER_MS must be positive and less than one second");
}

export async function waitForRefillDelay(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, REFILL_TIMER_MS));
}

export type RefillWaiter = (delayMs: number) => Promise<void>;

/** Shared rule: wait only when the balance reaches 0. Returns true when it waited. */
export async function waitForEmptyRefill(
  balance: bigint,
  wait: RefillWaiter = waitForRefillDelay,
): Promise<boolean> {
  if (balance !== 0n) return false;
  await wait(REFILL_TIMER_MS);
  return true;
}

export interface FillOptions {
  /** Optional total supply cap in units. */
  cap?: bigint;
  /** Optional starting balances by address, in units. */
  initialBalances?: Record<string, bigint>;
  /** Optional wait used when a wallet reaches zero; defaults to the real timer. */
  wait?: RefillWaiter;
  /** Maximum amount an emptied admin wallet is topped up to, in units. */
  refillTarget?: bigint;
  /** Amount each user wallet receives, in units. */
  perWallet: bigint;
  /** User wallets per block. */
  batchSize: number;
  userCount: number;
  adminCount: number;
  /** Directory with `operators/` and `users/` wallet files. */
  walletDir: string;
  /** Chain data directory. A temp directory is used when omitted. */
  dataDir?: string;
  /** Compiled chain profile; defaults to entangle. */
  profile?: ChainProfileKey;
  /** Called once per filled batch. */
  log?: (line: string) => void;
}

export interface FillResult {
  users: WalletFile[];
  admins: WalletFile[];
  /** Final balance of each user wallet, in the same order as `users`. */
  balances: bigint[];
  /** Final balance of each admin wallet, in the same order as `admins`. */
  adminBalances: bigint[];
  filled: number;
  refills: number;
  blocks: number;
  supply: bigint;
  capWalletBalance: bigint;
}

export function formatUnits(amount: bigint, decimals = 8): string {
  const unit = 10n ** BigInt(decimals);
  const whole = amount / unit;
  const fraction = (amount % unit).toString().padStart(decimals, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : `${whole}`;
}

export async function fillWallets(options: FillOptions): Promise<FillResult> {
  const { cap, perWallet, batchSize, userCount, adminCount, walletDir } = options;
  const profile = fillProfile(options.profile);
  const symbol = profile.nativeCoin.symbol;
  const decimals = profile.nativeCoin.decimals;
  const unit = 10n ** BigInt(decimals);
  const fee = fillFeeForProfile(profile);
  const dataDir = options.dataDir ?? (await mkdtemp(join(tmpdir(), "loveriver-fill-")));
  const log = options.log ?? (() => {});
  const wait = options.wait ?? waitForRefillDelay;

  if (!Number.isInteger(batchSize) || batchSize < 1) throw new Error("batchSize must be at least 1");
  for (const amount of Object.values(options.initialBalances ?? {})) {
    if (amount < 0n) throw new Error("initialBalances must be non-negative");
  }
  const refillTarget = options.refillTarget ?? BigInt(batchSize) * (perWallet + fee);
  if (refillTarget <= 0n) throw new Error("refillTarget must be positive");

  const config = defaultConfig();
  config.chainId = profile.chainId;
  config.nativeCoin = { ...profile.nativeCoin };
  config.evm = { ...config.evm, enabled: false, chainId: profile.evmChainId };
  config.fees = {
    ...config.fees,
    enabled: false,
    wallets: { [symbol.toLowerCase()]: DEFAULT_NIGHTOWL_FEE_WALLET },
    burnAddresses: {},
  };
  config.dataDir = dataDir;
  config.genesis = {
    ...config.genesis,
    timestamp: Date.now() - 3_600_000,
    difficulty: 2,
    minDifficulty: 1,
    blockTimeMs: 1000,
    // Keep the opening difficulty for the whole run, so a block is instant. The
    // retarget would otherwise slow the chain to one block per second.
    retargetInterval: 1_000_000,
    blockReward: unit.toString(), // 1 native coin per block
    halvingInterval: 0, // continuous refills: rewards never halve
    ...(cap === undefined ? {} : { maxSupply: cap.toString() }),
    allocations: Object.entries(options.initialBalances ?? {})
      .filter(([, amount]) => amount > 0n)
      .map(([address, amount]) => ({ address, amount: amount.toString() })),
  };
  // Leave the chain uncapped when no cap is requested; defaultConfig() may set one.
  if (cap === undefined) delete config.genesis.maxSupply;
  config.p2p = { ...config.p2p, host: "127.0.0.1", port: 0, peers: [] };
  config.rpc = { ...config.rpc, host: "127.0.0.1", port: 0, mineEnabled: false };
  config.mining = { ...config.mining, enabled: false, minerKey: null };

  const adminFiles = (await readdir(join(walletDir, "operators"))).sort().slice(0, adminCount);
  const userFiles = (await readdir(join(walletDir, "users"))).sort().slice(0, userCount);
  const admins = adminFiles.map((name) => readWallet(join(walletDir, "operators", name)));
  const users = userFiles.map((name) => readWallet(join(walletDir, "users", name)));
  if (admins.length !== adminCount) throw new Error(`found ${admins.length} admin wallets, need ${adminCount}`);
  if (users.length !== userCount) throw new Error(`found ${users.length} user wallets, need ${userCount}`);

  const chain = await Chain.open(config, { log: silentLogger });
  const mempool = new Mempool(5000);
  const capWallet = generateKeyPair();
  let blocksMined = 0;

  // Sends that wait for the next block need the next nonce, not the state nonce.
  const pendingNonces = new Map<string, number>();
  function nonceFor(address: string): number {
    const used = pendingNonces.get(address) ?? 0;
    pendingNonces.set(address, used + 1);
    return chain.stateView.nonce(address) + used;
  }

  /** Mine one block to the cap wallet, which includes every pending transfer. */
  async function mineBlock(): Promise<void> {
    const miner = new Miner(chain, mempool, capWallet.address, { log: silentLogger });
    const block = await miner.mineOnce();
    if (!block) throw new Error("mining was interrupted");
    blocksMined += 1;
    pendingNonces.clear();
  }

  function send(from: { address: string; privateKey: string }, to: string, amount: bigint): void {
    const tx = createTransaction(
      { to, amount, fee, nonce: nonceFor(from.address), timestamp: Date.now() },
      from.privateKey,
      symbol,
    );
    mempool.add(tx, chain.stateView);
  }

  /** Send `amount` from the mining wallet, mining first if it is short. */
  async function payFromMiningWallet(to: string, amount: bigint): Promise<number> {
    let mined = 0;
    while (chain.stateView.balance(capWallet.address) < amount + fee) {
      if (cap !== undefined && chain.stateView.totalSupply() >= cap) {
        throw new Error(
          `supply is at the cap of ${formatUnits(cap, decimals)} ${symbol}; the mining wallet cannot pay`,
        );
      }
      await mineBlock();
      mined += 1;
    }
    send(capWallet, to, amount);
    await mineBlock();
    return mined + 1;
  }

  /** Top up an empty admin to `target` after the 0.00001 second refill delay. */
  async function refill(admin: WalletFile, target: bigint): Promise<number> {
    let mined = 0;
    while (chain.stateView.balance(admin.address) < target) {
      const balance = chain.stateView.balance(admin.address);
      await waitForEmptyRefill(balance, wait);
      mined += await payFromMiningWallet(admin.address, target - balance);
    }
    return mined;
  }

  let refills = 0;
  let filled = 0;
  let balances: bigint[] = [];
  let adminBalances: bigint[] = [];
  let supply = 0n;
  let capWalletBalance = 0n;
  try {
    for (let start = 0; start < users.length; start += batchSize) {
      const batch = users.slice(start, start + batchSize);

      // Split the batch between the admins, in order.
      const groups = new Map<WalletFile, WalletFile[]>();
      for (const [offset, user] of batch.entries()) {
        const admin = admins[(start + offset) % admins.length]!;
        const group = groups.get(admin) ?? [];
        group.push(user);
        groups.set(admin, group);
      }

      // Top up each short admin to its maximum target before any send, so no
      // refill block carries a batch send.
      let mined = 0;
      for (const [admin, group] of groups) {
        const need = BigInt(group.length) * (perWallet + fee);
        if (chain.stateView.balance(admin.address) < need) {
          const target = refillTarget > need ? refillTarget : need;
          mined += await refill(admin, target);
          refills += 1;
        }
      }

      for (const [admin, group] of groups) {
        for (const user of group) send(admin, user.address, perWallet);
      }
      await mineBlock();
      filled += batch.length;

      const first = String(start + 1).padStart(3, "0");
      const last = String(start + batch.length).padStart(3, "0");
      log(
        `#${first}-${last} ${batch.length} wallets in block ${chain.height}` +
          ` (${formatUnits(perWallet, decimals)} ${symbol} each)` +
          (mined > 0 ? ` (refilled admins with ${mined} blocks)` : "") +
          (cap === undefined
            ? ` | supply ${formatUnits(chain.stateView.totalSupply(), decimals)} ${symbol} (no cap)`
            : ` | supply ${formatUnits(chain.stateView.totalSupply(), decimals)} of ${formatUnits(cap, decimals)} ${symbol}`),
      );
    }

    balances = users.map((user) => chain.stateView.balance(user.address));
    adminBalances = admins.map((admin) => chain.stateView.balance(admin.address));
    supply = chain.stateView.totalSupply();
    capWalletBalance = chain.stateView.balance(capWallet.address);
  } finally {
    await chain.close();
  }

  const short = users.filter((user, index) => balances[index] !== perWallet);
  if (short.length > 0) {
    throw new Error(`not filled: ${short.map((user) => user.label).join(", ")}`);
  }

  return {
    users,
    admins,
    balances,
    adminBalances,
    filled,
    refills,
    blocks: blocksMined,
    supply,
    capWalletBalance,
  };
}
