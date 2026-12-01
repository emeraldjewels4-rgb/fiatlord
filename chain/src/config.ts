/**
 * Chain parameters.
 *
 * The `genesis` block is the only part every node must agree on byte for byte:
 * `chainId`, the timestamp, the opening difficulty, the reward schedule and the
 * allocations all fold into the genesis hash. Ports, peers, the data directory
 * and the miner key are local and may differ per server.
 */

import { existsSync } from "node:fs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { isValidAddress } from "./crypto.ts";
import { ChainError } from "./errors.ts";
import { isUnitString, parseUnits } from "./units.ts";

export interface GenesisAllocation {
  address: string;
  amount: string;
}

export interface GenesisConfig {
  /** fixed timestamp of block 0, ms since epoch */
  timestamp: number;
  /** opening difficulty; the retarget starts from here */
  difficulty: number;
  /** reward for the first era, in units */
  blockReward: string;
  /** target spacing between blocks, ms */
  blockTimeMs: number;
  /** blocks between difficulty adjustments */
  retargetInterval: number;
  minDifficulty: number;
  /** blocks per reward halving */
  halvingInterval: number;
  allocations: GenesisAllocation[];
}

export interface P2PConfig {
  host: string;
  port: number;
  peers: string[];
  maxPeers: number;
  /**
   * Peers to refuse, listed by node id or by IP address. A denied address is
   * never dialled and a denied node id is dropped during the handshake, whether
   * it dialled us or we dialled it.
   */
  deny: string[];
}

export interface RpcConfig {
  host: string;
  port: number;
  /** allow POST /api/mine; keep off on public nodes */
  mineEnabled: boolean;
}

export interface MiningConfig {
  enabled: boolean;
  /** base58 private key, or a path to a JSON wallet file */
  minerKey: string | null;
}

export interface MempoolConfig {
  maxTransactions: number;
  maxBlockTransactions: number;
}

export interface ChainConfig {
  chainId: string;
  dataDir: string;
  genesis: GenesisConfig;
  p2p: P2PConfig;
  rpc: RpcConfig;
  mining: MiningConfig;
  mempool: MempoolConfig;
}

const CHAIN_ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,31}$/;
const PEER_PATTERN = /^[A-Za-z0-9._-]+:\d{1,5}$/;

export function defaultConfig(): ChainConfig {
  return {
    chainId: "loveriver-entangle-1",
    dataDir: "./data",
    genesis: {
      timestamp: 1796083200000,
      difficulty: 500000,
      blockReward: "5000000000",
      blockTimeMs: 15000,
      retargetInterval: 20,
      minDifficulty: 1000,
      halvingInterval: 2000000,
      allocations: [],
    },
    p2p: { host: "0.0.0.0", port: 20100, peers: [], maxPeers: 32, deny: [] },
    rpc: { host: "0.0.0.0", port: 8545, mineEnabled: false },
    mining: { enabled: false, minerKey: null },
    mempool: { maxTransactions: 5000, maxBlockTransactions: 500 },
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mergeConfig(base: unknown, override: unknown): unknown {
  if (!isPlainObject(base) || !isPlainObject(override)) return override ?? base;
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(override)) {
    out[key] = isPlainObject(base[key]) && isPlainObject(value)
      ? mergeConfig(base[key], value)
      : value;
  }
  return out;
}

/**
 * Read chain.config.json (or the path given), layer environment overrides on
 * top, validate, and resolve the data directory. Throws ChainError on any
 * disagreement so a misconfigured server never starts on the wrong chain.
 */
export function loadConfig(
  configPath?: string,
  env: NodeJS.ProcessEnv = process.env,
): ChainConfig {
  const path = configPath ?? env.CHAIN_CONFIG ?? (existsSync("chain.config.json") ? "chain.config.json" : undefined);

  let raw: unknown = {};
  if (path) {
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch (error) {
      throw new ChainError(`cannot read config ${path}: ${(error as Error).message}`, "config_unreadable");
    }
    try {
      raw = JSON.parse(text);
    } catch (error) {
      throw new ChainError(`config ${path} is not valid JSON: ${(error as Error).message}`, "config_invalid");
    }
  }

  const merged = mergeConfig(defaultConfig(), raw) as ChainConfig;
  normalizeGenesisTimestamp(merged);
  applyEnvOverrides(merged, env);
  validateConfig(merged);
  merged.dataDir = resolve(merged.dataDir);
  merged.p2p.deny = merged.p2p.deny.map((entry) => entry.trim());
  return merged;
}

/**
 * The genesis timestamp may be written as epoch milliseconds or as an ISO-8601
 * string. Both become the same number, so the genesis hash does not depend on
 * which spelling a config file used.
 */
function normalizeGenesisTimestamp(config: ChainConfig): void {
  const value = config.genesis.timestamp as unknown;
  if (typeof value === "number") return;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isNaN(parsed)) {
      throw new ChainError(
        `config: genesis.timestamp ${JSON.stringify(value)} is not an ISO-8601 date`,
        "config_invalid",
      );
    }
    config.genesis.timestamp = parsed;
    return;
  }
  throw new ChainError(
    "config: genesis.timestamp must be an ISO-8601 string or epoch milliseconds",
    "config_invalid",
  );
}

function applyEnvOverrides(config: ChainConfig, env: NodeJS.ProcessEnv): void {
  if (env.CHAIN_DATA_DIR) config.dataDir = env.CHAIN_DATA_DIR;

  if (env.CHAIN_P2P_HOST) config.p2p.host = env.CHAIN_P2P_HOST;
  if (env.CHAIN_P2P_PORT) config.p2p.port = readEnvInt("CHAIN_P2P_PORT", env.CHAIN_P2P_PORT);
  if (env.CHAIN_P2P_PEERS !== undefined) {
    config.p2p.peers = env.CHAIN_P2P_PEERS.split(",")
      .map((peer) => peer.trim())
      .filter((peer) => peer.length > 0);
  }
  if (env.CHAIN_P2P_DENY !== undefined) {
    config.p2p.deny = env.CHAIN_P2P_DENY.split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
  }

  if (env.CHAIN_RPC_HOST) config.rpc.host = env.CHAIN_RPC_HOST;
  if (env.CHAIN_RPC_PORT) config.rpc.port = readEnvInt("CHAIN_RPC_PORT", env.CHAIN_RPC_PORT);
  if (env.CHAIN_RPC_MINE !== undefined) config.rpc.mineEnabled = env.CHAIN_RPC_MINE === "1" || env.CHAIN_RPC_MINE === "true";

  if (env.CHAIN_MINE !== undefined) config.mining.enabled = env.CHAIN_MINE === "1" || env.CHAIN_MINE === "true";
  if (env.CHAIN_MINER_KEY !== undefined && env.CHAIN_MINER_KEY !== "") config.mining.minerKey = env.CHAIN_MINER_KEY;
}

function readEnvInt(name: string, value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) {
    throw new ChainError(`${name} must be an integer, got ${JSON.stringify(value)}`, "config_invalid");
  }
  return parsed;
}

export function validateConfig(config: ChainConfig): void {
  const fail = (message: string): never => {
    throw new ChainError(`config: ${message}`, "config_invalid");
  };

  if (!CHAIN_ID_PATTERN.test(config.chainId ?? "")) fail(`invalid chainId ${JSON.stringify(config.chainId)}`);
  if (typeof config.dataDir !== "string" || config.dataDir.length === 0) fail("dataDir is required");

  const genesis = config.genesis;
  if (!Number.isInteger(genesis.timestamp) || genesis.timestamp <= 0) fail("genesis.timestamp must be a positive integer");
  if (!Number.isInteger(genesis.difficulty) || genesis.difficulty < 1) fail("genesis.difficulty must be a positive integer");
  if (!Number.isInteger(genesis.blockTimeMs) || genesis.blockTimeMs < 1000) fail("genesis.blockTimeMs must be at least 1000");
  if (!Number.isInteger(genesis.retargetInterval) || genesis.retargetInterval < 2) fail("genesis.retargetInterval must be at least 2");
  if (!Number.isInteger(genesis.minDifficulty) || genesis.minDifficulty < 1) fail("genesis.minDifficulty must be at least 1");
  if (!Number.isInteger(genesis.halvingInterval) || genesis.halvingInterval < 1) fail("genesis.halvingInterval must be at least 1");
  if (!isUnitString(genesis.blockReward)) fail("genesis.blockReward must be an integer unit string");

  if (!Array.isArray(genesis.allocations)) fail("genesis.allocations must be an array");
  const seen = new Set<string>();
  for (const allocation of genesis.allocations) {
    if (!isValidAddress(allocation?.address)) fail(`genesis allocation has an invalid address ${JSON.stringify(allocation?.address)}`);
    if (!isUnitString(allocation?.amount)) fail("genesis allocation amount must be an integer unit string");
    const amount = parseUnits(allocation.amount);
    if (amount <= 0n) fail("genesis allocation amount must be positive");
    if (seen.has(allocation.address)) fail(`duplicate genesis allocation for ${allocation.address}`);
    seen.add(allocation.address);
  }

  // Port 0 asks the OS for a free port; useful in tests and for sidecar nodes.
  if (!Number.isInteger(config.p2p.port) || config.p2p.port < 0 || config.p2p.port > 65535) fail("p2p.port must be 0-65535");
  if (!Number.isInteger(config.rpc.port) || config.rpc.port < 0 || config.rpc.port > 65535) fail("rpc.port must be 0-65535");
  if (config.p2p.port !== 0 && config.p2p.port === config.rpc.port) fail("p2p.port and rpc.port must differ");
  if (!Number.isInteger(config.p2p.maxPeers) || config.p2p.maxPeers < 1) fail("p2p.maxPeers must be at least 1");
  if (!Array.isArray(config.p2p.peers)) fail("p2p.peers must be an array");
  for (const peer of config.p2p.peers) {
    if (typeof peer !== "string" || !PEER_PATTERN.test(peer)) fail(`invalid peer ${JSON.stringify(peer)}, expected host:port`);
  }
  if (!Array.isArray(config.p2p.deny)) fail("p2p.deny must be an array");
  for (const entry of config.p2p.deny) {
    if (typeof entry !== "string" || entry.trim().length === 0) fail("p2p.deny entries must be non-empty strings");
  }
  if (!Number.isInteger(config.mempool.maxTransactions) || config.mempool.maxTransactions < 1) fail("mempool.maxTransactions must be at least 1");
  if (!Number.isInteger(config.mempool.maxBlockTransactions) || config.mempool.maxBlockTransactions < 1) fail("mempool.maxBlockTransactions must be at least 1");
  if (config.mining.minerKey !== null && typeof config.mining.minerKey !== "string") fail("mining.minerKey must be a string or null");
}
