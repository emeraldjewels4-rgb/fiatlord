// Fill user wallets from admin wallets, in batches, on a local chain.
//
// Coins can only come from block rewards. One mining wallet mines every block
// and supplies refills. When an admin is empty, the mining wallet sends it a
// refill; the admin then pays its share of the batch. Admins take turns in
// order, and each batch of sends lands in one block. Refills are finite: the
// block reward halves every halving interval until it reaches 0, then the
// mining wallet cannot refill further.
//
// The CLI wrapper is scripts/fill-wallets.mjs.

import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { blockRewardAt } from "./block.ts";
import { Chain } from "./chain.ts";
import { defaultConfig } from "./config.ts";
import { generateKeyPair } from "./crypto.ts";
import { silentLogger } from "./log.ts";
import { Mempool } from "./mempool.ts";
import { Miner } from "./miner.ts";
import { createTransaction } from "./tx.ts";
import type { WalletFile } from "./wallet.ts";
import { readWallet } from "./wallet.ts";

export const UNIT = 100_000_000n; // 8 decimals: 1 NIGHTOWL
export const FEE = 1_000_000n; // 0.01 NIGHTOWL
export const REWARD_HALVING_INTERVAL = 100; // blocks per reward halving

export interface FillOptions {
  /** Optional total supply cap in units. */
  cap?: bigint;
  /** Blocks per reward halving. Default: REWARD_HALVING_INTERVAL. */
  halvingInterval?: number;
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

export function formatUnits(amount: bigint): string {
  const whole = amount / UNIT;
  const fraction = (amount % UNIT).toString().padStart(8, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : `${whole}`;
}

export async function fillWallets(options: FillOptions): Promise<FillResult> {
  const {
    cap,
    perWallet,
    batchSize,
    userCount,
    adminCount,
    walletDir,
    halvingInterval = REWARD_HALVING_INTERVAL,
  } = options;
  const dataDir = options.dataDir ?? (await mkdtemp(join(tmpdir(), "nightowl-fill-")));
  const log = options.log ?? (() => {});

  if (!Number.isInteger(batchSize) || batchSize < 1) throw new Error("batchSize must be at least 1");
  if (!Number.isInteger(halvingInterval) || halvingInterval < 1) {
    throw new Error("halvingInterval must be at least 1");
  }

  const config = defaultConfig();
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
    blockReward: UNIT.toString(), // 1 NIGHTOWL per block
    halvingInterval, // halves each interval until the reward reaches 0
    ...(cap === undefined ? {} : { maxSupply: cap.toString() }),
    allocations: [],
  };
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
      { to, amount, fee: FEE, nonce: nonceFor(from.address), timestamp: Date.now() },
      from.privateKey,
    );
    mempool.add(tx, chain.stateView);
  }

  /** Send `amount` from the mining wallet, mining first if it is short. */
  async function payFromMiningWallet(to: string, amount: bigint): Promise<number> {
    let mined = 0;
    while (chain.stateView.balance(capWallet.address) < amount + FEE) {
      if (cap !== undefined && chain.stateView.totalSupply() >= cap) {
        throw new Error(`supply is at the cap of ${formatUnits(cap)} NIGHTOWL; the mining wallet cannot pay`);
      }
      const nextHeight = chain.height + 1;
      if (blockRewardAt(chain.config, nextHeight, chain.stateView.totalSupply()) === 0n) {
        throw new Error(
          `block reward reached 0 at height ${nextHeight}; the mining wallet cannot refill`,
        );
      }
      await mineBlock();
      mined += 1;
    }
    send(capWallet, to, amount);
    await mineBlock();
    return mined + 1;
  }

  /** Refill an admin from the mining wallet until it holds `target`. */
  async function refill(admin: WalletFile, target: bigint): Promise<number> {
    let mined = 0;
    while (chain.stateView.balance(admin.address) < target) {
      mined += await payFromMiningWallet(
        admin.address,
        target - chain.stateView.balance(admin.address),
      );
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

      // Top up each admin before any send, so no refill block carries a batch send.
      let mined = 0;
      for (const [admin, group] of groups) {
        const need = BigInt(group.length) * (perWallet + FEE);
        if (chain.stateView.balance(admin.address) < need) {
          mined += await refill(admin, need);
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
          ` (${formatUnits(perWallet)} NIGHTOWL each)` +
          (mined > 0 ? ` (refilled admins with ${mined} blocks)` : "") +
          (cap === undefined
            ? ` | supply ${formatUnits(chain.stateView.totalSupply())} NIGHTOWL (no cap)`
            : ` | supply ${formatUnits(chain.stateView.totalSupply())} of ${formatUnits(cap)}`),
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
