/**
 * Compiled chain profiles.
 *
 * A profile fixes the chain identity, native coin, fee start height, block
 * versions, EVM allowance and deploy paths. Entangle keeps its live consensus
 * parameters; Ember and Tide are new chains with their own native coin and fee
 * policy from block 1.
 */

import { ChainError } from "./errors.ts";
import type { ChainConfig } from "./config.ts";

export type ChainProfileKey = "entangle" | "ember" | "tide";

export interface NativeCoinProfile {
  name: string;
  symbol: string;
  decimals: number;
}

export interface ChainProfile {
  key: ChainProfileKey;
  chainId: string;
  nativeCoin: NativeCoinProfile;
  nativeSymbol: string;
  configFile: string;
  serviceUser: string;
  installDir: string;
  dataDir: string;
  feeDir: string;
  envFile: string;
  backupDir: string;
  minerKey: string;
  redisPrefix: string;
  nodeUnit: string;
  feeUnit: string;
  feeTimer: string;
  p2pPort: number;
  rpcPort: number;
  evmPort: number;
  evmChainId: number;
  explorerBasePath: string;
  /** The first block that uses the split fee policy. Genesis is always block 0. */
  feeStartHeight: number;
  /** Final block version for the profile while EVM is off; Entangle also has v3. */
  finalBlockVersion: number;
  /** Whether this profile may ever enable the EVM endpoint. */
  evmAllowed: boolean;
  /** Tag used by new-chain fee policy hashes; Entangle keeps its legacy tag. */
  feePolicyTag: string;
}

function profile(
  key: ChainProfileKey,
  chainId: string,
  nativeCoin: NativeCoinProfile,
  options: {
    configFile: string;
    p2pPort: number;
    rpcPort: number;
    evmPort: number;
    evmChainId: number;
    explorerBasePath: string;
    feeStartHeight: number;
    evmAllowed: boolean;
  },
): ChainProfile {
  const prefix = key === "entangle" ? "loveriver" : `loveriver-${key}`;
  const isEntangle = key === "entangle";
  const serviceUser = `loveriver-${key}`;
  const installDir = isEntangle ? "/opt/loveriver-entangle" : `/opt/${prefix}`;
  const dataDir = isEntangle ? "/var/lib/loveriver-entangle" : `/var/lib/${prefix}`;
  return {
    key,
    chainId,
    nativeCoin,
    nativeSymbol: nativeCoin.symbol,
    configFile: options.configFile,
    serviceUser,
    installDir,
    dataDir,
    feeDir: `${dataDir}/fee-wallets`,
    envFile: isEntangle ? "/etc/loveriver-entangle.env" : `/etc/${prefix}.env`,
    backupDir: isEntangle ? "/var/backups/loveriver-entangle" : `/var/backups/${prefix}`,
    minerKey: isEntangle ? "/etc/loveriver-entangle/miner.json" : `/etc/${prefix}/miner.json`,
    redisPrefix: isEntangle ? "loveriver:ratelimit" : `loveriver:ratelimit:${key}`,
    nodeUnit: `${serviceUser}.service`,
    feeUnit: `${serviceUser}-fee-burn.service`,
    feeTimer: `${serviceUser}-fee-burn.timer`,
    p2pPort: options.p2pPort,
    rpcPort: options.rpcPort,
    evmPort: options.evmPort,
    evmChainId: options.evmChainId,
    explorerBasePath: options.explorerBasePath,
    feeStartHeight: options.feeStartHeight,
    finalBlockVersion: isEntangle ? 3 : 2,
    evmAllowed: options.evmAllowed,
    feePolicyTag: isEntangle ? "nightowl-fee-split-v3" : `${key}-fee-split-v1`,
  };
}

/** Profiles keyed by their chain ID, as used by source and deploy code. */
export const CHAIN_PROFILES: Readonly<Record<string, ChainProfile>> = Object.freeze({
  "loveriver-entangle-1": profile(
    "entangle",
    "loveriver-entangle-1",
    { name: "NightOwl", symbol: "NIGHTOWL", decimals: 8 },
    {
      configFile: "chain/chain.config.json",
      p2pPort: 20100,
      rpcPort: 8545,
      evmPort: 8546,
      evmChainId: 7712,
      explorerBasePath: "/",
      feeStartHeight: 172_800,
      evmAllowed: true,
    },
  ),
  "loveriver-ember-1": profile(
    "ember",
    "loveriver-ember-1",
    { name: "Ember", symbol: "EMBR", decimals: 8 },
    {
      configFile: "chain/ember.config.json",
      p2pPort: 20110,
      rpcPort: 8555,
      evmPort: 8556,
      evmChainId: 7713,
      explorerBasePath: "/ember/",
      feeStartHeight: 1,
      evmAllowed: false,
    },
  ),
  "loveriver-tide-1": profile(
    "tide",
    "loveriver-tide-1",
    { name: "Tide", symbol: "TIDE", decimals: 8 },
    {
      configFile: "chain/tide.config.json",
      p2pPort: 20120,
      rpcPort: 8565,
      evmPort: 8566,
      evmChainId: 7714,
      explorerBasePath: "/tide/",
      feeStartHeight: 1,
      evmAllowed: false,
    },
  ),
});

/** Look up a compiled profile by exact chain ID. */
export function chainProfile(chainId: string | undefined): ChainProfile | undefined {
  if (typeof chainId !== "string") return undefined;
  return CHAIN_PROFILES[chainId];
}

/** Look up a compiled profile by short key. */
export function chainProfileByKey(key: string | undefined): ChainProfile | undefined {
  if (typeof key !== "string") return undefined;
  const normalized = key.toLowerCase();
  return Object.values(CHAIN_PROFILES).find((entry) => entry.key === normalized);
}

/**
 * Resolve the profile for a loaded config. Exact compiled chain IDs win.
 * Test chain IDs use the same prefix (`loveriver-entangle-test-1`); unknown
 * production chain IDs fail closed instead of silently using Entangle.
 */
export function resolveChainProfile(
  config: Pick<ChainConfig, "chainId"> | { chainId: string },
): ChainProfile {
  const exact = chainProfile(config.chainId);
  if (exact) return exact;
  if (isLocalGeneratorChainId(config.chainId)) {
    return CHAIN_PROFILES["loveriver-entangle-1"]!;
  }
  for (const entry of Object.values(CHAIN_PROFILES)) {
    if (config.chainId.startsWith(`${entry.chainId.replace(/-1$/, "")}-`)) return entry;
  }
  throw new ChainError(
    `unknown chain profile for chainId ${JSON.stringify(config.chainId)}`,
    "unknown_chain_profile",
  );
}

/** True for test chain IDs that intentionally use the Entangle profile. */
export function isEntangleTestChainId(chainId: string): boolean {
  return chainId.startsWith("loveriver-entangle-");
}

/** True for the local wallet generator's throwaway chain ID. */
export function isLocalGeneratorChainId(chainId: string): boolean {
  return chainId.startsWith("drughub-local-");
}
