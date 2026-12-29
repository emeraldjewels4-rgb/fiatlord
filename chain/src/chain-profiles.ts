/**
 * Compiled chain profiles.
 *
 * A profile is the consensus identity of one chain: its native coin and its
 * fee/block schedule. The profile follows the chain ID. Old unit tests that
 * use a test chain ID still resolve by their native coin, while the config
 * loader rejects unknown production chain IDs.
 */

import { ChainError } from "./errors.ts";
import type { NativeCoinConfig } from "./types.ts";
import { DEFAULT_NATIVE_COIN } from "./types.ts";

export type ChainProfileKey = "entangle" | "ember" | "tide";
export type FeeRule = "entangle-legacy-then-split" | "native-split-from-block-1";

export interface ChainProfile {
  key: ChainProfileKey;
  chainId: string;
  nativeCoin: NativeCoinConfig;
  feeRule: FeeRule;
  /** First block that uses the split fee policy. */
  splitStartHeight: number;
  /** First block that allows EVM transfers; null means EVM stays off. */
  evmStartHeight: number | null;
  maxBlockVersion: number;
  /** Reserved EVM chain ID for this profile; it must not change. */
  evmChainId: number;
  explorerBasePath: string;
  policyTag: string;
  feeSplitTag: string;
  includeChainIdentityInPolicyHash: boolean;
}

export const NIGHTOWL_NATIVE_COIN: NativeCoinConfig = { ...DEFAULT_NATIVE_COIN };

export const ENTANGLE_PROFILE: ChainProfile = {
  key: "entangle",
  chainId: "loveriver-entangle-1",
  nativeCoin: { ...NIGHTOWL_NATIVE_COIN },
  feeRule: "entangle-legacy-then-split",
  splitStartHeight: 172_800,
  evmStartHeight: 345_600,
  maxBlockVersion: 3,
  evmChainId: 7712,
  explorerBasePath: "/",
  policyTag: "nightowl-fee-split-v3",
  feeSplitTag: "minimum-to-nightowl-excess-to-coin-wallet",
  includeChainIdentityInPolicyHash: false,
};

export const EMBER_PROFILE: ChainProfile = {
  key: "ember",
  chainId: "loveriver-ember-1",
  nativeCoin: { name: "Ember", symbol: "EMBR", decimals: 8 },
  feeRule: "native-split-from-block-1",
  splitStartHeight: 1,
  evmStartHeight: null,
  maxBlockVersion: 2,
  evmChainId: 7713,
  explorerBasePath: "/ember/",
  policyTag: "native-fee-split-v1",
  feeSplitTag: "native-fee-to-native-wallet",
  includeChainIdentityInPolicyHash: true,
};

export const TIDE_PROFILE: ChainProfile = {
  key: "tide",
  chainId: "loveriver-tide-1",
  nativeCoin: { name: "Tide", symbol: "TIDE", decimals: 8 },
  feeRule: "native-split-from-block-1",
  splitStartHeight: 1,
  evmStartHeight: null,
  maxBlockVersion: 2,
  evmChainId: 7714,
  explorerBasePath: "/tide/",
  policyTag: "native-fee-split-v1",
  feeSplitTag: "native-fee-to-native-wallet",
  includeChainIdentityInPolicyHash: true,
};

export const CHAIN_PROFILES: Readonly<Record<string, ChainProfile>> = {
  [ENTANGLE_PROFILE.chainId]: ENTANGLE_PROFILE,
  [EMBER_PROFILE.chainId]: EMBER_PROFILE,
  [TIDE_PROFILE.chainId]: TIDE_PROFILE,
};

const TEST_CHAIN_PATTERN = /^loveriver-(entangle|ember|tide)-test-[a-z0-9-]+$/;
/** Local wallet-generation tests use this legacy Entangle-compatible chain ID. */
const LEGACY_LOCAL_CHAIN_PATTERN = /^drughub-local-\d+$/;

interface ProfileConfig {
  chainId: string;
  nativeCoin?: NativeCoinConfig;
}

function selectedNativeCoin(config: ProfileConfig): NativeCoinConfig {
  return config.nativeCoin ?? NIGHTOWL_NATIVE_COIN;
}

/** Returns the compiled profile for a known or test chain ID, or null. */
export function chainProfile(chainId: string): ChainProfile | null {
  if (Object.hasOwn(CHAIN_PROFILES, chainId)) return CHAIN_PROFILES[chainId]!;
  const match = TEST_CHAIN_PATTERN.exec(chainId);
  if (match) {
    const key = match[1] as ChainProfileKey;
    if (key === "entangle") return ENTANGLE_PROFILE;
    if (key === "ember") return EMBER_PROFILE;
    if (key === "tide") return TIDE_PROFILE;
  }
  if (LEGACY_LOCAL_CHAIN_PATTERN.test(chainId)) return ENTANGLE_PROFILE;
  return null;
}

/** Throws when a loaded config uses an unknown chain ID. */
export function requireChainProfile(chainId: string): ChainProfile {
  const profile = chainProfile(chainId);
  if (!profile) {
    throw new ChainError(`unknown chain ID ${JSON.stringify(chainId)}`, "config_invalid");
  }
  return profile;
}

/** Checks the native coin against the chain profile without changing the coin. */
export function profileForNativeCoin(profile: ChainProfile, nativeCoin: NativeCoinConfig): ChainProfile {
  const expected = profile.nativeCoin;
  if (
    nativeCoin.symbol !== expected.symbol ||
    nativeCoin.decimals !== expected.decimals ||
    nativeCoin.name !== expected.name
  ) {
    throw new ChainError(
      `chain ${profile.chainId} needs native coin ${expected.name} (${expected.symbol}) with ${expected.decimals} decimals`,
      "config_invalid",
    );
  }
  return profile;
}

/**
 * Strict profile resolution for loaded configs. Unknown chain IDs fail closed.
 * Test chain IDs resolve to the matching compiled profile.
 */
export function resolveLoadedProfile(config: ProfileConfig): ChainProfile {
  const profile = requireChainProfile(config.chainId);
  return profileForNativeCoin(profile, selectedNativeCoin(config));
}

/**
 * Runtime profile resolution. Known and test chain IDs use the strict rule.
 * Older unit tests that build a config directly with a custom chain ID still
 * resolve by native coin, so no consensus rule silently changes for them.
 */
export function resolveChainProfile(config: ProfileConfig): ChainProfile {
  const known = chainProfile(config.chainId);
  const nativeCoin = selectedNativeCoin(config);
  if (known) return profileForNativeCoin(known, nativeCoin);
  for (const profile of [ENTANGLE_PROFILE, EMBER_PROFILE, TIDE_PROFILE]) {
    const expected = profile.nativeCoin;
    if (
      nativeCoin.symbol === expected.symbol &&
      nativeCoin.decimals === expected.decimals &&
      nativeCoin.name === expected.name
    ) {
      return profile;
    }
  }
  throw new ChainError(`unknown chain ID ${JSON.stringify(config.chainId)}`, "config_invalid");
}
