/**
 * The NIGHTOWL fee fork compatibility layer.
 *
 * Generic split-policy, hash and block-version helpers live in
 * `fee-policy.ts` and read the active chain profile. This file keeps the old
 * NIGHTOWL names and constants for existing callers and tests, and preserves
 * the exact Entangle fee-policy hash.
 */

import { ENTANGLE_PROFILE } from "./chain-profiles.ts";
import {
  blockVersionForProfile,
  EVM_BLOCK_VERSION,
  feePolicyForProfile,
  LEGACY_BLOCK_VERSION,
  minimumFeeForDecimals,
  minimumFeeForProfile,
  nightowlForkHeight,
  setNightowlForkHeightForTests,
  splitFee,
  splitFeePolicyHash,
  SPLIT_BLOCK_VERSION,
} from "./fee-policy.ts";
import { parseAssetAmount } from "./fees.ts";
import type { SplitFeePolicy } from "./state.ts";
import type { GenesisCoinAccounts } from "./types.ts";

export { nightowlForkHeight, setNightowlForkHeightForTests };

export const NIGHTOWL_LEGACY_BLOCK_VERSION = LEGACY_BLOCK_VERSION;
export const NIGHTOWL_BLOCK_VERSION = SPLIT_BLOCK_VERSION;
/** The EVM block version: version 2 with an EVM transfer list allowed. */
export const NIGHTOWL_EVM_BLOCK_VERSION = EVM_BLOCK_VERSION;

/** The first version-2 block. */
export const NIGHTOWL_FORK_HEIGHT = ENTANGLE_PROFILE.splitStartHeight;

/** The smallest version-2 native fee, the same 0.66 NIGHTOWL the legacy surcharge added. */
export const NIGHTOWL_MINIMUM_FEE = minimumFeeForProfile(ENTANGLE_PROFILE);

/** 0% of the version-2 fee to the miner; the fee wallets take 100%. */
export const NIGHTOWL_MINER_BPS = 0;
export const NIGHTOWL_TREASURY_BPS = 10_000 - NIGHTOWL_MINER_BPS;

/** The network fee `wallet send` charges when `--fee` is omitted, before the fork. */
export const DEFAULT_SEND_FEE = parseAssetAmount("0.001", ENTANGLE_PROFILE.nativeCoin.decimals);

/**
 * The fee `wallet send` should use when the caller did not pass `--fee`.
 * Kept for Entangle callers; new code passes the active profile.
 */
export function sendFeeAt(height: number, coinDecimals?: number): bigint {
  if (!Number.isInteger(height) || height < nightowlForkHeight()) return DEFAULT_SEND_FEE;
  return coinDecimals === undefined
    ? NIGHTOWL_MINIMUM_FEE
    : minimumFeeForDecimals(coinDecimals);
}

export { minimumFeeForDecimals };

/** Block version at a height on the live NIGHTOWL profile. */
export function blockVersionAt(height: number): number {
  return blockVersionForProfile(ENTANGLE_PROFILE, height);
}

export type { GenesisCoinAccounts };

/** Splits a version-2 fee the way `State.executeSplit` does. */
export function nightowlFeeSplit(
  fee: bigint,
  minimum = NIGHTOWL_MINIMUM_FEE,
  options: { coin?: boolean; hasOwnWallet?: boolean } = {},
): { miner: bigint; treasury: bigint; coinWallet: bigint } {
  return splitFee(fee, minimum, options);
}

/** The NIGHTOWL split policy in force at and after the fork. */
export function nightowlFeePolicy(
  treasury: string,
  coins: readonly GenesisCoinAccounts[] = [],
  feeWallets: Readonly<Record<string, string>> = {},
): SplitFeePolicy {
  return feePolicyForProfile(ENTANGLE_PROFILE, treasury, coins, feeWallets);
}

/** The canonical NIGHTOWL fee-policy hash committed by a version-2 header. */
export function nightowlFeePolicyHash(
  treasury: string,
  coins: readonly GenesisCoinAccounts[] = [],
  feeWallets: Readonly<Record<string, string>> = {},
): string {
  return splitFeePolicyHash(ENTANGLE_PROFILE, treasury, coins, feeWallets);
}
