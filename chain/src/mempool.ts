/**
 * Pending transactions.
 *
 * A sender's transactions can only enter a block in nonce order, and only if
 * the running balance still covers them, so selection walks each sender's queue
 * from its next nonce and picks the highest fee on offer at every step. Replacing
 * a pending transaction is allowed only by paying a higher fee for the same nonce.
 */

import { ChainError } from "./errors.ts";
import type { EvmTransfer } from "./evm-tx.ts";
import { minimumFeeForTransaction } from "./state.ts";
import type { FeePolicy, State } from "./state.ts";
import { parseSignedTx, txHash, validateTransaction } from "./tx.ts";
import type { SignedTx } from "./types.ts";
import { parseUnits } from "./units.ts";

export interface MempoolEntry {
  hash: string;
  tx: SignedTx;
  receivedAt: number;
  size: number;
}

/**
 * A decoded EVM transfer waiting for a block.
 *
 * Its sender signed secp256k1 bytes, not this chain's canonical JSON, so it
 * cannot use `SignedTx` or the ed25519 check. It waits in its own lane and the
 * miner writes the raw bytes into a version-3 block.
 */
export interface EvmPendingEntry extends EvmTransfer {
  receivedAt: number;
}

export type EvmPendingInput = EvmTransfer;

interface SenderQueue {
  sender: string;
  transactions: SignedTx[];
  nextNonce: number;
  /** NIGHTOWL units left for fees, surcharges and native amounts. */
  remaining: bigint;
  /** Coin units left per coin symbol, loaded from state on first use. */
  coinRemaining: Map<string, bigint>;
}

export class Mempool {
  private readonly entries = new Map<string, MempoolEntry>();
  private readonly evmEntries = new Map<string, EvmPendingEntry>();
  private readonly maxTransactions: number;

  constructor(maxTransactions: number) {
    this.maxTransactions = maxTransactions;
  }

  get size(): number {
    return this.entries.size + this.evmEntries.size;
  }

  has(hash: string): boolean {
    return this.entries.has(hash);
  }

  get(hash: string): MempoolEntry | undefined {
    return this.entries.get(hash);
  }

  all(): MempoolEntry[] {
    return [...this.entries.values()].sort((a, b) => b.receivedAt - a.receivedAt);
  }

  /** Adds a transaction after validating it against the tip state. */
  add(tx: SignedTx, state: State, options: { feeInCoin?: boolean } = {}): MempoolEntry {
    const hash = txHash(tx);
    if (this.entries.has(hash)) {
      throw new ChainError("transaction is already in the mempool", "duplicate_transaction");
    }

    // Later nonces are accepted so a wallet can send two transfers quickly;
    // selection still runs a sender's queue in order from its next nonce.
    validateTransaction(tx, state, { allowFutureNonce: true, bridgeAuthority: state.bridgeAuthority, ...options });
    this.releaseConflicts(tx);

    if (this.entries.size >= this.maxTransactions) {
      throw new ChainError(
        `mempool is full (${this.maxTransactions} transactions)`,
        "mempool_full",
      );
    }

    const entry: MempoolEntry = {
      hash,
      tx,
      receivedAt: Date.now(),
      size: JSON.stringify(tx).length,
    };
    this.entries.set(hash, entry);
    return entry;
  }

  // -------------------------------------------------------------------------
  // EVM transfers

  hasEvm(hash: string): boolean {
    return this.evmEntries.has(hash);
  }

  getEvm(hash: string): EvmPendingEntry | undefined {
    return this.evmEntries.get(hash);
  }

  evmAll(): EvmPendingEntry[] {
    return [...this.evmEntries.values()].sort((a, b) => b.receivedAt - a.receivedAt);
  }

  /**
   * Adds a decoded EVM transfer after checking it against the tip state.
   * A later nonce is accepted, as for a native transaction; a nonce the chain
   * has already used is refused.
   */
  addEvm(input: EvmPendingInput, state: State): EvmPendingEntry {
    if (this.evmEntries.has(input.hash)) {
      throw new ChainError("transaction is already in the mempool", "duplicate_transaction");
    }
    if (!Number.isInteger(input.nonce) || input.nonce < 0) {
      throw new ChainError("transaction nonce must be a non-negative integer", "bad_nonce");
    }
    if (input.nonce < state.nonce(input.from)) {
      throw new ChainError(
        `transaction nonce ${input.nonce} is already used (account nonce ${state.nonce(input.from)})`,
        "stale_nonce",
      );
    }
    if (state.balance(input.from) < input.amount + input.fee) {
      throw new ChainError(
        `insufficient funds: balance ${state.balance(input.from)} < ${input.amount + input.fee}`,
        "insufficient_funds",
      );
    }

    for (const [hash, entry] of this.evmEntries) {
      if (entry.from !== input.from || entry.nonce !== input.nonce) continue;
      if (entry.fee >= input.fee) {
        throw new ChainError(
          "a transaction with this nonce and an equal or higher fee is already pending",
          "replacement_too_cheap",
        );
      }
      this.evmEntries.delete(hash);
    }

    if (this.size >= this.maxTransactions) {
      throw new ChainError(
        `mempool is full (${this.maxTransactions} transactions)`,
        "mempool_full",
      );
    }

    const entry: EvmPendingEntry = { ...input, receivedAt: Date.now() };
    this.evmEntries.set(input.hash, entry);
    return entry;
  }

  /**
   * Picks EVM transfers for a block, in nonce order per sender, highest fee
   * first across senders. `state` is the state they will run on; senders in
   * `excludeSenders` already have a native transaction in this block, so their
   * later nonces wait for the next block.
   */
  selectEvmForBlock(
    state: State,
    limit: number,
    excludeSenders: ReadonlySet<string> = new Set(),
  ): EvmPendingEntry[] {
    interface Queue {
      entries: EvmPendingEntry[];
      nextNonce: number;
      remaining: bigint;
    }

    const queues = new Map<string, Queue>();
    for (const entry of this.evmEntries.values()) {
      if (excludeSenders.has(entry.from)) continue;
      let queue = queues.get(entry.from);
      if (!queue) {
        queue = { entries: [], nextNonce: state.nonce(entry.from), remaining: state.balance(entry.from) };
        queues.set(entry.from, queue);
      }
      queue.entries.push(entry);
    }
    for (const queue of queues.values()) {
      queue.entries.sort((a, b) => a.nonce - b.nonce);
    }

    const selected: EvmPendingEntry[] = [];
    while (selected.length < limit) {
      let best: { queue: Queue; entry: EvmPendingEntry } | null = null;

      for (const queue of queues.values()) {
        while (queue.entries.length > 0 && queue.entries[0]!.nonce < queue.nextNonce) {
          queue.entries.shift();
        }
        const head = queue.entries[0];
        if (!head || head.nonce !== queue.nextNonce) continue;
        const cost = head.amount + head.fee;
        if (cost > queue.remaining) {
          queue.entries.length = 0;
          continue;
        }
        const better =
          !best || head.fee > best.entry.fee ||
          (head.fee === best.entry.fee && head.hash < best.entry.hash);
        if (better) best = { queue, entry: head };
      }

      if (!best) break;
      selected.push(best.entry);
      best.queue.entries.shift();
      best.queue.nextNonce += 1;
      best.queue.remaining -= best.entry.amount + best.entry.fee;
    }

    return selected;
  }

  /** Drops a pending EVM transfer whose nonce the chain has already used. */
  purgeEvm(state: State): number {
    let dropped = 0;
    for (const [hash, entry] of this.evmEntries) {
      if (entry.nonce < state.nonce(entry.from)) {
        this.evmEntries.delete(hash);
        dropped += 1;
      }
    }
    return dropped;
  }

  /** Drops a pending transaction with the same sender and nonce when the new fee is higher. */
  private releaseConflicts(incoming: SignedTx): void {
    const incomingFee = parseUnits(incoming.fee);
    for (const [hash, entry] of this.entries) {
      if (entry.tx.from !== incoming.from || entry.tx.nonce !== incoming.nonce) continue;
      if (parseUnits(entry.tx.fee) >= incomingFee) {
        throw new ChainError(
          "a transaction with this nonce and an equal or higher fee is already pending",
          "replacement_too_cheap",
        );
      }
      this.entries.delete(hash);
    }
  }

  remove(hash: string): boolean {
    return this.entries.delete(hash);
  }

  /** Called after a block is accepted, so mined transactions do not linger. */
  removeIncluded(transactions: readonly SignedTx[]): void {
    for (const tx of transactions) this.entries.delete(txHash(tx));
  }

  /** Drops transactions whose nonce has already been used on the canonical chain. */
  purge(state: State): number {
    let dropped = 0;
    for (const [hash, entry] of this.entries) {
      if (entry.tx.nonce < state.nonce(entry.tx.from)) {
        this.entries.delete(hash);
        dropped += 1;
      }
    }
    return dropped;
  }

  /**
   * Picks the highest-fee transactions that can execute in order on `state`.
   * Returns at most `limit` transactions.
   */
  selectForBlock(
    state: State,
    limit: number,
    feePolicy: FeePolicy | bigint | null = null,
    burnAddress?: string,
  ): SignedTx[] {
    // The bigint form is the pre-fork API used by older callers and tests.
    const policy: FeePolicy | null =
      typeof feePolicy === "bigint"
        ? feePolicy === 0n && burnAddress === undefined
          ? null
          : { wallet: "", surcharge: feePolicy, activationHeight: 0, burnAddress }
        : feePolicy;
    const split = policy?.mode === "split" ? policy : null;
    const legacy = policy !== null && policy.mode !== "split" ? policy : null;
    const queues = new Map<string, SenderQueue>();
    for (const entry of this.entries.values()) {
      const sender = entry.tx.from;
      let queue = queues.get(sender);
      if (!queue) {
        queue = {
          sender,
          transactions: [],
          nextNonce: state.nonce(sender),
          remaining: state.balance(sender),
          coinRemaining: new Map(),
        };
        queues.set(sender, queue);
      }
      queue.transactions.push(entry.tx);
    }

    for (const queue of queues.values()) {
      queue.transactions.sort((a, b) => a.nonce - b.nonce);
    }

    const selected: SignedTx[] = [];
    while (selected.length < limit) {
      let best: {
        queue: SenderQueue;
        tx: SignedTx;
        fee: bigint;
        cost: bigint;
        coinCost: bigint;
        coinSymbol: string | null;
      } | null = null;

      for (const queue of queues.values()) {
        while (queue.transactions.length > 0 && queue.transactions[0]!.nonce < queue.nextNonce) {
          queue.transactions.shift();
        }
        const head = queue.transactions[0];
        if (!head || head.nonce !== queue.nextNonce) continue;

        const fee = parseUnits(head.fee);
        if (split && fee < minimumFeeForTransaction(head, split)) {
          // A later nonce cannot run until this one does, so the whole queue waits.
          queue.transactions.length = 0;
          continue;
        }
        const surcharge = split
          ? 0n
          : legacy?.burnAddress !== undefined && head.to === legacy.burnAddress
            ? 0n
            : (legacy?.surcharge ?? 0n);
        const headAmount = parseUnits(head.amount);
        let cost: bigint;
        let coinCost = 0n;
        let coinSymbol: string | null = null;
        if (head.coin !== undefined) {
          if (head.bridge === "mint") {
            // Bridge mint creates new coins; the sender (bridge authority)
            // pays only the NIGHTOWL fee, not the coin amount. No coin balance
            // is required and no coin is debited from the sender.
            if (!state.hasCoin(head.coin)) {
              queue.transactions.length = 0;
              continue;
            }
            cost = split ? 0n : fee + surcharge;
            coinCost = 0n;
            coinSymbol = null;
          } else {
            if (!state.hasCoin(head.coin)) {
              queue.transactions.length = 0;
              continue;
            }
            let coinRemaining = queue.coinRemaining.get(head.coin);
            if (coinRemaining === undefined) {
              coinRemaining = state.coinBalance(head.coin, queue.sender);
              queue.coinRemaining.set(head.coin, coinRemaining);
            }
            const coinNeeded = split ? headAmount + fee : headAmount;
            if (coinNeeded > coinRemaining) {
              queue.transactions.length = 0;
              continue;
            }
            // Post-fork the fee is in the coin itself; legacy fees stay NIGHTOWL.
            cost = split ? 0n : fee + surcharge;
            coinCost = coinNeeded;
            coinSymbol = head.coin;
          }
        } else {
          cost = headAmount + fee + surcharge;
        }
        if (cost > queue.remaining) {
          // This sender cannot afford the next nonce, so nothing after it can run either.
          queue.transactions.length = 0;
          continue;
        }
        const better =
          !best ||
          fee > best.fee ||
          (fee === best.fee && txHash(head) < txHash(best.tx));
        if (better) best = { queue, tx: head, fee, cost, coinCost, coinSymbol };
      }

      if (!best) break;

      selected.push(best.tx);
      best.queue.transactions.shift();
      best.queue.nextNonce += 1;
      best.queue.remaining -= best.cost;
      if (best.coinSymbol !== null) {
        const left = best.queue.coinRemaining.get(best.coinSymbol) ?? 0n;
        best.queue.coinRemaining.set(best.coinSymbol, left - best.coinCost);
      }
    }

    return selected;
  }
}

/** Validate untrusted JSON as a signed transaction without touching state. */
export function parseTransactionInput(input: unknown): SignedTx {
  return parseSignedTx(input);
}
