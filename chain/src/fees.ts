/**
 * Fee rules.
 *
 * The fee is a fixed amount of the asset's own unit, not an AUD amount. The
 * default 0.66 therefore means 0.66 LVR for an LVR transfer, 0.66 BTC for a
 * BTC trade, 0.66 USDC for a USDC swap, and so on. Each asset is collected in
 * its own fee wallet; nothing is converted before the monthly burn.
 */

import type { FeesConfig } from "./config.ts";
import { ChainError } from "./errors.ts";

export const DEFAULT_FEE_PER_ASSET = "0.66";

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

/** The configured fee in the asset's smallest unit. */
export function feeUnits(config: FeesConfig, decimals: number): bigint {
  return parseAssetAmount(config.perAsset || DEFAULT_FEE_PER_ASSET, decimals);
}

/** Case-insensitive fee-wallet lookup. */
export function feeWalletFor(config: FeesConfig, asset: string): string | null {
  if (!config.enabled) return null;
  return config.wallets[asset.toLowerCase()] ?? config.wallets[asset.toUpperCase()] ?? null;
}

export interface AssetFee {
  asset: string;
  /** Integer amount in the asset's smallest unit. */
  amount: string;
  wallet: string;
}

/**
 * The fee metadata attached to a quote. A wallet is required for a fee to be
 * actionable; without one the quote is still returned but no fee is charged.
 */
export function assetFee(
  config: FeesConfig,
  asset: string,
  decimals: number | undefined,
): AssetFee | null {
  const wallet = feeWalletFor(config, asset);
  if (!wallet) return null;
  if (decimals === undefined) {
    throw new ChainError(`decimals are required to charge the ${asset} service fee`, "bad_request");
  }
  return {
    asset: asset.toLowerCase(),
    amount: feeUnits(config, decimals).toString(),
    wallet,
  };
}

/** A burn destination, if the operator configured one for this asset. */
export function burnAddressFor(config: FeesConfig, asset: string): string | null {
  return config.burnAddresses[asset.toLowerCase()] ?? config.burnAddresses[asset.toUpperCase()] ?? null;
}
