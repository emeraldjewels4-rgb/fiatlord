/**
 * Wallet shards and mining power.
 *
 * A shard is a slice of the wallet space, not of the ledger. Every address maps
 * to one or two shard indices by hashing the address itself, so every node
 * computes the same answer with no coordination and no extra state.
 *
 * A miner may attach to a single shard. It then builds blocks only from
 * transactions whose sender belongs to that shard; its own coinbase is always
 * present. The block it finds is an ordinary block, validated by every node the
 * same way, so sharding changes which transactions a miner *chooses* - never
 * what the chain accepts. That is the safe form of "split mining work by
 * shard": one chain, one consensus rule set, different miners covering
 * different slices of the mempool.
 *
 * "Particles" are proof-of-work attempts. A miner's particles are its power;
 * the node reports them per shard so you can see which shard a miner is
 * actually working for. Because shard assignment is derived from the address,
 * a wallet's shards are stable forever and need no announcement.
 *
 * The trade-off is liveness, not safety: a transaction waits while no miner is
 * attached to either of its sender's shards. With 16 shards and many miners the
 * chance that some shard is uncovered all the time is the cost of the split.
 */

import { isValidAddress, sha256 } from "./crypto.ts";
import { ChainError } from "./errors.ts";

export const MIN_SHARD_COUNT = 1;
export const MAX_SHARD_COUNT = 1024;

/**
 * Shards are derived from 8-byte chunks of the address hash. The bit below
 * decides whether a wallet has a second shard, which is what makes the count
 * "one or two" per wallet rather than always two.
 */
const PRIMARY_OFFSET = 0;
const SECONDARY_OFFSET = 8;
const SECOND_SHARD_BIT = 16;

export function validateShardCount(count: number): void {
  if (!Number.isInteger(count) || count < MIN_SHARD_COUNT || count > MAX_SHARD_COUNT) {
    throw new ChainError(
      `shard count must be an integer from ${MIN_SHARD_COUNT} to ${MAX_SHARD_COUNT}, got ${String(count)}`,
      "bad_shard",
    );
  }
}

export function validateShard(shard: number, count: number): void {
  validateShardCount(count);
  if (!Number.isInteger(shard) || shard < 0 || shard >= count) {
    throw new ChainError(`shard must be an integer from 0 to ${count - 1}, got ${String(shard)}`, "bad_shard");
  }
}

/**
 * The shard indices a wallet belongs to: always its primary, plus a secondary
 * when the address hash says so. The result is stable for a given `count`, and
 * the two indices are always distinct.
 */
export function addressShards(address: string, count: number): number[] {
  validateShardCount(count);
  if (!isValidAddress(address)) {
    throw new ChainError(`invalid address ${JSON.stringify(address)}`, "bad_address");
  }
  if (count === MIN_SHARD_COUNT) return [0];

  const digest = sha256(address);
  const primary = indexFromDigest(digest, PRIMARY_OFFSET, count);
  const hasSecondShard = (digest[SECOND_SHARD_BIT]! & 1) === 1;
  if (!hasSecondShard) return [primary];

  let secondary = indexFromDigest(digest, SECONDARY_OFFSET, count);
  if (secondary === primary) secondary = (primary + 1) % count;
  return [primary, secondary];
}

/** The shard a wallet is counted under: its primary shard. */
export function shardOfAddress(address: string, count: number): number {
  return addressShards(address, count)[0]!;
}

/** Whether a transaction from `tx.from` may be included by a miner on `shard`. */
export function transactionBelongsToShard(
  tx: { from: string },
  shard: number,
  count: number,
): boolean {
  validateShard(shard, count);
  return addressShards(tx.from, count).includes(shard);
}

/**
 * Pending transactions per primary shard, for the API. A transaction counts
 * once, under its sender's primary shard, so the totals add up to the mempool
 * size instead of double-counting wallets that happen to have two shards.
 */
export function mempoolShardCounts(
  transactions: readonly { from: string }[],
  count: number,
): number[] {
  validateShardCount(count);
  const counts = new Array<number>(count).fill(0);
  for (const tx of transactions) {
    const index = shardOfAddress(tx.from, count);
    counts[index] = (counts[index] ?? 0) + 1;
  }
  return counts;
}

function indexFromDigest(digest: Uint8Array, offset: number, count: number): number {
  let value = 0n;
  for (let index = offset; index < offset + 8; index += 1) {
    value = (value << 8n) | BigInt(digest[index]!);
  }
  return Number(value % BigInt(count));
}
