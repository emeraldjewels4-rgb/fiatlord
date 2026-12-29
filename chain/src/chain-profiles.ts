/**
 * Compiled chain profiles.
 *
 * Entangle keeps the existing NIGHTOWL rules. Ember and Tide have their own
 * identity and deployment metadata. The ZPC draft chain is an Entangle-derived
 * chain: it uses the NIGHTOWL native coin and the compiled fee fork at 172,800.
 */

import type { ChainConfig } from "./config.ts";
import { ChainError } from "./errors.ts";

export type ChainProfileKey = "entangle" | "ember" | "tide";

export interface ChainProfile {
  key: ChainProfileKey;
  chainId: string;
  nativeCoin: {
    name: string;
    symbol: string;
    decimals: number;
  };
  evmChainId: number;
  explorerBasePath: string;
  serviceUser: string;
  installDir: string;
  dataDir: string;
  feeDir: string;
  envFile: string;
  backupDir: string;
  minerKey: string;
  configFile: string;
  redisPrefix: string;
  nodeUnit: string;
  feeUnit: string;
  feeTimer: string;
  p2pPort: number;
  rpcPort: number;
  evmPort: number;
}

const ENTANGLE: ChainProfile = {
  key: "entangle",
  chainId: "loveriver-entangle-1",
  nativeCoin: { name: "NightOwl", symbol: "NIGHTOWL", decimals: 8 },
  evmChainId: 7712,
  explorerBasePath: "/",
  serviceUser: "loveriver-entangle",
  installDir: "/opt/loveriver-entangle",
  dataDir: "/var/lib/loveriver-entangle",
  feeDir: "/var/lib/loveriver-entangle/fee-wallets",
  envFile: "/etc/loveriver-entangle.env",
  backupDir: "/var/backups/loveriver-entangle",
  minerKey: "/etc/loveriver-entangle/miner.json",
  configFile: "chain/chain.config.json",
  redisPrefix: "loveriver:ratelimit",
  nodeUnit: "loveriver-entangle.service",
  feeUnit: "loveriver-entangle-fee-burn.service",
  feeTimer: "loveriver-entangle-fee-burn.timer",
  p2pPort: 20100,
  rpcPort: 8545,
  evmPort: 8546,
};

const EMBER: ChainProfile = {
  key: "ember",
  chainId: "loveriver-ember-1",
  nativeCoin: { name: "Ember", symbol: "EMBR", decimals: 8 },
  evmChainId: 7713,
  explorerBasePath: "/ember/",
  serviceUser: "loveriver-ember",
  installDir: "/opt/loveriver-ember",
  dataDir: "/var/lib/loveriver-ember",
  feeDir: "/var/lib/loveriver-ember/fee-wallets",
  envFile: "/etc/loveriver-ember.env",
  backupDir: "/var/backups/loveriver-ember",
  minerKey: "/etc/loveriver-ember/miner.json",
  configFile: "chain/ember.config.json",
  redisPrefix: "loveriver:ratelimit:ember",
  nodeUnit: "loveriver-ember.service",
  feeUnit: "loveriver-ember-fee-burn.service",
  feeTimer: "loveriver-ember-fee-burn.timer",
  p2pPort: 20110,
  rpcPort: 8555,
  evmPort: 8556,
};

const TIDE: ChainProfile = {
  key: "tide",
  chainId: "loveriver-tide-1",
  nativeCoin: { name: "Tide", symbol: "TIDE", decimals: 8 },
  evmChainId: 7714,
  explorerBasePath: "/tide/",
  serviceUser: "loveriver-tide",
  installDir: "/opt/loveriver-tide",
  dataDir: "/var/lib/loveriver-tide",
  feeDir: "/var/lib/loveriver-tide/fee-wallets",
  envFile: "/etc/loveriver-tide.env",
  backupDir: "/var/backups/loveriver-tide",
  minerKey: "/etc/loveriver-tide/miner.json",
  configFile: "chain/tide.config.json",
  redisPrefix: "loveriver:ratelimit:tide",
  nodeUnit: "loveriver-tide.service",
  feeUnit: "loveriver-tide-fee-burn.service",
  feeTimer: "loveriver-tide-fee-burn.timer",
  p2pPort: 20120,
  rpcPort: 8565,
  evmPort: 8566,
};

const ZPC_DRAFT: ChainProfile = {
  ...ENTANGLE,
  chainId: "loveriver-entangle-zpc-1",
  evmChainId: 7715,
  serviceUser: "loveriver-zpc-draft",
  installDir: "/opt/loveriver-zpc-draft",
  dataDir: "/var/lib/loveriver-zpc-draft",
  feeDir: "/var/lib/loveriver-zpc-draft/fee-wallets",
  envFile: "/etc/loveriver-zpc-draft.env",
  backupDir: "/var/backups/loveriver-zpc-draft",
  minerKey: "/etc/loveriver-zpc-draft/miner.json",
  configFile: "chain/zpc-draft.config.json",
  redisPrefix: "loveriver:ratelimit:zpc-draft",
  nodeUnit: "loveriver-zpc-draft.service",
  feeUnit: "loveriver-zpc-draft-fee-burn.service",
  feeTimer: "loveriver-zpc-draft-fee-burn.timer",
  p2pPort: 20130,
  rpcPort: 8575,
  evmPort: 8576,
};

const PROFILES_BY_KEY: Readonly<Record<ChainProfileKey, ChainProfile>> = {
  entangle: ENTANGLE,
  ember: EMBER,
  tide: TIDE,
};

export const CHAIN_PROFILES: Readonly<Record<string, ChainProfile>> = {
  "loveriver-entangle-1": ENTANGLE,
  "loveriver-ember-1": EMBER,
  "loveriver-tide-1": TIDE,
  "loveriver-entangle-zpc-1": ZPC_DRAFT,
};

/** Looks up a compiled profile by its key or chain ID. */
export function chainProfile(idOrKey: string): ChainProfile | undefined {
  if (Object.hasOwn(PROFILES_BY_KEY, idOrKey)) {
    return PROFILES_BY_KEY[idOrKey as ChainProfileKey];
  }
  return Object.hasOwn(CHAIN_PROFILES, idOrKey) ? CHAIN_PROFILES[idOrKey] : undefined;
}

// Local test, rehearsal and wallet scripts run throwaway chains with these IDs.
// They keep the default NIGHTOWL rules. Every other unknown chain ID fails closed.
const LOCAL_FALLBACK_CHAIN_IDS = new Set(["drughub-local-1"]);

function usesLocalEntangleFallback(chainId: string): boolean {
  return (
    LOCAL_FALLBACK_CHAIN_IDS.has(chainId) ||
    /^loveriver-entangle-test-[a-z0-9-]+$/.test(chainId) ||
    /^loveriver-entangle-rehearsal-[a-z0-9-]+$/.test(chainId)
  );
}

/**
 * Resolves the profile for a loaded chain config. Known profiles use their own
 * compiled rules. Local test and wallet-script chain IDs use the Entangle
 * fallback. Any other chain ID, including a mistyped loveriver-* ID, fails.
 */
export function resolveChainProfile(config: ChainConfig): ChainProfile {
  const exact = CHAIN_PROFILES[config.chainId];
  if (exact) return exact;
  if (usesLocalEntangleFallback(config.chainId)) {
    return { ...ENTANGLE, chainId: config.chainId, evmChainId: config.evm.chainId };
  }
  throw new ChainError(
    `chain id ${JSON.stringify(config.chainId)} has no compiled chain profile; ` +
      "known chain IDs are loveriver-entangle-1, loveriver-ember-1, loveriver-tide-1 and loveriver-entangle-zpc-1",
    "unsupported_chain",
  );
}
