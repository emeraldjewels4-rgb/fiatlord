/**
 * Generic fee-policy engine.
 *
 * The NIGHTOWL schedule is one compiled profile. Ember and Tide use the same
 * split policy from block 1, but their own native coin, fee wallet and policy
 * hash inputs. Entangle keeps the exact NIGHTOWL hash bytes from before this
 * file was introduced.
 */

import type { ChainProfile } from "./chain-profiles.ts";
import { isValidAddress, sha256Hex } from "./crypto.ts";
import { canonicalJson } from "./encoding.ts";
import type { JsonValue } from "./encoding.ts";
import { ChainError } from "./errors.ts";
import { evmForkHeight } from "./evm-tx.ts";
import type { SplitFeePolicy } from "./state.ts";
import type { GenesisCoinAccounts } from "./types.ts";
import { parseAssetAmount } from "./fees.ts";
import { formatAmount } from "./units.ts";

export const LEGACY_BLOCK_VERSION = 1;
export const SPLIT_BLOCK_VERSION = 2;
export const EVM_BLOCK_VERSION = 3;

/** 0.66 of one native coin, rounded up to the smallest unit. */
export function minimumFeeForDecimals(decimals: number): bigint {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) {
    throw new ChainError(`invalid asset decimals ${decimals}`, "bad_amount");
  }
  const scale = 10n ** BigInt(decimals);
  return (66n * scale + 99n) / 100n;
}

export function minimumFeeForProfile(profile: ChainProfile): bigint {
  return minimumFeeForDecimals(profile.nativeCoin.decimals);
}

/** Default fee for `wallet send` or a native fee-wallet burn at one height. */
export function sendFeeForProfile(
  profile: ChainProfile,
  height: number,
  coinDecimals?: number,
): bigint {
  const nativeDecimals = profile.nativeCoin.decimals;
  if (!Number.isInteger(height) || height < splitStartHeight(profile)) {
    return parseAssetAmount("0.001", nativeDecimals);
  }
  return coinDecimals === undefined
    ? minimumFeeForProfile(profile)
    : minimumFeeForDecimals(coinDecimals);
}

/** A height a test pinned in place of the NIGHTOWL fork height, or null. */
let nightowlForkOverride: number | null = null;

export function nightowlForkHeight(): number {
  return nightowlForkOverride ?? 172_800;
}

export function setNightowlForkHeightForTests(height: number | null): void {
  if (height !== null && (!Number.isInteger(height) || height < 0)) {
    throw new ChainError(
      `a test fork height must be a non-negative integer, got ${height}`,
      "bad_fork_height",
    );
  }
  nightowlForkOverride = height;
}

/** First height that uses the split fee policy. */
export function splitStartHeight(profile: ChainProfile): number {
  return profile.key === "entangle" ? nightowlForkHeight() : profile.splitStartHeight;
}

/** Block version required at one height for a profile. */
export function blockVersionForProfile(profile: ChainProfile, height: number): number {
  if (!Number.isInteger(height) || height < 1) return LEGACY_BLOCK_VERSION;
  if (profile.key === "entangle") {
    if (height >= evmForkHeight()) return EVM_BLOCK_VERSION;
    return height >= splitStartHeight(profile) ? SPLIT_BLOCK_VERSION : LEGACY_BLOCK_VERSION;
  }
  return height >= profile.splitStartHeight ? SPLIT_BLOCK_VERSION : LEGACY_BLOCK_VERSION;
}

function lookupFeeWallet(
  wallets: Readonly<Record<string, string>>,
  symbol: string,
): string | undefined {
  return wallets[symbol.toLowerCase()] ?? wallets[symbol.toUpperCase()] ?? wallets[symbol];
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

export function splitFee(
  fee: bigint,
  minimum: bigint,
  options: { coin?: boolean; hasOwnWallet?: boolean; nativeSymbol?: string } = {},
): { miner: bigint; treasury: bigint; coinWallet: bigint } {
  if (fee < 0n) {
    throw new ChainError("a version-2 fee cannot be negative", "bad_amount");
  }
  if (fee < minimum) {
    throw new ChainError(
      `a version-2 fee of ${formatAmount(fee)} is below the ${formatAmount(minimum)} minimum`,
      "fee_below_minimum",
    );
  }
  if (!options.coin) {
    return { miner: 0n, treasury: fee, coinWallet: 0n };
  }
  const coinWallet = fee - minimum;
  if (coinWallet > 0n && options.hasOwnWallet === false) {
    throw new ChainError(
      "a coin fee above the minimum needs the coin's own fee wallet in fees.wallets.<coin>",
      "missing_coin_fee_wallet",
    );
  }
  return { miner: 0n, treasury: minimum, coinWallet };
}

/** The canonical hash inputs for a split-policy header. */
export function splitFeePolicyHash(
  profile: ChainProfile,
  treasury: string,
  coins: readonly GenesisCoinAccounts[] = [],
  feeWallets: Readonly<Record<string, string>> = {},
): string {
  const { coinMinimumFees, coinFeeWallets } = coinPolicyMaps(coins, feeWallets);
  const minimums: Record<string, string> = {};
  for (const key of Object.keys(coinMinimumFees).sort()) {
    minimums[key] = coinMinimumFees[key]!.toString();
  }
  const wallets: Record<string, string> = {};
  for (const key of Object.keys(coinFeeWallets).sort()) {
    wallets[key] = coinFeeWallets[key]!;
  }
  const payload: Record<string, unknown> = {
    policy: profile.policyTag,
    minimumFee: minimumFeeForProfile(profile).toString(),
    minerBps: 0,
    treasuryBps: 10_000,
    treasury,
    feeAsset: "transfer-coin",
    feeSplit: profile.feeSplitTag,
    coinMinimumFees: minimums,
    coinFeeWallets: wallets,
  };
  // Entangle must keep the exact old JSON keys and order. New chains commit to
  // their chain ID and native symbol too, so one policy hash cannot cross chains.
  if (profile.includeChainIdentityInPolicyHash) {
    payload.chainId = profile.chainId;
    payload.nativeSymbol = profile.nativeCoin.symbol;
  }
  return sha256Hex(canonicalJson(payload as unknown as JsonValue));
}

/** Builds the split policy for a profile. */
export function feePolicyForProfile(
  profile: ChainProfile,
  treasury: string,
  coins: readonly GenesisCoinAccounts[] = [],
  feeWallets: Readonly<Record<string, string>> = {},
): SplitFeePolicy {
  if (!isValidAddress(treasury)) {
    throw new ChainError(
      `the ${profile.nativeCoin.symbol} fee treasury ${JSON.stringify(treasury)} is not a valid address`,
      "bad_fee_treasury",
    );
  }
  const { coinMinimumFees, coinFeeWallets } = coinPolicyMaps(coins, feeWallets);
  return {
    mode: "split",
    nativeSymbol: profile.nativeCoin.symbol,
    minimumFee: minimumFeeForProfile(profile),
    minerBps: 0,
    treasuryBps: 10_000,
    treasury,
    coinMinimumFees,
    coinFeeWallets,
    policyHash: splitFeePolicyHash(profile, treasury, coins, feeWallets),
  };
}
