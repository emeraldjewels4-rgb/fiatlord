/**
 * Account state.
 *
 * The chain keeps NIGHTOWL balances and per-account nonces, plus the fixed
 * genesis supply of any additional coins (for example ZPC). There are no UTXOs
 * to merge. The state root is a hash over the sorted account list and coin
 * balances, so a node that applied the same blocks arrives at the same root and
 * a block that claims a different one is rejected.
 */

import { sha256Hex } from "./crypto.ts";
import { canonicalJson } from "./encoding.ts";
import type { JsonValue } from "./encoding.ts";
import { ChainError } from "./errors.ts";
import type { EvmTransfer } from "./evm-tx.ts";
import { validateTransaction } from "./tx.ts";
import type { Account, Block, SignedTx } from "./types.ts";

const EMPTY_ACCOUNT: Account = { balance: 0n, nonce: 0 };

/** The pre-fork NIGHTOWL surcharge: an extra amount on top of the transaction fee. */
export interface LegacyFeePolicy {
  mode?: "legacy";
  wallet: string;
  surcharge: bigint;
  activationHeight: number;
  /** Transfers to this address are removed from supply and pay no surcharge. */
  burnAddress?: string;
}

/** The post-fork policy: one fee, split between the miner and the treasury. */
export interface SplitFeePolicy {
  mode: "split";
  minimumFee: bigint;
  minerBps: number;
  treasuryBps: number;
  treasury: string;
  /** Canonical hash committed by a version-2 block header. */
  policyHash: string;
}

export type FeePolicy = LegacyFeePolicy | SplitFeePolicy;

export interface CoinSupplyGenesis {
  symbol: string;
  allocations: readonly { address: string; amount: string }[];
}

export class State {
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

  constructor(
    accounts?: Map<string, Account>,
    coinBalances?: Map<string, Map<string, bigint>>,
  ) {
    this.accounts = accounts ? new Map(accounts) : new Map();
    this.coinBalances = new Map();
    if (coinBalances) {
      for (const [symbol, balances] of coinBalances) {
        this.coinBalances.set(symbol, new Map(balances));
      }
    }
  }

  static fromAllocations(
    allocations: readonly { address: string; amount: string }[],
    coins: readonly CoinSupplyGenesis[] = [],
  ): State {
    const state = new State();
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
    return new State(this.accounts, this.coinBalances);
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
    validateTransaction(tx, this);
    if (feePolicy?.mode === "split") {
      const paid = this.executeSplit(tx, feePolicy);
      if (paid.treasury > 0n) this.credit(feePolicy.treasury, paid.treasury);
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
        `EVM transfer fee ${transfer.fee} is below the ${policy.minimumFee} NIGHTOWL minimum`,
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
    // Refill: coins spent are minted back to the sender at once, so supply grows
    // by the amount spent and the sender loses only the fee.
    this.credit(transfer.from, transfer.amount);
    const treasury = (transfer.fee * BigInt(policy.treasuryBps)) / 10_000n;
    return { fee: transfer.fee, miner: transfer.fee - treasury, treasury };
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
      // Replace spent or burned coins at once by minting the same amount back
      // to the sender. Supply grows with every spend instead of shrinking.
      this.credit(tx.from, amount);
    } else {
      this.debitCoin(coin, tx.from, amount);
      this.creditCoin(coin, tx.to, amount);
      this.creditCoin(coin, tx.from, amount);
    }
    return { fee, surcharge };
  }

  /**
   * The post-fork transition. The fee is inside the amount debited, not added to
   * it, and is split without rounding away a unit. No address is exempt: a
   * transfer to the old burn address is an ordinary transfer after the fork.
   */
  private executeSplit(
    tx: SignedTx,
    policy: SplitFeePolicy,
  ): { fee: bigint; miner: bigint; treasury: bigint } {
    const sender = this.accounts.get(tx.from) ?? EMPTY_ACCOUNT;
    const amount = BigInt(tx.amount);
    const fee = BigInt(tx.fee);
    const coin = tx.coin;
    const nativeAmount = coin === undefined ? amount : 0n;
    if (fee < policy.minimumFee) {
      throw new ChainError(
        `transaction fee ${fee} is below the ${policy.minimumFee} NIGHTOWL minimum`,
        "fee_below_minimum",
      );
    }
    const nextBalance = sender.balance - nativeAmount - fee;
    if (nextBalance < 0n) {
      throw new ChainError(
        `insufficient funds: ${tx.from} cannot pay ${nativeAmount + fee}`,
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
      this.credit(tx.to, amount);
      this.credit(tx.from, amount);
    } else {
      this.debitCoin(coin, tx.from, amount);
      this.creditCoin(coin, tx.to, amount);
      this.creditCoin(coin, tx.from, amount);
    }
    const treasury = (fee * BigInt(policy.treasuryBps)) / 10_000n;
    return { fee, miner: fee - treasury, treasury };
  }

  /**
   * Applies every transaction in a block to a copy of this state, then credits
   * the miner with the subsidy plus all fees. EVM transfers run after the
   * native transactions. Throws if any transaction is invalid against the
   * state produced by the ones before it.
   */
  applyBlock(
    block: Block,
    reward: bigint,
    feePolicy?: FeePolicy | null,
    evmTransfers: readonly EvmTransfer[] = [],
  ): { state: State; fees: bigint; surcharge: bigint; treasury: bigint } {
    const next = this.clone();
    let fees = 0n;
    let surcharge = 0n;

    if (feePolicy?.mode === "split") {
      let minerFees = 0n;
      let treasury = 0n;
      for (const tx of block.transactions) {
        validateTransaction(tx, next);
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
      if (treasury > 0n) next.credit(feePolicy.treasury, treasury);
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
      validateTransaction(tx, next);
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
    const addresses = new Set<string>();
    for (const [address, account] of this.accounts) {
      if (account.balance !== 0n || account.nonce !== 0) addresses.add(address);
    }
    for (const balances of this.coinBalances.values()) {
      for (const [address, amount] of balances) {
        if (amount > 0n) addresses.add(address);
      }
    }
    const entries: JsonValue[] = [...addresses]
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      .map((address) => {
        const account = this.accounts.get(address) ?? EMPTY_ACCOUNT;
        const coins: JsonValue[] = [...this.coinBalances.entries()]
          .map(([symbol, balances]) => [symbol, balances.get(address) ?? 0n] as const)
          .filter(([, amount]) => amount > 0n)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([symbol, amount]) => [symbol, amount.toString()]);
        const entry: JsonValue[] = [address, account.balance.toString(), account.nonce];
        if (coins.length > 0) entry.push(coins);
        return entry;
      });
    return sha256Hex(canonicalJson(entries));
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
    let total = 0n;
    for (const account of this.accounts.values()) total += account.balance;
    return total;
  }

  isEmpty(): boolean {
    return this.accounts.size === 0 && [...this.coinBalances.values()].every((m) => m.size === 0);
  }
}
