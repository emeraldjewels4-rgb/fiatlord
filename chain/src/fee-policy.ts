/**
 * Fee-policy helpers shared by the chain, CLI, RPC and peer layers.
 *
 * Entangle keeps the compiled NIGHTOWL policy and its exact policy hash. Ember
 * and Tide pay the native minimum from the first block; their hash includes the
 * chain identity and native symbol so the two chains can never share blocks.
 */

import type { ChainProfile } from "./chain-profiles.ts";
import { isValidAddress, sha256Hex } from "./crypto.ts";
import { canonicalJson } from "./encoding.ts";
import type { JsonValue } from "./encoding.ts";
import { ChainError } from "./errors.ts";
import {
  DEFAULT_SEND_FEE,
  NIGHTOWL_BLOCK_VERSION,
  NIGHTOWL_LEGACY_BLOCK_VERSION,
  blockVersionAt,
  minimumFeeForDecimals,
  nightowlFeePolicy,
  nightowlFeePolicyHash,
  nightowlFeeSplit,
  nightowlForkHeight,
  sendFeeAt,
} from "./nightowl-fork.ts";
import type { GenesisCoinAccounts } from "./nightowl-fork.ts";
import type { SplitFeePolicy } from "./state.ts";

const MINER_BPS = 0;
const TREASURY_BPS = 10_000;
const NEW_CHAIN_POLICY_TAG = "native-fee-split-v1";

function lookupFeeWallet(
  wallets: Readonly<Record<string, string>>,
  symbol: string,
): string | undefined {
  return wallets[symbol.toLowerCase()] ?? wallets[symbol.toUpperCase()] ?? wallets[symbol];
}

function sortedStrings(values: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of Object.keys(values).sort()) out[key] = values[key]!;
  return out;
}

function coinPolicyMaps(
  coins: readonly GenesisCoinAccounts[],
  feeWallets: Readonly<Record<string, string>>,
): { coinMinimumFees: Record<string, bigint>; coinFeeWallets: Record<string, string> } {
  const coinMinimumFees: Record<string, bigint> = {};
  const coinFeeWallets: Record<string, string> = {};
  for (const coin of [...coins].sort((a, b) => (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0))) {
    if (typeof coin.decimals === "number") {
      coinMinimumFees[coin.symbol] = minimumFeeForDecimals(coin.decimals);
    }
    const wallet = lookupFeeWallet(feeWallets, coin.symbol);
    if (wallet !== undefined) {
      if (!isValidAddress(wallet)) {
        throw new ChainError(
          `the fee wallet for ${coin.symbol} ${JSON.stringify(wallet)} is not a valid address`,
          "bad_fee_wallet",
        );
      }
      coinFeeWallets[coin.symbol] = wallet;
    }
  }
  return { coinMinimumFees, coinFeeWallets };
}

/** The first height that uses the split fee policy. */
export function splitStartHeight(profile: ChainProfile): number {
  return profile.key === "entangle" ? nightowlForkHeight() : 1;
}

/** The block version a header at `height` must carry for this profile. */
export function blockVersionForProfile(profile: ChainProfile, height: number): number {
  if (profile.key === "entangle") return blockVersionAt(height);
  // Ember and Tide start their split-fee block at height 1. EVM stays off.
  if (!Number.isInteger(height) || height < 1) return NIGHTOWL_LEGACY_BLOCK_VERSION;
  return NIGHTOWL_BLOCK_VERSION;
}

/** The smallest native fee for a profile, in native units. */
export function minimumFeeForProfile(profile: ChainProfile): bigint {
  return minimumFeeForDecimals(profile.nativeCoin.decimals);
}

/** The default wallet-send fee at `height`, in native or coin units. */
export function sendFeeForProfile(
  profile: ChainProfile,
  height: number,
  coinDecimals?: number,
): bigint {
  if (profile.key === "entangle") return sendFeeAt(height, coinDecimals);
  if (height < splitStartHeight(profile)) return DEFAULT_SEND_FEE;
  return coinDecimals === undefined
    ? minimumFeeForProfile(profile)
    : minimumFeeForDecimals(coinDecimals);
}

function newChainFeePolicyHash(
  profile: ChainProfile,
  treasury: string,
  coins: readonly GenesisCoinAccounts[],
  feeWallets: Readonly<Record<string, string>>,
): string {
  if (!isValidAddress(treasury)) {
    throw new ChainError(
      `the ${profile.nativeCoin.symbol} fee treasury ${JSON.stringify(treasury)} is not a valid address`,
      "bad_fee_treasury",
    );
  }
  const { coinMinimumFees, coinFeeWallets } = coinPolicyMaps(coins, feeWallets);
  const minimums: Record<string, string> = {};
  for (const key of Object.keys(coinMinimumFees).sort()) {
    minimums[key] = coinMinimumFees[key]!.toString();
  }
  const hashInput: JsonValue = {
    policy: NEW_CHAIN_POLICY_TAG,
    chainId: profile.chainId,
    nativeSymbol: profile.nativeCoin.symbol,
    minimumFee: minimumFeeForProfile(profile).toString(),
    minerBps: MINER_BPS,
    treasuryBps: TREASURY_BPS,
    treasury,
    feeAsset: "transfer-coin",
    feeSplit: "native-fee-to-native-wallet",
    coinMinimumFees: minimums,
    coinFeeWallets: sortedStrings(coinFeeWallets),
  };
  return sha256Hex(canonicalJson(hashInput));
}

/** The canonical split-policy hash for a profile and block height. */
export function feePolicyHashForProfile(
  profile: ChainProfile,
  treasury: string,
  coins: readonly GenesisCoinAccounts[] = [],
  feeWallets: Readonly<Record<string, string>> = {},
): string {
  if (profile.key === "entangle") {
    return nightowlFeePolicyHash(treasury, coins, feeWallets);
  }
  return newChainFeePolicyHash(profile, treasury, coins, feeWallets);
}

/** The compiled split fee policy for a profile. */
export function feePolicyForProfile(
  profile: ChainProfile,
  treasury: string,
  coins: readonly GenesisCoinAccounts[] = [],
  feeWallets: Readonly<Record<string, string>> = {},
): SplitFeePolicy {
  if (profile.key === "entangle") {
    return nightowlFeePolicy(treasury, coins, feeWallets);
  }
  const policyHash = newChainFeePolicyHash(profile, treasury, coins, feeWallets);
  const { coinMinimumFees, coinFeeWallets } = coinPolicyMaps(coins, feeWallets);
  return {
    mode: "split",
    nativeSymbol: profile.nativeCoin.symbol,
    minimumFee: minimumFeeForProfile(profile),
    minerBps: MINER_BPS,
    treasuryBps: TREASURY_BPS,
    treasury,
    coinMinimumFees,
    coinFeeWallets,
    policyHash,
  };
}

/** Splits a split-policy fee the same way `State.executeSplit` does. */
export function splitFee(
  fee: bigint,
  minimum: bigint,
  options: { coin?: boolean; hasOwnWallet?: boolean } = {},
): ReturnType<typeof nightowlFeeSplit> {
  return nightowlFeeSplit(fee, minimum, options);
}
