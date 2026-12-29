/**
 * Account state.
 *
 * The chain keeps NIGHTOWL balances and per-account nonces, plus the fixed
 * genesis supply of any additional coins (for example ZPC). There are no UTXOs
 * to merge. The state root is a hash over the sorted account list and coin
 * balances, so a node that applied the same blocks arrives at the same root and
 * a block that claims a different one is rejected.
 */

import { createHash } from "node:crypto";
import { canonicalInteger } from "./encoding.ts";
import type { Hash } from "node:crypto";
import { ChainError } from "./errors.ts";
import type { EvmTransfer } from "./evm-tx.ts";
import { validateTransaction } from "./tx.ts";
import { NATIVE_SYMBOL } from "./types.ts";
import type { Account, Block, SignedTx } from "./types.ts";

const EMPTY_ACCOUNT: Account = { balance: 0n, nonce: 0 };

/** The pre-fork NIGHTOWL surcharge: an extra amount on top of the transaction fee. */
export interface LegacyFeePolicy {
  mode?: "legacy";
  wallet: string;
  nativeSymbol?: string;
  surcharge: bigint;
  activationHeight: number;
  /** Transfers to this address are removed from supply and pay no surcharge. */
  burnAddress?: string;
}

/**
 * The post-fork policy: a fee paid in the transferred coin. The base minimum
 * goes to the NIGHTOWL fee wallet and any excess goes to the coin's own fee
 * wallet. For a native transfer both shares go to the NIGHTOWL fee wallet.
 */
export interface SplitFeePolicy {
  mode: "split";
  /** Native coin symbol committed by this policy. */
  nativeSymbol?: string;
  /** Minimum fee for a native transfer. */
  minimumFee: bigint;
  minerBps: number;
  treasuryBps: number;
  /** The NIGHTOWL fee wallet; receives the base fee share in the paid coin. */
  treasury: string;
  /** Minimum fee for each genesis coin, in that coin's own smallest unit. */
  coinMinimumFees: Readonly<Record<string, bigint>>;
  /** Own fee wallet for each genesis coin; receives fee above the minimum. */
  coinFeeWallets: Readonly<Record<string, string>>;
  /** Canonical hash committed by a version-2 block header. */
  policyHash: string;
}

export type FeePolicy = LegacyFeePolicy | SplitFeePolicy;

/** The post-fork fee minimum for one transaction, in its fee coin's units. */
export function minimumFeeForTransaction(
  tx: Pick<SignedTx, "coin">,
  policy: SplitFeePolicy,
): bigint {
  if (tx.coin === undefined) return policy.minimumFee;
  const minimum = policy.coinMinimumFees[tx.coin];
  if (minimum === undefined) {
    throw new ChainError(`coin ${tx.coin} has no fee minimum in the fork policy`, "missing_coin_fee_policy");
  }
  return minimum;
}

export interface CoinSupplyGenesis {
  symbol: string;
  name?: string;
  decimals?: number;
  allocations: readonly { address: string; amount: string }[];
}

type AddressMutation = (address: string) => void;

class TrackedAccounts extends Map<string, Account> {
  private readonly onAddress: AddressMutation;
  private readonly onReset: () => void;
  /** Running sum of every account balance, kept in sync with map writes. */
  balanceTotal: bigint;

  constructor(onAddress: AddressMutation, onReset: () => void, entries?: Map<string, Account>) {
    super();
    this.onAddress = onAddress;
    this.onReset = onReset;
    this.balanceTotal = 0n;
    if (entries) {
      for (const [address, account] of entries) {
        super.set(address, account);
        this.balanceTotal += account.balance;
      }
    }
  }

  override set(address: string, account: Account): this {
    const previous = super.get(address);
    super.set(address, account);
    if (previous !== undefined) this.balanceTotal -= previous.balance;
    this.balanceTotal += account.balance;
    this.onAddress(address);
    return this;
  }

  override delete(address: string): boolean {
    const previous = super.get(address);
    const removed = super.delete(address);
    if (removed) {
      if (previous !== undefined) this.balanceTotal -= previous.balance;
      this.onAddress(address);
    }
    return removed;
  }

  override clear(): void {
    const hadEntries = this.size > 0;
    super.clear();
    this.balanceTotal = 0n;
    if (hadEntries) this.onReset();
  }
}

class TrackedCoinBalances extends Map<string, bigint> {
  private readonly onAddress: AddressMutation;
  private readonly onReset: () => void;

  constructor(onAddress: AddressMutation, onReset: () => void, entries?: Map<string, bigint>) {
    super();
    this.onAddress = onAddress;
    this.onReset = onReset;
    if (entries) {
      for (const [address, amount] of entries) super.set(address, amount);
    }
  }

  override set(address: string, amount: bigint): this {
    super.set(address, amount);
    this.onAddress(address);
    return this;
  }

  override delete(address: string): boolean {
    const removed = super.delete(address);
    if (removed) this.onAddress(address);
    return removed;
  }

  override clear(): void {
    const hadEntries = this.size > 0;
    super.clear();
    if (hadEntries) this.onReset();
  }
}

class TrackedCoinBalanceMap extends Map<string, Map<string, bigint>> {
  private readonly wrapBalances: (balances?: Map<string, bigint>) => Map<string, bigint>;
  private readonly onReset: () => void;

  constructor(
    wrapBalances: (balances?: Map<string, bigint>) => Map<string, bigint>,
    onReset: () => void,
    entries?: Map<string, Map<string, bigint>>,
  ) {
    super();
    this.wrapBalances = wrapBalances;
    this.onReset = onReset;
    if (entries) {
      for (const [symbol, balances] of entries) super.set(symbol, this.wrapBalances(balances));
    }
  }

  override set(symbol: string, balances: Map<string, bigint>): this {
    super.set(symbol, this.wrapBalances(balances));
    this.onReset();
    return this;
  }

  override delete(symbol: string): boolean {
    const removed = super.delete(symbol);
    if (removed) this.onReset();
    return removed;
  }

  override clear(): void {
    const hadEntries = this.size > 0;
    super.clear();
    if (hadEntries) this.onReset();
  }
}

interface RootEntry {
  balance: bigint;
  nonce: number;
  coinText: string;
}

interface RootCoinSymbol {
  symbol: string;
  quoted: string;
}

interface RootCache {
  entries: Map<string, RootEntry>;
  ordered: string[];
  strings: string[];
  chunks: string[];
  index: Map<string, number>;
  coinSymbols: RootCoinSymbol[];
  /** SHA-256 state just before each chunk, for incremental root hashing. */
  checkpoints: Hash[];
  /** First chunk invalidated since the last root, or Infinity when clean. */
  firstDirtyChunk: number;
  hash: string | undefined;
}

const ROOT_CHUNK_ENTRIES = 128;

function rootEntry(address: string, account: Account, coinText: string): string {
  return `[${JSON.stringify(address)},"${account.balance.toString()}",${canonicalInteger(account.nonce)}${coinText}]`;
}

export class State {
  /** Bridge authority address; only this address may sign bridge mint transactions. */
  readonly bridgeAuthority: string | null;
  /**
   * Balances and nonces by address. Read through `get`, write through `credit`
   * and `applyTx`; the map is exposed so readers such as the API can count or
   * iterate accounts without copying.
   */
  readonly accounts: Map<string, Account>;
  /**
   * Non-native coin balances: symbol -> address -> base units. Every configured
   * coin has an entry, even when every balance is zero.
   */
  readonly coinBalances: Map<string, Map<string, bigint>>;

  private rootCache: RootCache | undefined;
  private readonly rootDirty: Set<string>;
  private readonly trackedAccounts: TrackedAccounts;

  constructor(
    accounts?: Map<string, Account>,
    coinBalances?: Map<string, Map<string, bigint>>,
    bridgeAuthority: string | null = null,
  ) {
    this.bridgeAuthority = bridgeAuthority;
    this.rootDirty = new Set();
    this.trackedAccounts = new TrackedAccounts(
      (address) => this.markRootAddress(address),
      () => this.resetRootCache(),
      accounts,
    );
    this.accounts = this.trackedAccounts;
    const wrapBalances = (balances?: Map<string, bigint>): Map<string, bigint> =>
      new TrackedCoinBalances(
        (address) => this.markRootAddress(address),
        () => this.resetRootCache(),
        balances,
      );
    this.coinBalances = new TrackedCoinBalanceMap(
      wrapBalances,
      () => this.resetRootCache(),
      coinBalances,
    );
  }

  static fromAllocations(
    allocations: readonly { address: string; amount: string }[],
    coins: readonly CoinSupplyGenesis[] = [],
    bridgeAuthority: string | null = null,
  ): State {
    const state = new State(undefined, undefined, bridgeAuthority);
    for (const allocation of allocations) {
      state.credit(allocation.address, BigInt(allocation.amount));
    }
    for (const coin of coins) {
      if (state.coinBalances.has(coin.symbol)) {
        throw new ChainError(`duplicate genesis coin ${coin.symbol}`, "bad_coin");
      }
      state.coinBalances.set(coin.symbol, new Map());
      for (const allocation of coin.allocations) {
        state.creditCoin(coin.symbol, allocation.address, BigInt(allocation.amount));
      }
    }
    return state;
  }

  /** Every write below stores a fresh account object; coin maps are copied here. */
  clone(): State {
    return new State(this.accounts, this.coinBalances, this.bridgeAuthority);
  }

  get(address: string): Account {
    const found = this.accounts.get(address) ?? EMPTY_ACCOUNT;
    return { balance: found.balance, nonce: found.nonce };
  }

  balance(address: string): bigint {
    return (this.accounts.get(address) ?? EMPTY_ACCOUNT).balance;
  }

  nonce(address: string): number {
    return (this.accounts.get(address) ?? EMPTY_ACCOUNT).nonce;
  }

  hasCoin(symbol: string): boolean {
    return this.coinBalances.has(symbol);
  }

  coinSymbols(): string[] {
    return [...this.coinBalances.keys()];
  }

  coinBalance(symbol: string, address: string): bigint {
    return this.coinBalances.get(symbol)?.get(address) ?? 0n;
  }

  /** All non-zero coin balances of one address, by symbol. */
  coinsOf(address: string): Record<string, bigint> {
    const out: Record<string, bigint> = {};
    for (const [symbol, balances] of this.coinBalances) {
      const amount = balances.get(address) ?? 0n;
      if (amount > 0n) out[symbol] = amount;
    }
    return out;
  }

  credit(address: string, amount: bigint): void {
    if (amount < 0n) throw new ChainError("cannot credit a negative amount", "bad_amount");
    if (amount === 0n && !this.accounts.has(address)) return;
    const current = this.accounts.get(address) ?? EMPTY_ACCOUNT;
    this.accounts.set(address, { balance: current.balance + amount, nonce: current.nonce });
  }

  creditCoin(symbol: string, address: string, amount: bigint): void {
    if (amount < 0n) throw new ChainError("cannot credit a negative amount", "bad_amount");
    const balances = this.coinBalances.get(symbol);
    if (!balances) throw new ChainError(`unknown coin ${symbol}`, "unknown_coin");
    if (amount === 0n) return;
    balances.set(address, (balances.get(address) ?? 0n) + amount);
  }

  debitCoin(symbol: string, address: string, amount: bigint): void {
    if (amount < 0n) throw new ChainError("cannot debit a negative amount", "bad_amount");
    const balances = this.coinBalances.get(symbol);
    if (!balances) throw new ChainError(`unknown coin ${symbol}`, "unknown_coin");
    const current = balances.get(address) ?? 0n;
    if (current < amount) {
      throw new ChainError(
        `insufficient ${symbol} funds: balance ${current} < ${amount}`,
        "insufficient_funds",
      );
    }
    const next = current - amount;
    if (next === 0n) balances.delete(address);
    else balances.set(address, next);
  }

  coinSupply(symbol: string): bigint {
    let total = 0n;
    for (const amount of this.coinBalances.get(symbol)?.values() ?? []) total += amount;
    return total;
  }

  /**
   * Validates and applies one transaction against this state. Throws ChainError
   * - bad signature, wrong nonce, insufficient funds - without changing
   * anything it has not already applied.
   */
  applyTx(tx: SignedTx, feePolicy?: FeePolicy | null): void {
    validateTransaction(tx, this, { feeInCoin: feePolicy?.mode === "split", bridgeAuthority: this.bridgeAuthority });
    if (feePolicy?.mode === "split") {
      this.executeSplit(tx, feePolicy);
      return;
    }
    const burning =
      tx.coin === undefined &&
      feePolicy?.burnAddress !== undefined &&
      tx.to === feePolicy.burnAddress;
    const paid = this.execute(tx, burning ? 0n : (feePolicy?.surcharge ?? 0n), burning);
    if (!burning && paid.surcharge > 0n && feePolicy) {
      this.credit(feePolicy.wallet, paid.surcharge);
    }
  }

  /**
   * Applies one EVM transfer under the split policy: debit amount plus fee,
   * advance the sender's nonce, credit the recipient and divide the fee.
   */
  private executeEvmSplit(
    transfer: EvmTransfer,
    policy: SplitFeePolicy,
  ): { fee: bigint; miner: bigint; treasury: bigint } {
    const sender = this.accounts.get(transfer.from) ?? EMPTY_ACCOUNT;
    if (transfer.nonce !== sender.nonce) {
      throw new ChainError(
        `EVM transfer nonce ${transfer.nonce} does not match account nonce ${sender.nonce}`,
        "bad_nonce",
      );
    }
    if (transfer.fee < policy.minimumFee) {
      throw new ChainError(
        `EVM transfer fee ${transfer.fee} is below the ${policy.minimumFee} ${policy.nativeSymbol ?? NATIVE_SYMBOL} minimum`,
        "fee_below_minimum",
      );
    }
    const cost = transfer.amount + transfer.fee;
    if (sender.balance < cost) {
      throw new ChainError(
        `insufficient funds: ${transfer.from} cannot pay ${cost}`,
        "insufficient_funds",
      );
    }

    this.accounts.set(transfer.from, {
      balance: sender.balance - cost,
      nonce: sender.nonce + 1,
    });
    this.credit(transfer.to, transfer.amount);
    if (transfer.fee > 0n) this.credit(policy.treasury, transfer.fee);
    return { fee: transfer.fee, miner: 0n, treasury: transfer.fee };
  }

  /**
   * Applies a transaction that has already been validated. The protocol fee is
   * on top of the transaction's own fee and is returned separately so the
   * block can credit it to the fee wallet.
   */
  private execute(
    tx: SignedTx,
    surcharge: bigint,
    burning = false,
  ): { fee: bigint; surcharge: bigint } {
    const sender = this.accounts.get(tx.from) ?? EMPTY_ACCOUNT;
    const amount = BigInt(tx.amount);
    const fee = BigInt(tx.fee);
    const coin = tx.coin;

    if (tx.bridge === "mint" && coin !== undefined) {
      // Mint: credit coin to recipient; fee in NIGHTOWL paid by bridge authority.
      const nextBalance = sender.balance - fee - surcharge;
      if (nextBalance < 0n) {
        throw new ChainError(
          `insufficient funds: ${tx.from} cannot pay ${fee}`,
          "insufficient_funds",
        );
      }
      this.accounts.set(tx.from, { balance: nextBalance, nonce: sender.nonce + 1 });
      this.creditCoin(coin, tx.to, amount);
      return { fee, surcharge };
    }

    if (tx.bridge === "burn" && coin !== undefined) {
      // Burn: destroy coin from sender; fee in NIGHTOWL paid by sender.
      const coinBalance = this.coinBalance(coin, tx.from);
      if (coinBalance < amount) {
        throw new ChainError(
          `insufficient ${coin} funds: balance ${coinBalance} < ${amount}`,
          "insufficient_funds",
        );
      }
      const nextBalance = sender.balance - fee - surcharge;
      if (nextBalance < 0n) {
        throw new ChainError(
          `insufficient funds: ${tx.from} cannot pay ${fee}`,
          "insufficient_funds",
        );
      }
      this.accounts.set(tx.from, { balance: nextBalance, nonce: sender.nonce + 1 });
      this.debitCoin(coin, tx.from, amount);
      return { fee, surcharge };
    }
    const nativeAmount = coin === undefined ? amount : 0n;
    const nextBalance = sender.balance - nativeAmount - fee - surcharge;
    if (nextBalance < 0n) {
      throw new ChainError(
        `insufficient funds: ${tx.from} cannot pay ${nativeAmount + fee} plus the ${surcharge} unit protocol fee`,
        "insufficient_funds",
      );
    }
    if (coin !== undefined) {
      const coinBalance = this.coinBalance(coin, tx.from);
      if (coinBalance < amount) {
        throw new ChainError(
          `insufficient ${coin} funds: balance ${coinBalance} < ${amount}`,
          "insufficient_funds",
        );
      }
    }

    this.accounts.set(tx.from, { balance: nextBalance, nonce: sender.nonce + 1 });
    if (coin === undefined) {
      if (!burning) this.credit(tx.to, amount);
    } else {
      this.debitCoin(coin, tx.from, amount);
      this.creditCoin(coin, tx.to, amount);
    }
    return { fee, surcharge };
  }

  /**
   * The post-fork transition. A native transfer pays its fee in NIGHTOWL. A coin
   * transfer pays its fee in that same coin: the minimum goes to the NIGHTOWL
   * fee wallet and any excess goes to the coin's own fee wallet, both credited
   * in that coin. No address is exempt; a transfer to the old burn address is an
   * ordinary transfer after the fork.
   */
  private executeSplit(
    tx: SignedTx,
    policy: SplitFeePolicy,
  ): { fee: bigint; miner: bigint; treasury: bigint } {
    const sender = this.accounts.get(tx.from) ?? EMPTY_ACCOUNT;
    const amount = BigInt(tx.amount);
    const fee = BigInt(tx.fee);
    const coin = tx.coin;

    if (tx.bridge === "mint" && coin !== undefined) {
      if (fee < policy.minimumFee) {
        throw new ChainError(
          `transaction fee ${fee} is below the ${policy.minimumFee} minimum`,
          "fee_below_minimum",
        );
      }
      const nextBalance = sender.balance - fee;
      if (nextBalance < 0n) {
        throw new ChainError(
          `insufficient funds: ${tx.from} cannot pay ${fee}`,
          "insufficient_funds",
        );
      }
      this.accounts.set(tx.from, { balance: nextBalance, nonce: sender.nonce + 1 });
      this.creditCoin(coin, tx.to, amount);
      if (fee > 0n) this.credit(policy.treasury, fee);
      return { fee, miner: 0n, treasury: fee };
    }

    if (tx.bridge === "burn" && coin !== undefined) {
      if (fee < policy.minimumFee) {
        throw new ChainError(
          `transaction fee ${fee} is below the ${policy.minimumFee} minimum`,
          "fee_below_minimum",
        );
      }
      const coinBalance = this.coinBalance(coin, tx.from);
      if (coinBalance < amount) {
        throw new ChainError(
          `insufficient ${coin} funds: balance ${coinBalance} < ${amount}`,
          "insufficient_funds",
        );
      }
      const nextBalance = sender.balance - fee;
      if (nextBalance < 0n) {
        throw new ChainError(
          `insufficient funds: ${tx.from} cannot pay ${fee}`,
          "insufficient_funds",
        );
      }
      this.accounts.set(tx.from, { balance: nextBalance, nonce: sender.nonce + 1 });
      this.debitCoin(coin, tx.from, amount);
      if (fee > 0n) this.credit(policy.treasury, fee);
      return { fee, miner: 0n, treasury: fee };
    }
    const asset = coin ?? policy.nativeSymbol ?? NATIVE_SYMBOL;
    const minimum = minimumFeeForTransaction(tx, policy);
    if (fee < minimum) {
      throw new ChainError(
        `transaction fee ${fee} ${asset} is below the ${minimum} ${asset} minimum`,
        "fee_below_minimum",
      );
    }
    if (coin === undefined) {
      const nextBalance = sender.balance - amount - fee;
      if (nextBalance < 0n) {
        throw new ChainError(
          `insufficient funds: ${tx.from} cannot pay ${amount + fee}`,
          "insufficient_funds",
        );
      }
      this.accounts.set(tx.from, { balance: nextBalance, nonce: sender.nonce + 1 });
      this.credit(tx.to, amount);
      if (fee > 0n) this.credit(policy.treasury, fee);
      return { fee, miner: 0n, treasury: fee };
    }

    const coinBalance = this.coinBalance(coin, tx.from);
    if (coinBalance < amount + fee) {
      throw new ChainError(
        `insufficient ${coin} funds: balance ${coinBalance} < ${amount + fee}`,
        "insufficient_funds",
      );
    }
    const excess = fee - minimum;
    const ownWallet = excess > 0n ? policy.coinFeeWallets[coin] : undefined;
    if (excess > 0n && ownWallet === undefined) {
      throw new ChainError(
        `a ${coin} fee above the ${minimum} ${coin} minimum needs fees.wallets.${coin.toLowerCase()}`,
        "missing_coin_fee_wallet",
      );
    }
    this.accounts.set(tx.from, { balance: sender.balance, nonce: sender.nonce + 1 });
    this.debitCoin(coin, tx.from, amount + fee);
    this.creditCoin(coin, tx.to, amount);
    if (minimum > 0n) this.creditCoin(coin, policy.treasury, minimum);
    if (excess > 0n && ownWallet !== undefined) this.creditCoin(coin, ownWallet, excess);
    return { fee, miner: 0n, treasury: 0n };
  }

  /**
   * Applies every transaction in a block to a copy of this state, then credits
   * the miner with the subsidy plus all fees. EVM transfers run after the
   * native transactions. Throws if any transaction is invalid against the
   * state produced by the ones before it. With `options.inPlace`, the update is
   * written directly to this state; the caller must not keep using the prior
   * state (chain replay uses this to avoid copying every account each block).
   */
  applyBlock(
    block: Block,
    reward: bigint,
    feePolicy?: FeePolicy | null,
    evmTransfers: readonly EvmTransfer[] = [],
    options: { inPlace?: boolean } = {},
  ): { state: State; fees: bigint; surcharge: bigint; treasury: bigint } {
    const next = options.inPlace ? this : this.clone();
    let fees = 0n;
    let surcharge = 0n;

    if (feePolicy?.mode === "split") {
      let minerFees = 0n;
      let treasury = 0n;
      for (const tx of block.transactions) {
        validateTransaction(tx, next, { feeInCoin: true, bridgeAuthority: next.bridgeAuthority });
        const paid = next.executeSplit(tx, feePolicy);
        fees += paid.fee;
        minerFees += paid.miner;
        treasury += paid.treasury;
      }
      for (const transfer of evmTransfers) {
        const paid = next.executeEvmSplit(transfer, feePolicy);
        fees += paid.fee;
        minerFees += paid.miner;
        treasury += paid.treasury;
      }
      next.credit(block.header.miner, reward + minerFees);
      return { state: next, fees, surcharge: 0n, treasury };
    }

    if (evmTransfers.length > 0) {
      throw new ChainError(
        "an EVM transfer needs the split fee policy of a version-3 block",
        "bad_fee_policy",
      );
    }

    const active =
      feePolicy && block.header.height >= feePolicy.activationHeight ? feePolicy : null;

    for (const tx of block.transactions) {
      validateTransaction(tx, next, { bridgeAuthority: next.bridgeAuthority });
      const burning = active?.burnAddress !== undefined && tx.to === active.burnAddress;
      const paid = next.execute(
        tx,
        burning ? 0n : (active?.surcharge ?? 0n),
        burning,
      );
      fees += paid.fee;
      surcharge += paid.surcharge;
    }

    next.credit(block.header.miner, reward + fees);
    if (active && surcharge > 0n) next.credit(active.wallet, surcharge);
    return { state: next, fees, surcharge, treasury: 0n };
  }

  /**
   * Deterministic hash over every account with a NIGHTOWL balance, a nonce or a
   * coin balance. Coin entries are appended only when an address holds a coin,
   * so chains without coins keep the original root layout.
   */
  root(): string {
    const cache = this.rootCache ?? this.rebuildRootCache();
    this.rootCache = cache;
    for (const address of this.rootDirty) this.updateRootEntry(cache, address);
    this.rootDirty.clear();
    if (cache.hash !== undefined && cache.firstDirtyChunk === Number.POSITIVE_INFINITY) {
      return cache.hash;
    }
    return this.hashRootCache(cache);
  }

  /**
   * Hashes the same bytes as `sha256Hex("[" + entries.join(",") + "]")`.
   * Reuses the saved SHA-256 state before the first changed chunk, so a block
   * that changes one account does not rehash the unchanged sorted prefix.
   */
  private hashRootCache(cache: RootCache): string {
    const chunks = cache.chunks;
    let start = cache.firstDirtyChunk;
    if (!Number.isFinite(start) || start < 0 || start >= chunks.length) start = 0;

    let hash: Hash;
    const checkpoints: Hash[] = [];
    if (start > 0) {
      const saved = cache.checkpoints[start];
      if (saved === undefined) {
        start = 0;
        hash = createHash("sha256");
        hash.update("[");
      } else {
        hash = saved.copy();
        for (let index = 0; index <= start; index += 1) {
          checkpoints[index] = cache.checkpoints[index]!;
        }
      }
    } else {
      hash = createHash("sha256");
      hash.update("[");
    }
    if (chunks.length > 0 && start === 0) checkpoints[0] = hash.copy();

    for (let index = start; index < chunks.length; index += 1) {
      hash.update(chunks[index]!);
      if (index + 1 < chunks.length) {
        hash.update(",");
        checkpoints[index + 1] = hash.copy();
      }
    }
    hash.update("]");
    const digest = hash.digest("hex");
    checkpoints.length = chunks.length;
    cache.checkpoints = checkpoints;
    cache.firstDirtyChunk = Number.POSITIVE_INFINITY;
    cache.hash = digest;
    return digest;
  }

  private markRootChunk(cache: RootCache, chunkIndex: number): void {
    if (chunkIndex < cache.firstDirtyChunk) cache.firstDirtyChunk = chunkIndex;
    cache.hash = undefined;
  }

  private markRootAddress(address: string): void {
    if (this.rootCache !== undefined) this.rootDirty.add(address);
  }

  private resetRootCache(): void {
    this.rootCache = undefined;
    this.rootDirty.clear();
  }

  /** Full root build, used on the first `root()` call and after structural map resets. */
  private rebuildRootCache(): RootCache {
    const coinSymbols: RootCoinSymbol[] = [...this.coinBalances.keys()]
      .sort()
      .map((symbol) => ({ symbol, quoted: JSON.stringify(symbol) }));
    const coinEntries = new Map<string, string[]>();
    for (const { symbol, quoted } of coinSymbols) {
      for (const [address, amount] of this.coinBalances.get(symbol)!) {
        if (amount <= 0n) continue;
        let coins = coinEntries.get(address);
        if (coins === undefined) {
          coins = [];
          coinEntries.set(address, coins);
        }
        coins.push(`[${quoted},"${amount.toString()}"]`);
      }
    }

    const addresses: string[] = [];
    for (const [address, account] of this.accounts) {
      if (account.balance !== 0n || account.nonce !== 0) addresses.push(address);
    }
    for (const address of coinEntries.keys()) addresses.push(address);
    addresses.sort();

    const cache: RootCache = {
      entries: new Map(),
      ordered: [],
      strings: [],
      chunks: [],
      index: new Map(),
      coinSymbols,
      checkpoints: [],
      firstDirtyChunk: 0,
      hash: undefined,
    };
    let previous: string | undefined;
    for (const address of addresses) {
      if (address === previous) continue;
      previous = address;
      const account = this.accounts.get(address) ?? EMPTY_ACCOUNT;
      const coins = coinEntries.get(address);
      const coinText = coins === undefined ? "" : `,[${coins.join(",")}]`;
      cache.entries.set(address, { balance: account.balance, nonce: account.nonce, coinText });
      cache.index.set(address, cache.ordered.length);
      cache.ordered.push(address);
      cache.strings.push(rootEntry(address, account, coinText));
    }
    this.rebuildRootChunks(cache);
    return cache;
  }

  private rebuildRootChunks(cache: RootCache): void {
    const chunks: string[] = [];
    for (let start = 0; start < cache.strings.length; start += ROOT_CHUNK_ENTRIES) {
      chunks.push(cache.strings.slice(start, start + ROOT_CHUNK_ENTRIES).join(","));
    }
    cache.chunks = chunks;
  }

  /** Updates one dirty address in place so unchanged entries keep their strings and order. */
  private updateRootEntry(cache: RootCache, address: string): void {
    const account = this.accounts.get(address) ?? EMPTY_ACCOUNT;
    const coinParts: string[] = [];
    for (const { symbol, quoted } of cache.coinSymbols) {
      const amount = this.coinBalances.get(symbol)?.get(address) ?? 0n;
      if (amount > 0n) coinParts.push(`[${quoted},"${amount.toString()}"]`);
    }
    const coinText = coinParts.length === 0 ? "" : `,[${coinParts.join(",")}]`;
    const included = account.balance !== 0n || account.nonce !== 0 || coinText !== "";
    const hit = cache.entries.get(address);

    if (!included) {
      if (hit === undefined) return;
      const position = cache.index.get(address);
      if (position === undefined) return;
      this.markRootChunk(cache, Math.floor(position / ROOT_CHUNK_ENTRIES));
      cache.ordered.splice(position, 1);
      cache.strings.splice(position, 1);
      cache.entries.delete(address);
      cache.index.delete(address);
      for (let index = position; index < cache.ordered.length; index += 1) {
        cache.index.set(cache.ordered[index]!, index);
      }
      this.rebuildRootChunks(cache);
      return;
    }

    if (
      hit !== undefined &&
      hit.balance === account.balance &&
      hit.nonce === account.nonce &&
      hit.coinText === coinText
    ) {
      return;
    }
    const entry = rootEntry(address, account, coinText);
    const existingPosition = cache.index.get(address);
    if (existingPosition !== undefined) {
      cache.strings[existingPosition] = entry;
      const chunkIndex = Math.floor(existingPosition / ROOT_CHUNK_ENTRIES);
      this.markRootChunk(cache, chunkIndex);
      const chunkStart = chunkIndex * ROOT_CHUNK_ENTRIES;
      cache.chunks[chunkIndex] = cache.strings.slice(chunkStart, chunkStart + ROOT_CHUNK_ENTRIES).join(",");
      cache.entries.set(address, { balance: account.balance, nonce: account.nonce, coinText });
      return;
    }

    // New address: keep the cached order sorted, as the old full sort did.
    let low = 0;
    let high = cache.ordered.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (cache.ordered[middle]! < address) low = middle + 1;
      else high = middle;
    }
    const position = low;
    this.markRootChunk(cache, Math.floor(position / ROOT_CHUNK_ENTRIES));
    cache.ordered.splice(position, 0, address);
    cache.strings.splice(position, 0, entry);
    cache.entries.set(address, { balance: account.balance, nonce: account.nonce, coinText });
    for (let index = position; index < cache.ordered.length; index += 1) {
      cache.index.set(cache.ordered[index]!, index);
    }
    this.rebuildRootChunks(cache);
  }

  /** Sorted by address, which is also the order the root hashes them. */
  entries(): [string, Account][] {
    return [...this.accounts.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([address, account]) => [address, { balance: account.balance, nonce: account.nonce }]);
  }

  topAccounts(limit: number): { address: string; balance: string; nonce: number }[] {
    return [...this.accounts.entries()]
      .filter(([, account]) => account.balance > 0n)
      .sort(([, a], [, b]) => (a.balance === b.balance ? 0 : a.balance > b.balance ? -1 : 1))
      .slice(0, Math.max(0, limit))
      .map(([address, account]) => ({
        address,
        balance: account.balance.toString(),
        nonce: account.nonce,
      }));
  }

  topCoinAccounts(
    symbol: string,
    limit: number,
  ): { address: string; balance: string; nonce: number }[] {
    const balances = this.coinBalances.get(symbol);
    if (!balances) throw new ChainError(`unknown coin ${symbol}`, "unknown_coin");
    return [...balances.entries()]
      .filter(([, amount]) => amount > 0n)
      .sort(([a, x], [b, y]) => (x === y ? (a < b ? -1 : a > b ? 1 : 0) : x > y ? -1 : 1))
      .slice(0, Math.max(0, limit))
      .map(([address, amount]) => ({
        address,
        balance: amount.toString(),
        nonce: this.nonce(address),
      }));
  }

  totalSupply(): bigint {
    return this.trackedAccounts.balanceTotal;
  }

  isEmpty(): boolean {
    return this.accounts.size === 0 && [...this.coinBalances.values()].every((m) => m.size === 0);
  }
}
