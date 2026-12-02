/**
 * Account state.
 *
 * The chain keeps balances and per-account nonces only; there are no UTXOs to
 * merge. The state root is a hash over the sorted account list, so a node that
 * applied the same blocks arrives at the same root and a block that claims a
 * different one is rejected.
 */

import { sha256Hex } from "./crypto.ts";
import { canonicalJson } from "./encoding.ts";
import type { JsonValue } from "./encoding.ts";
import { ChainError } from "./errors.ts";
import { validateTransaction } from "./tx.ts";
import type { Account, Block, SignedTx } from "./types.ts";

const EMPTY_ACCOUNT: Account = { balance: 0n, nonce: 0 };

/** Deterministic per-transfer protocol fee. Only active at/after the height. */
export interface FeePolicy {
  wallet: string;
  surcharge: bigint;
  activationHeight: number;
  /** Transfers to this address are removed from supply and pay no surcharge. */
  burnAddress?: string;
}

export class State {
  /**
   * Balances and nonces by address. Read through `get`, write through `credit`
   * and `applyTx`; the map is exposed so readers such as the API can count or
   * iterate accounts without copying.
   */
  readonly accounts: Map<string, Account>;

  constructor(accounts?: Map<string, Account>) {
    this.accounts = accounts ? new Map(accounts) : new Map();
  }

  static fromAllocations(allocations: readonly { address: string; amount: string }[]): State {
    const state = new State();
    for (const allocation of allocations) {
      state.credit(allocation.address, BigInt(allocation.amount));
    }
    return state;
  }

  /** Shallow copy is enough: every write below stores a fresh account object. */
  clone(): State {
    return new State(this.accounts);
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

  credit(address: string, amount: bigint): void {
    if (amount < 0n) throw new ChainError("cannot credit a negative amount", "bad_amount");
    if (amount === 0n && !this.accounts.has(address)) return;
    const current = this.accounts.get(address) ?? EMPTY_ACCOUNT;
    this.accounts.set(address, { balance: current.balance + amount, nonce: current.nonce });
  }

  /**
   * Validates and applies one transaction against this state. Throws ChainError
   * - bad signature, wrong nonce, insufficient funds - without changing
   * anything it has not already applied.
   */
  applyTx(tx: SignedTx, feePolicy?: FeePolicy | null): void {
    validateTransaction(tx, this);
    const burning = feePolicy?.burnAddress !== undefined && tx.to === feePolicy.burnAddress;
    const paid = this.execute(tx, burning ? 0n : (feePolicy?.surcharge ?? 0n), burning);
    if (!burning && paid.surcharge > 0n && feePolicy) {
      this.credit(feePolicy.wallet, paid.surcharge);
    }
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
    const nextBalance = sender.balance - amount - fee - surcharge;
    if (nextBalance < 0n) {
      throw new ChainError(
        `insufficient funds: ${tx.from} cannot pay ${amount + fee} plus the ${surcharge} unit protocol fee`,
        "insufficient_funds",
      );
    }

    this.accounts.set(tx.from, { balance: nextBalance, nonce: sender.nonce + 1 });
    if (!burning) this.credit(tx.to, amount);
    return { fee, surcharge };
  }

  /**
   * Applies every transaction in a block to a copy of this state, then credits
   * the miner with the subsidy plus all fees. Throws if any transaction is
   * invalid against the state produced by the transactions before it.
   */
  applyBlock(
    block: Block,
    reward: bigint,
    feePolicy?: FeePolicy | null,
  ): { state: State; fees: bigint; surcharge: bigint } {
    const next = this.clone();
    let fees = 0n;
    let surcharge = 0n;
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
    return { state: next, fees, surcharge };
  }

  /** Deterministic hash over every account with a balance or a nonce. */
  root(): string {
    const entries: JsonValue[] = this.entries()
      .filter(([, account]) => account.balance !== 0n || account.nonce !== 0)
      .map(([address, account]) => [address, account.balance.toString(), account.nonce]);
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

  totalSupply(): bigint {
    let total = 0n;
    for (const account of this.accounts.values()) total += account.balance;
    return total;
  }

  isEmpty(): boolean {
    return this.accounts.size === 0;
  }
}
