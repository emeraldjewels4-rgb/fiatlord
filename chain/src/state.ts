/**
 * Account state.
 *
 * The chain keeps balances and per-account nonces only; there are no UTXOs to
 * merge. The state root is a hash over the sorted account list, so a node that
 * applied the same blocks arrives at the same root and a block that claims a
 * different one is rejected.
 */

import { sha256Hex, ZERO_HASH } from "./crypto.ts";
import { canonicalJson } from "./encoding.ts";
import type { JsonValue } from "./encoding.ts";
import { ChainError } from "./errors.ts";
import { validateTransaction } from "./tx.ts";
import type { AccountState, Block, SignedTx } from "./types.ts";

const EMPTY_ACCOUNT: AccountState = { balance: 0n, nonce: 0 };

export class State {
  private readonly accounts: Map<string, AccountState>;

  constructor(accounts?: Map<string, AccountState>) {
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

  private read(address: string): AccountState {
    return this.accounts.get(address) ?? EMPTY_ACCOUNT;
  }

  account(address: string): AccountState {
    const found = this.read(address);
    return { balance: found.balance, nonce: found.nonce };
  }

  balanceOf(address: string): bigint {
    return this.read(address).balance;
  }

  nonceOf(address: string): number {
    return this.read(address).nonce;
  }

  credit(address: string, amount: bigint): void {
    if (amount < 0n) throw new ChainError("cannot credit a negative amount", "bad_amount");
    if (amount === 0n && !this.accounts.has(address)) return;
    const current = this.read(address);
    this.accounts.set(address, { balance: current.balance + amount, nonce: current.nonce });
  }

  /** Applies an already-validated transaction and returns the fee it paid. */
  applyTransaction(tx: SignedTx): bigint {
    const sender = this.read(tx.from);
    const amount = BigInt(tx.amount);
    const fee = BigInt(tx.fee);
    const nextBalance = sender.balance - amount - fee;
    if (nextBalance < 0n) {
      throw new ChainError(`insufficient funds: ${tx.from} cannot pay ${amount + fee}`, "insufficient_funds");
    }

    this.accounts.set(tx.from, { balance: nextBalance, nonce: sender.nonce + 1 });
    this.credit(tx.to, amount);
    return fee;
  }

  /**
   * Applies every transaction in a block to a copy of this state, then credits
   * the miner with the subsidy plus all fees. Throws if any transaction is
   * invalid against the state produced by the transactions before it.
   */
  applyBlock(block: Block, reward: bigint): { state: State; fees: bigint } {
    const next = this.clone();
    let fees = 0n;

    for (const tx of block.transactions) {
      validateTransaction(tx, next);
      fees += next.applyTransaction(tx);
    }

    next.credit(block.header.miner, reward + fees);
    return { state: next, fees };
  }

  /** Deterministic hash over every account with a balance or a nonce. */
  root(): string {
    const entries: JsonValue[] = this.entries()
      .filter(([, account]) => account.balance !== 0n || account.nonce !== 0)
      .map(([address, account]) => [address, account.balance.toString(), account.nonce]);
    if (entries.length === 0) return sha256Hex(canonicalJson([]));
    return sha256Hex(canonicalJson(entries));
  }

  /** Sorted by address, which is also the order the root hashes them. */
  entries(): [string, AccountState][] {
    return [...this.accounts.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([address, account]) => [address, { balance: account.balance, nonce: account.nonce }]);
  }

  top(limit: number): { address: string; balance: string; nonce: number }[] {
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

  static emptyRoot(): string {
    return ZERO_HASH;
  }
}
