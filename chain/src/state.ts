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
  applyTx(tx: SignedTx): void {
    validateTransaction(tx, this);
    this.execute(tx);
  }

  /** Applies a transaction that has already been validated; returns its fee. */
  private execute(tx: SignedTx): bigint {
    const sender = this.accounts.get(tx.from) ?? EMPTY_ACCOUNT;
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
      fees += next.execute(tx);
    }

    next.credit(block.header.miner, reward + fees);
    return { state: next, fees };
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
