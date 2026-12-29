/**
 * Compiled chain fee policy.
 *
 * Entangle keeps the approved NIGHTOWL schedule and exact policy hash. Ember
 * and Tide use the same 0.66 minimum fee from block 1 with their own native
 * symbol, fee wallet and policy hash that commits to their chain identity.
 */

import { isValidAddress, sha256Hex } from "./crypto.ts";
import { canonicalJson } from "./encoding.ts";
import { ChainError } from "./errors.ts";
import { feeUnits } from "./fees.ts";
import {
  blockVersionAt,
  nightowlFeePolicyHash,
  nightowlFeeSplit,
  nightowlForkHeight,
} from "./nightowl-fork.ts";
import type { ChainProfile, NativeCoinProfile } from "./chain-profiles.ts";
import type { SplitFeePolicy } from "./state.ts";
import { formatAmount } from "./units.ts";

/** The default network fee before Entangle's fee fork: 0.001 NIGHTOWL. */
export const DEFAULT_SEND_FEE = 100_000n;

/** Minimum fee for a coin with `decimals`, rounded up to the smallest unit. */
export function minimumFeeForDecimals(decimals: number): bigint {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) {
    throw new ChainError(`invalid asset decimals ${decimals}`, "bad_amount");
  }
  const scale = 10n ** BigInt(decimals);
  return (66n * scale + 99n) / 100n;
}

/** Minimum native fee for a profile, in base units. */
export function minimumFeeForProfile(profile: ChainProfile): bigint {
  return minimumFeeForDecimals(profile.nativeCoin.decimals);
}

/** First height that uses the split fee policy. */
export function splitStartHeight(profile: ChainProfile): number {
  if (profile.key === "entangle") return nightowlForkHeight();
  return profile.feeStartHeight;
}

/**
 * The fee used by `wallet send` when `--fee` is omitted. Entangle keeps the
 * legacy 0.001 before the fork; every split-policy height uses the minimum.
 */
export function sendFeeForProfile(
  profile: ChainProfile,
  height: number,
  coinDecimals?: number,
): bigint {
  if (height < splitStartHeight(profile)) return DEFAULT_SEND_FEE;
  return coinDecimals === undefined
    ? minimumFeeForProfile(profile)
    : minimumFeeForDecimals(coinDecimals);
}

/** Split a split-policy fee into its treasury and coin-wallet shares. */
export function splitFee(
  fee: bigint,
  minimum: bigint,
  options: { coin?: boolean; hasOwnWallet?: boolean } = {},
): { miner: bigint; treasury: bigint; coinWallet: bigint } {
  return nightowlFeeSplit(fee, minimum, options);
}

/** A genesis coin and the accounts that receive its genesis allocation. */
export interface GenesisCoinAccounts {
  symbol: string;
  decimals?: number;
  allocations: readonly { address: string }[];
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

/** Canonical fee-policy hash for a profile. */
export function feePolicyHashForProfile(
  profile: ChainProfile,
  treasury: string,
  coins: readonly GenesisCoinAccounts[] = [],
  feeWallets: Readonly<Record<string, string>> = {},
): string {
  if (profile.key === "entangle") {
    return nightowlFeePolicyHash(treasury, coins, feeWallets);
  }
  const { coinMinimumFees, coinFeeWallets } = coinPolicyMaps(coins, feeWallets);
  const minimums: Record<string, string> = {};
  for (const key of Object.keys(coinMinimumFees).sort()) {
    minimums[key] = coinMinimumFees[key]!.toString();
  }
  const wallets: Record<string, string> = {};
  for (const key of Object.keys(coinFeeWallets).sort()) {
    wallets[key] = coinFeeWallets[key]!;
  }
  return sha256Hex(
    canonicalJson({
      policy: profile.feePolicyTag,
      chainId: profile.chainId,
      nativeSymbol: profile.nativeCoin.symbol,
      minimumFee: minimumFeeForProfile(profile).toString(),
      minerBps: 0,
      treasuryBps: 10_000,
      treasury,
      feeAsset: "transfer-coin",
      feeSplit: "minimum-to-native-excess-to-coin-wallet",
      coinMinimumFees: minimums,
      coinFeeWallets: wallets,
    }),
  );
}

/** Build the split policy in force at and after the profile's fee start. */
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
    policyHash: feePolicyHashForProfile(profile, treasury, coins, feeWallets),
  };
}

/** Block version at `height` for a profile. Genesis is always version 1. */
export function blockVersionForProfile(profile: ChainProfile, height: number): number {
  if (!Number.isInteger(height) || height < 1) return 1;
  if (profile.key === "entangle") {
    // Keep the live EVM fork height override behavior for Entangle tests.
    return blockVersionAt(height);
  }
  return height >= splitStartHeight(profile) ? profile.finalBlockVersion : 1;
}

/** Format a fee amount in a native coin's units. */
export function formatFee(
  amount: bigint,
  coin: Pick<NativeCoinProfile, "decimals">,
): string {
  const unit = 10n ** BigInt(coin.decimals);
  const whole = amount / unit;
  const fraction = (amount % unit).toString().padStart(coin.decimals, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : `${whole}`;
}

/** Convenience helper used by tests and fee messages. */
export function feeSymbolLabel(profile: ChainProfile, fee: bigint, minimum: bigint): string {
  return `${formatAmount(fee)} ${profile.nativeCoin.symbol} (minimum ${formatAmount(minimum)})`;
}

/** The native fee in base units for a coin with the profile's decimals. */
export function profileNativeFeeUnits(profile: ChainProfile): bigint {
  return feeUnits(profile.nativeCoin.decimals);
}
