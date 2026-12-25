/**
 * Fee rules.
 *
 * The NIGHTOWL protocol fee is a fixed amount of the asset's own unit. The EVM desk
 * fee is a basis-point share of the source amount, rounded down to the source
 * asset's smallest unit. Each asset is collected in its own fee wallet;
 * nothing is converted before the monthly burn.
 */

import type { FeesConfig } from "./config.ts";
import { ChainError } from "./errors.ts";

// Fee policy is deliberately compiled, not read from config or the environment.
// Changing a rate is a code change that goes through review and a release.
export const NIGHTOWL_FEE_PER_ASSET = "0.66";
export const NIGHTOWL_FEE_ACTIVATION_HEIGHT = 0;
export const EVM_FEE_BPS = 10;
export const MAX_FEE_BPS = 9_999;
const BPS_SCALE = 10_000n;

const ASSET_AMOUNT = /^(\d+)(?:\.(\d{1,36}))?$/;

/** "0.66" at 8 decimals -> 66000000n. */
export function parseAssetAmount(text: string, decimals: number): bigint {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) {
    throw new ChainError(`invalid asset decimals ${decimals}`, "bad_amount");
  }
  const match = ASSET_AMOUNT.exec(text.trim());
  if (!match) throw new ChainError(`invalid asset amount ${JSON.stringify(text)}`, "bad_amount");
  const fraction = (match[2] ?? "").padEnd(decimals, "0").slice(0, decimals);
  return BigInt(match[1]!) * 10n ** BigInt(decimals) + BigInt(fraction || "0");
}

/** The compiled NIGHTOWL protocol fee in the asset's smallest unit. */
export function feeUnits(decimals: number): bigint {
  return parseAssetAmount(NIGHTOWL_FEE_PER_ASSET, decimals);
}

/** Case-insensitive configured fee-wallet lookup, regardless of `enabled`. */
export function configuredFeeWalletFor(config: FeesConfig, asset: string): string | null {
  return config.wallets[asset.toLowerCase()] ?? config.wallets[asset.toUpperCase()] ?? null;
}

/** Case-insensitive fee-wallet lookup for an active fee switch. */
export function feeWalletFor(config: FeesConfig, asset: string): string | null {
  if (!config.enabled) return null;
  return configuredFeeWalletFor(config, asset);
}

/** The compiled EVM desk-fee rate; every asset uses the same basis points. */
export function evmFeeBps(): number {
  return EVM_FEE_BPS;
}

export interface AssetFee {
  asset: string;
  /** Integer amount in the asset's smallest unit. */
  amount: string;
  wallet: string;
  /** Basis points of the source amount used to derive the amount. */
  bps: number;
}

/**
 * The EVM fee metadata attached to a quote. A wallet is required for a fee to
 * be actionable; a zero result means no fee, never a rounded-up fee.
 */
export function assetFee(
  config: FeesConfig,
  asset: string,
  amount: bigint,
): AssetFee | null {
  if (amount < 0n) {
    throw new ChainError("the fee source amount cannot be negative", "bad_amount");
  }
  const wallet = feeWalletFor(config, asset);
  if (!wallet) return null;
  const bps = evmFeeBps();
  if (!Number.isInteger(bps) || bps < 0 || bps > MAX_FEE_BPS) {
    throw new ChainError(`the EVM fee for ${asset} must be an integer between 0 and ${MAX_FEE_BPS} bps`, "bad_fee");
  }
  const fee = (amount * BigInt(bps)) / BPS_SCALE;
  if (fee <= 0n) return null;
  return {
    asset: asset.toLowerCase(),
    amount: fee.toString(),
    wallet,
    bps,
  };
}

/**
 * A burn destination, if the operator configured one for this asset. An empty
 * or whitespace value is the same as no burn destination, so a blank config or
 * environment entry is safe.
 */
export function burnAddressFor(config: FeesConfig, asset: string): string | null {
  const value = config.burnAddresses[asset.toLowerCase()] ?? config.burnAddresses[asset.toUpperCase()];
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}
