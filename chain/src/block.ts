/**
 * Blocks and proof of work.
 *
 * The target is 2^256 / difficulty and a header is valid when its SHA-256 is
 * numerically below it. Difficulty retargets every `retargetInterval` blocks
 * from the wall-clock time the window actually took, with no proportional
 * clamp: a fast window raises difficulty as far as the timing implies, down to
 * `genesis.minDifficulty`.
 */

import type { ChainConfig } from "./config.ts";
import { EMPTY_MERKLE_ROOT, isValidAddress, merkleRoot, sha256Hex, ZERO_HASH } from "./crypto.ts";
import { canonicalJson, isJsonObject } from "./encoding.ts";
import type { JsonValue } from "./encoding.ts";
import { ChainError } from "./errors.ts";
import { resolveChainProfile } from "./chain-profiles.ts";
import {
  blockVersionForProfile,
  EVM_BLOCK_VERSION,
  LEGACY_BLOCK_VERSION,
  minimumFeeForProfile,
  splitFeePolicyHash,
  SPLIT_BLOCK_VERSION,
} from "./fee-policy.ts";
import { validateEvmTransfer } from "./evm-tx.ts";
import { configuredFeeWalletFor } from "./fees.ts";
import type { State } from "./state.ts";
import { parseSignedTx, txHash } from "./tx.ts";
import type { Block, BlockHeader, SignedTx } from "./types.ts";

export const BLOCK_VERSION = 1;
export const MEDIAN_TIME_BLOCKS = 11;
export const MAX_FUTURE_DRIFT_MS = 120_000;
const TWO_256 = 1n << 256n;

export function blockHash(header: BlockHeader): string {
  return sha256Hex(canonicalJson(header as unknown as JsonValue));
}

export function targetFromDifficulty(difficulty: number): bigint {
  if (!Number.isInteger(difficulty) || difficulty < 1) {
    throw new ChainError(`invalid difficulty ${difficulty}`, "bad_difficulty");
  }
  return TWO_256 / BigInt(difficulty);
}

export function hashToBigInt(hashHex: string): bigint {
  return BigInt(`0x${hashHex}`);
}

export function hashMeetsTarget(hashHex: string, difficulty: number): boolean {
  return hashHex < difficultyTargetHex(difficulty);
}

/** Expected hashes per block; cumulative work is the sum over the chain. */
export function headerWork(difficulty: number): bigint {
  return TWO_256 / targetFromDifficulty(difficulty);
}

/**
 * The target as 64 lowercase hex digits.
 *
 * A hash is 256 bits and is compared as text, which is the same order as the
 * integer comparison and far cheaper in the miner's loop. At difficulty 1 the
 * exact target is 2^256 (65 digits), so it is floored to the largest 64-digit
 * value: every hash but 0xffff…ff passes, which keeps hashing and validation
 * on one definition.
 */
export function difficultyTargetHex(difficulty: number): string {
  const target = targetFromDifficulty(difficulty);
  const capped = target >= TWO_256 ? TWO_256 - 1n : target;
  return capped.toString(16).padStart(64, "0");
}

/**
 * A hash function for one header that only varies the nonce.
 *
 * canonicalJson is stable and nonce is the only field the search changes, so
 * the canonical string is split once around the nonce and reused. This is the
 * difference between tens of thousands and hundreds of thousands of hashes a
 * second in the miner's inner loop.
 */
export function headerHasher(header: BlockHeader): (nonce: number) => string {
  const json = canonicalJson(header as unknown as JsonValue);
  const marker = '"nonce":';
  const markerAt = json.indexOf(marker);
  if (markerAt < 0) throw new ChainError("header has no nonce field", "bad_block");

  const valueStart = markerAt + marker.length;
  let valueEnd = valueStart;
  while (valueEnd < json.length && json.charCodeAt(valueEnd) >= 48 && json.charCodeAt(valueEnd) <= 57) {
    valueEnd += 1;
  }
  const prefix = json.slice(0, valueStart);
  const suffix = json.slice(valueEnd);
  return (nonce: number) => sha256Hex(`${prefix}${nonce}${suffix}`);
}

/**
 * The merkle root of a block body: native transaction hashes first, then the
 * keccak hashes of the EVM transfers, in the order they execute.
 */
export function computeMerkleRoot(
  transactions: readonly SignedTx[],
  evmHashes: readonly string[] = [],
): string {
  return merkleRoot([...transactions.map((tx) => txHash(tx)), ...evmHashes]);
}

export function medianTimestamp(history: readonly Block[]): number {
  const window = history.slice(-MEDIAN_TIME_BLOCKS).map((block) => block.header.timestamp).sort((a, b) => a - b);
  if (window.length === 0) return 0;
  const middle = Math.floor(window.length / 2);
  return window.length % 2 === 1 ? window[middle]! : Math.floor((window[middle - 1]! + window[middle]!) / 2);
}

/** Difficulty required for the block after `history`, which ends at its parent. */
export function nextDifficulty(history: readonly Block[], config: ChainConfig): number {
  const parent = history[history.length - 1];
  if (!parent) throw new ChainError("nextDifficulty needs a parent", "bad_chain");

  const interval = config.genesis.retargetInterval;
  const height = parent.header.height + 1;
  const current = parent.header.difficulty;
  if (height % interval !== 0) return current;
  if (history.length < interval + 1) return current;

  const first = history[history.length - 1 - interval]!;
  const actual = parent.header.timestamp - first.header.timestamp;
  const expected = interval * config.genesis.blockTimeMs;

  const previous = BigInt(current);
  let next = actual > 0
    ? (previous * BigInt(expected)) / BigInt(actual)
    : previous * 4n;

  // No proportional clamp: only the minimum a target needs and the integer
  // range are bounded, so a window 40x too fast raises difficulty 40x.
  if (next < 1n) next = 1n;

  const minDifficulty = BigInt(config.genesis.minDifficulty);
  if (next < minDifficulty) next = minDifficulty;
  if (next > BigInt(Number.MAX_SAFE_INTEGER)) next = BigInt(Number.MAX_SAFE_INTEGER);

  return Number(next);
}

/**
 * Reward for the block at `height`, capped so total supply never passes
 * `genesis.maxSupply`. Pass the supply before this block when the reward will
 * be credited; without it the call reports the uncapped era reward.
 */
export function blockRewardAt(config: ChainConfig, height: number, supply = 0n): bigint {
  const base = BigInt(config.genesis.blockReward);
  const interval = config.genesis.halvingInterval;
  const era = interval === 0 ? 0 : Math.floor(height / interval);
  const reward = era >= 64 ? 0n : base >> BigInt(era);
  const maxSupply = config.genesis.maxSupply;
  if (maxSupply === undefined || reward === 0n) return reward;
  const cap = BigInt(maxSupply);
  if (supply >= cap) return 0n;
  const room = cap - supply;
  return reward > room ? room : reward;
}

/** Structural validation of untrusted JSON, used for P2P blocks and stored blocks. */
export function parseBlock(input: unknown): Block {
  if (!isJsonObject(input)) throw new ChainError("block must be an object", "bad_block");
  const header = input.header;
  if (!isJsonObject(header)) throw new ChainError("block.header must be an object", "bad_block");
  const transactions = input.transactions;
  if (!Array.isArray(transactions)) throw new ChainError("block.transactions must be an array", "bad_block");

  const height = requireInteger(header.height, "header.height", 0, Number.MAX_SAFE_INTEGER);
  const version = requireInteger(header.version, "header.version", 0, 255);
  const difficulty = requireInteger(header.difficulty, "header.difficulty", 1, Number.MAX_SAFE_INTEGER);
  const nonce = requireInteger(header.nonce, "header.nonce", 0, 0xffffffff);
  const timestamp = requireInteger(header.timestamp, "header.timestamp", 1, Number.MAX_SAFE_INTEGER);

  if (typeof header.chainId !== "string" || header.chainId.length === 0) {
    throw new ChainError("block.chainId must be a string", "bad_block");
  }
  for (const field of ["prevHash", "merkleRoot", "stateRoot"] as const) {
    const value = header[field];
    if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) {
      throw new ChainError(`block.${field} must be 32 bytes of hex`, "bad_block");
    }
  }
  if (typeof header.miner !== "string") {
    throw new ChainError("block.miner must be a string", "bad_block");
  }
  let evmTransactions: string[] | undefined;
  if (input.evmTransactions !== undefined) {
    if (!Array.isArray(input.evmTransactions)) {
      throw new ChainError("block.evmTransactions must be an array", "bad_block");
    }
    evmTransactions = input.evmTransactions.map((raw) => {
      if (typeof raw !== "string" || !/^0x[0-9a-fA-F]+$/.test(raw) || raw.length % 2 !== 0) {
        throw new ChainError("block.evmTransactions must hold 0x-prefixed hex bytes", "bad_block");
      }
      return raw.toLowerCase();
    });
  }

  let feePolicyHash: string | undefined;
  if (header.feePolicyHash !== undefined) {
    if (typeof header.feePolicyHash !== "string" || !/^[0-9a-f]{64}$/.test(header.feePolicyHash)) {
      throw new ChainError("block.feePolicyHash must be 32 bytes of hex", "bad_block");
    }
    feePolicyHash = header.feePolicyHash;
  }

  const parsed: Block = {
    header: {
      version,
      chainId: header.chainId,
      height,
      prevHash: header.prevHash as string,
      merkleRoot: header.merkleRoot as string,
      stateRoot: header.stateRoot as string,
      timestamp,
      difficulty,
      nonce,
      miner: header.miner,
      ...(feePolicyHash === undefined ? {} : { feePolicyHash }),
    },
    transactions: transactions.map((transaction) => parseSignedTx(transaction)),
    ...(evmTransactions === undefined ? {} : { evmTransactions }),
  };
  return parsed;
}

function requireInteger(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new ChainError(`${name} must be an integer in [${min}, ${max}]`, "bad_block");
  }
  return value;
}

export function createGenesisBlock(config: ChainConfig, state: State): Block {
  // Genesis is version 1 on every profile; split rules start at block 1.
  const header: BlockHeader = {
    version: BLOCK_VERSION,
    chainId: config.chainId,
    height: 0,
    prevHash: ZERO_HASH,
    merkleRoot: EMPTY_MERKLE_ROOT,
    stateRoot: state.root(),
    timestamp: config.genesis.timestamp,
    difficulty: config.genesis.difficulty,
    nonce: 0,
    miner: "",
  };
  return { header: mineHeaderSync(header, config.genesis.difficulty, "genesis"), transactions: [] };
}

/**
 * Synchronous nonce search, used only for the genesis block at start-up. The
 * search starts at nonce 0 so every node that shares the config derives the
 * same genesis hash.
 */
export function mineHeaderSync(header: BlockHeader, difficulty: number, label = "block"): BlockHeader {
  const targetHex = difficultyTargetHex(difficulty);
  const hash = headerHasher(header);
  for (let nonce = header.nonce; nonce <= 0xffffffff; nonce += 1) {
    if (hash(nonce) < targetHex) return { ...header, nonce };
  }
  throw new ChainError(`${label}: no nonce found at difficulty ${difficulty}`, "mining_failed");
}

/**
 * Validates a block against the history that ends at its parent. State
 * (balances, nonces, state root) is checked by the chain, which owns the state.
 */
export function validateBlock(block: Block, history: readonly Block[], config: ChainConfig): void {
  const header = block.header;
  const parent = history[history.length - 1];
  if (!parent) throw new ChainError("validateBlock needs the parent in history", "bad_chain");

  const profile = resolveChainProfile(config);
  const expectedVersion = blockVersionForProfile(profile, header.height);
  if (header.chainId !== config.chainId) {
    throw new ChainError(`block is for chain ${header.chainId}, not ${config.chainId}`, "wrong_chain");
  }
  if (header.version !== expectedVersion) {
    throw new ChainError(
      `block at height ${header.height} must use version ${expectedVersion}, not ${header.version}`,
      "bad_block_version",
    );
  }
  const evmRaws = block.evmTransactions ?? [];
  if (profile.evmStartHeight === null && (header.version === EVM_BLOCK_VERSION || evmRaws.length > 0)) {
    throw new ChainError(
      `EVM transfers are not allowed on chain ${config.chainId}`,
      "bad_evm_transaction",
    );
  }
  if (header.version === LEGACY_BLOCK_VERSION) {
    if (header.feePolicyHash !== undefined) {
      throw new ChainError(
        "a version-1 block cannot carry a fee policy hash",
        "bad_fee_policy_hash",
      );
    }
    if (evmRaws.length > 0) {
      throw new ChainError(
        "a version-1 block cannot carry an EVM transfer",
        "bad_evm_transaction",
      );
    }
  } else if (header.version === SPLIT_BLOCK_VERSION || header.version === EVM_BLOCK_VERSION) {
    const nativeSymbol = profile.nativeCoin.symbol;
    const treasury = configuredFeeWalletFor(config.fees, nativeSymbol);
    if (!treasury) {
      throw new ChainError(
        `the ${nativeSymbol} fee treasury is not configured`,
        "missing_fee_treasury",
      );
    }
    const expectedHash = splitFeePolicyHash(
      profile,
      treasury,
      config.genesis.coins ?? [],
      config.fees.wallets,
    );
    if (header.feePolicyHash !== expectedHash) {
      throw new ChainError(
        `block fee policy hash ${header.feePolicyHash ?? "missing"} does not match ${expectedHash}`,
        "bad_fee_policy_hash",
      );
    }
    if (header.version === SPLIT_BLOCK_VERSION && evmRaws.length > 0) {
      throw new ChainError(
        "only a version-3 block can carry an EVM transfer",
        "bad_evm_transaction",
      );
    }
  }
  if (header.height !== parent.header.height + 1) {
    throw new ChainError(`block height ${header.height} does not follow ${parent.header.height}`, "bad_height");
  }
  if (header.prevHash !== blockHash(parent.header)) {
    throw new ChainError("block does not extend its stated parent", "bad_parent");
  }

  const expectedDifficulty = nextDifficulty(history, config);
  if (header.difficulty !== expectedDifficulty) {
    throw new ChainError(
      `block difficulty ${header.difficulty} does not match expected ${expectedDifficulty}`,
      "bad_difficulty",
    );
  }

  const hash = blockHash(header);
  if (!hashMeetsTarget(hash, header.difficulty)) {
    throw new ChainError(`block ${hash} does not meet difficulty ${header.difficulty}`, "bad_pow");
  }

  if (!Number.isInteger(header.timestamp)) {
    throw new ChainError("block timestamp must be an integer", "bad_timestamp");
  }
  if (header.timestamp <= medianTimestamp(history)) {
    throw new ChainError("block timestamp is not after the median of the last blocks", "bad_timestamp");
  }
  if (header.timestamp > Date.now() + MAX_FUTURE_DRIFT_MS) {
    throw new ChainError("block timestamp is too far in the future", "bad_timestamp");
  }
  if (!isValidAddress(header.miner)) {
    throw new ChainError("block miner is not a valid address", "bad_miner");
  }
  if (block.transactions.length + evmRaws.length > config.mempool.maxBlockTransactions) {
    throw new ChainError(
      `block has ${block.transactions.length + evmRaws.length} transactions, limit is ${config.mempool.maxBlockTransactions}`,
      "too_many_transactions",
    );
  }

  const nativeHashes = block.transactions.map((tx) => txHash(tx));
  if (new Set(nativeHashes).size !== nativeHashes.length) {
    throw new ChainError("block contains duplicate transactions", "duplicate_transaction");
  }

  const evmHashes: string[] = [];
  for (const raw of evmRaws) {
    const transfer = validateEvmTransfer(raw, {
      chainId: BigInt(config.evm.chainId),
      nextHeight: header.height,
      nativeSymbol: profile.nativeCoin.symbol,
      minimumFee: minimumFeeForProfile(profile),
    });
    evmHashes.push(transfer.hash);
  }
  if (new Set(evmHashes).size !== evmHashes.length) {
    throw new ChainError("block contains duplicate EVM transfers", "duplicate_transaction");
  }

  if (header.merkleRoot !== computeMerkleRoot(block.transactions, evmHashes.map((hash) => hash.slice(2)))) {
    throw new ChainError("block merkle root does not match its transactions", "bad_merkle_root");
  }
}
