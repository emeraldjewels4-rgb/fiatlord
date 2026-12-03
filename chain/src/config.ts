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
import { isAddress } from "ethers";
import { isValidAddress } from "./crypto.ts";
import { ChainError } from "./errors.ts";
import { DEFAULT_EVM_FEE_BPS, MAX_FEE_BPS } from "./fees.ts";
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

/**
 * Fee collection. One receiving wallet per asset. The LVR protocol fee is a
 * fixed amount in LVR units; EVM desk fees are a basis-point share of the
 * source amount, rounded down to that asset's smallest unit.
 */
export interface FeesConfig {
  enabled: boolean;
  /** Block height at which the LVR protocol fee starts. */
  activationHeight: number;
  /** Fixed LVR protocol fee, in whole LVR units. */
  perAsset: string;
  /** EVM desk-fee policy. */
  evm: {
    /** Default fee in basis points, applied when the asset has no override. */
    defaultBps: number;
    /** Per-asset overrides in basis points, keyed by lower-case symbol. */
    assetBps: Record<string, number>;
  };
  /** Receiving address by lower-case asset symbol. */
  wallets: Record<string, string>;
  /** Monthly burn destination by lower-case asset symbol. */
  burnAddresses: Record<string, string>;
  /** Local directory holding the per-asset fee wallet files. */
  dir: string;
}

/** BTC Markets' public v3 API root. */
export const DEFAULT_BTCMARKETS_URL = "https://api.btcmarkets.net";
/** Independent Reserve's public API root. */
export const DEFAULT_INDEPENDENTRESERVE_URL = "https://api.independentreserve.com";

export type FiatVenueKind =
  | "coinspot"
  | "kraken"
  | "btcmarkets"
  | "independentreserve"
  | "generic";

/** How a generic venue's JSON maps onto its codes, bids and asks. */
export interface FiatVenueMapping {
  /** dot path to the object map or array of quotes; empty means the root */
  prices?: string;
  /** dot path to the code inside an array entry; object maps use the key */
  code?: string;
  bid?: string;
  ask?: string;
  last?: string;
  /** quote prefix to strip from a pair key, e.g. "AUD/" in "AUD/BTC" */
  quotePrefix?: string;
  /** quote suffix to strip from a pair key, e.g. "/AUD" in "BTC/AUD" */
  quoteSuffix?: string;
  /** rename raw symbols to desk codes, e.g. { XBT: "BTC" } */
  aliases?: Record<string, string>;
}

/**
 * One live AUD venue. `kind` selects the response adapter; `name` is the label
 * reported in `priceSources` and warnings, and must be unique. Changing the
 * list is enough to add, remove or swap a venue; no code edit is needed for a
 * CoinSpot-, Kraken-, BTC Markets-, Independent Reserve- or JSON-shaped ticker.
 */
export interface FiatVenueConfig {
  name: string;
  kind: FiatVenueKind;
  url: string;
  /** only used by kind "generic" */
  mapping?: FiatVenueMapping;
  /** independentreserve only: the small set of pairs to refresh */
  symbols?: string[];
}

/**
 * Fiat quote rules. Off by default: a node that does not quote has no outbound
 * calls. When enabled, the configured AUD venues supply prices under the rules
 * below.
 */
export interface FiatConfig {
  enabled: boolean;
  base: "AUD";
  /** desk spread in basis points; 50 is 0.5% */
  spreadBps: number;
  /** a price older than this is not quoted */
  maxAgeMs: number;
  /** Expected decimals by symbol; known symbols reject a mismatched request. */
  assetDecimals: Record<string, number>;
  /** A single price feed must answer within this bound. */
  fetchTimeoutMs: number;
  /** A source further than this from the median is ignored; 0 disables. */
  maxSourceDeviationBps: number;
  /** Public quote endpoint admission control. */
  rateLimitPerMinute: number;
  maxConcurrentQuotes: number;
  requestTimeoutMs: number;
  maxUrlLength: number;
  aggregatorUrl: string;
  /** Additional LI.FI-compatible quote endpoints tried in order. */
  aggregatorUrls: string[];
  /** Independent Velora/ParaSwap Market API root; null disables it. */
  veloraUrl: string | null;
  /** Optional Velora partner label. */
  veloraPartner: string | null;
  /** Operator-provided chain keys, merged over the built-in registry. */
  chainKeys: Record<string, number>;
  /** The live AUD venues, in display priority order. */
  venues: FiatVenueConfig[];
  /** Legacy CoinSpot URL; used only when `venues` is empty */
  pricesUrl: string;
  /** Legacy Kraken API root; used only when `venues` is empty */
  krakenUrl: string;
}

export interface ChainConfig {
  chainId: string;
  dataDir: string;
  genesis: GenesisConfig;
  p2p: P2PConfig;
  rpc: RpcConfig;
  mining: MiningConfig;
  mempool: MempoolConfig;
  fiat: FiatConfig;
  fees: FeesConfig;
}

const CHAIN_ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,31}$/;
const PEER_PATTERN = /^[A-Za-z0-9._-]+:\d{1,5}$/;
/** Fee assets that do not use an EVM address. BTC and AUD are disclosure-only. */
const NON_EVM_FEE_ASSETS = new Set(["lvr", "btc", "aud"]);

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
    fees: {
      enabled: false,
      activationHeight: 0,
      perAsset: "0.66",
      evm: { defaultBps: DEFAULT_EVM_FEE_BPS, assetBps: {} },
      wallets: {},
      burnAddresses: {},
      dir: "./fee-wallets",
    },
    fiat: {
      enabled: false,
      base: "AUD",
      spreadBps: 50,
      maxAgeMs: 120_000,
      assetDecimals: {
        aud: 2,
        btc: 8,
        eth: 18,
        usdc: 6,
        usdt: 6,
        wbtc: 8,
        dai: 18,
        usds: 18,
      },
      fetchTimeoutMs: 4_000,
      maxSourceDeviationBps: 1_000,
      rateLimitPerMinute: 60,
      maxConcurrentQuotes: 8,
      requestTimeoutMs: 10_000,
      maxUrlLength: 8_192,
      aggregatorUrl: "https://li.quest/v1",
      aggregatorUrls: [],
      veloraUrl: "https://api.velora.xyz",
      veloraPartner: null,
      chainKeys: {},
      venues: [],
      pricesUrl: "https://www.coinspot.com.au/pubapi/v2/latest",
      krakenUrl: "https://api.kraken.com/0/public",
    },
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
  // Validate the user's list before filling the legacy fallback so an explicit
  // venue list does not have to carry the old, now-unused URL fields. The
  // fallback is built from the same fields validation just checked.
  validateConfig(merged);
  if (
    (merged.fiat.venues as unknown) === undefined ||
    (Array.isArray(merged.fiat.venues) && merged.fiat.venues.length === 0)
  ) {
    merged.fiat.venues = defaultFiatVenues(merged.fiat);
  }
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

  if (!isPlainObject(config.fees)) return;
  if (env.CHAIN_FEES_ENABLED !== undefined) {
    config.fees.enabled = env.CHAIN_FEES_ENABLED === "1" || env.CHAIN_FEES_ENABLED === "true";
  }
  if (env.CHAIN_FEES_ACTIVATION_HEIGHT !== undefined) {
    config.fees.activationHeight = readEnvInt(
      "CHAIN_FEES_ACTIVATION_HEIGHT",
      env.CHAIN_FEES_ACTIVATION_HEIGHT,
    );
  }
  if (env.CHAIN_FEES_PER_ASSET !== undefined) config.fees.perAsset = env.CHAIN_FEES_PER_ASSET;
  if (!isPlainObject(config.fees.evm)) {
    config.fees.evm = { defaultBps: DEFAULT_EVM_FEE_BPS, assetBps: {} };
  }
  if (env.CHAIN_FEES_EVM_DEFAULT_BPS !== undefined) {
    config.fees.evm.defaultBps = readEnvInt(
      "CHAIN_FEES_EVM_DEFAULT_BPS",
      env.CHAIN_FEES_EVM_DEFAULT_BPS,
    );
  }
  if (env.CHAIN_FEES_EVM_ASSET_BPS !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(env.CHAIN_FEES_EVM_ASSET_BPS);
    } catch (error) {
      throw new ChainError(
        `CHAIN_FEES_EVM_ASSET_BPS is not valid JSON: ${(error as Error).message}`,
        "config_invalid",
      );
    }
    (config.fees.evm as { assetBps?: unknown }).assetBps = parsed;
  }
  if (env.CHAIN_FEES_DIR !== undefined) config.fees.dir = env.CHAIN_FEES_DIR;
  if (env.CHAIN_FEES_WALLETS !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(env.CHAIN_FEES_WALLETS);
    } catch (error) {
      throw new ChainError(
        `CHAIN_FEES_WALLETS is not valid JSON: ${(error as Error).message}`,
        "config_invalid",
      );
    }
    (config.fees as { wallets?: unknown }).wallets = parsed;
  }
  if (env.CHAIN_FEES_BURN_ADDRESSES !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(env.CHAIN_FEES_BURN_ADDRESSES);
    } catch (error) {
      throw new ChainError(
        `CHAIN_FEES_BURN_ADDRESSES is not valid JSON: ${(error as Error).message}`,
        "config_invalid",
      );
    }
    (config.fees as { burnAddresses?: unknown }).burnAddresses = parsed;
  }

  // A malformed `fiat` object is reported by validateConfig, not by a
  // TypeError while env overrides are applied.
  if (!isPlainObject(config.fiat)) return;

  if (env.CHAIN_FIAT_ENABLED !== undefined) {
    config.fiat.enabled = env.CHAIN_FIAT_ENABLED === "1" || env.CHAIN_FIAT_ENABLED === "true";
  }
  if (env.CHAIN_FIAT_SPREAD_BPS !== undefined) {
    config.fiat.spreadBps = readEnvInt("CHAIN_FIAT_SPREAD_BPS", env.CHAIN_FIAT_SPREAD_BPS);
  }
  if (env.CHAIN_FIAT_MAX_AGE_MS !== undefined) {
    config.fiat.maxAgeMs = readEnvInt("CHAIN_FIAT_MAX_AGE_MS", env.CHAIN_FIAT_MAX_AGE_MS);
  }
  if (env.CHAIN_FIAT_FETCH_TIMEOUT_MS !== undefined) {
    config.fiat.fetchTimeoutMs = readEnvInt("CHAIN_FIAT_FETCH_TIMEOUT_MS", env.CHAIN_FIAT_FETCH_TIMEOUT_MS);
  }
  if (env.CHAIN_FIAT_MAX_DEVIATION_BPS !== undefined) {
    config.fiat.maxSourceDeviationBps = readEnvInt(
      "CHAIN_FIAT_MAX_DEVIATION_BPS",
      env.CHAIN_FIAT_MAX_DEVIATION_BPS,
    );
  }
  if (env.CHAIN_FIAT_RATE_LIMIT !== undefined) {
    config.fiat.rateLimitPerMinute = readEnvInt("CHAIN_FIAT_RATE_LIMIT", env.CHAIN_FIAT_RATE_LIMIT);
  }
  if (env.CHAIN_FIAT_MAX_CONCURRENT !== undefined) {
    config.fiat.maxConcurrentQuotes = readEnvInt(
      "CHAIN_FIAT_MAX_CONCURRENT",
      env.CHAIN_FIAT_MAX_CONCURRENT,
    );
  }
  if (env.CHAIN_FIAT_REQUEST_TIMEOUT_MS !== undefined) {
    config.fiat.requestTimeoutMs = readEnvInt(
      "CHAIN_FIAT_REQUEST_TIMEOUT_MS",
      env.CHAIN_FIAT_REQUEST_TIMEOUT_MS,
    );
  }
  if (env.CHAIN_FIAT_MAX_URL_LENGTH !== undefined) {
    config.fiat.maxUrlLength = readEnvInt(
      "CHAIN_FIAT_MAX_URL_LENGTH",
      env.CHAIN_FIAT_MAX_URL_LENGTH,
    );
  }
  if (env.CHAIN_FIAT_ASSET_DECIMALS !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(env.CHAIN_FIAT_ASSET_DECIMALS);
    } catch (error) {
      throw new ChainError(
        `CHAIN_FIAT_ASSET_DECIMALS is not valid JSON: ${(error as Error).message}`,
        "config_invalid",
      );
    }
    (config.fiat as { assetDecimals?: unknown }).assetDecimals = parsed;
  }
  if (env.CHAIN_FIAT_AGGREGATOR_URL !== undefined) config.fiat.aggregatorUrl = env.CHAIN_FIAT_AGGREGATOR_URL;
  if (env.CHAIN_FIAT_AGGREGATOR_URLS !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(env.CHAIN_FIAT_AGGREGATOR_URLS);
    } catch (error) {
      throw new ChainError(
        `CHAIN_FIAT_AGGREGATOR_URLS is not valid JSON: ${(error as Error).message}`,
        "config_invalid",
      );
    }
    (config.fiat as { aggregatorUrls?: unknown }).aggregatorUrls = parsed;
  }
  if (env.CHAIN_FIAT_VELORA_URL !== undefined) {
    config.fiat.veloraUrl =
      env.CHAIN_FIAT_VELORA_URL.trim() === "" || env.CHAIN_FIAT_VELORA_URL === "off"
        ? null
        : env.CHAIN_FIAT_VELORA_URL;
  }
  if (env.CHAIN_FIAT_VELORA_PARTNER !== undefined) {
    config.fiat.veloraPartner = env.CHAIN_FIAT_VELORA_PARTNER.trim() || null;
  }
  if (env.CHAIN_FIAT_CHAIN_KEYS !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(env.CHAIN_FIAT_CHAIN_KEYS);
    } catch (error) {
      throw new ChainError(
        `CHAIN_FIAT_CHAIN_KEYS is not valid JSON: ${(error as Error).message}`,
        "config_invalid",
      );
    }
    (config.fiat as { chainKeys?: unknown }).chainKeys = parsed;
  }
  if (env.CHAIN_FIAT_PRICES_URL !== undefined) {
    config.fiat.pricesUrl = env.CHAIN_FIAT_PRICES_URL;
    const venue = Array.isArray(config.fiat.venues)
      ? config.fiat.venues.find((entry) => isPlainObject(entry) && entry.kind === "coinspot")
      : undefined;
    if (venue) venue.url = config.fiat.pricesUrl;
  }
  if (env.CHAIN_FIAT_KRAKEN_URL !== undefined) {
    config.fiat.krakenUrl = env.CHAIN_FIAT_KRAKEN_URL;
    const venue = Array.isArray(config.fiat.venues)
      ? config.fiat.venues.find((entry) => isPlainObject(entry) && entry.kind === "kraken")
      : undefined;
    if (venue) venue.url = config.fiat.krakenUrl;
  }
  if (env.CHAIN_FIAT_VENUES !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(env.CHAIN_FIAT_VENUES);
    } catch (error) {
      throw new ChainError(
        `CHAIN_FIAT_VENUES is not valid JSON: ${(error as Error).message}`,
        "config_invalid",
      );
    }
    (config.fiat as { venues?: unknown }).venues = parsed;
  }
}

/** The default venues, including the legacy CoinSpot/Kraken URL pair. */
export function defaultFiatVenues(
  fiat: Pick<FiatConfig, "pricesUrl" | "krakenUrl">,
): FiatVenueConfig[] {
  return [
    { name: "coinspot", kind: "coinspot", url: fiat.pricesUrl },
    { name: "kraken", kind: "kraken", url: fiat.krakenUrl },
    { name: "btcmarkets", kind: "btcmarkets", url: DEFAULT_BTCMARKETS_URL },
    {
      name: "independentreserve",
      kind: "independentreserve",
      url: DEFAULT_INDEPENDENTRESERVE_URL,
      symbols: ["avax"],
    },
  ];
}

/** The effective venue list, including configs that only have the old URLs. */
export function configuredFiatVenues(fiat: FiatConfig): FiatVenueConfig[] {
  return Array.isArray(fiat.venues) && fiat.venues.length > 0
    ? fiat.venues
    : defaultFiatVenues(fiat);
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

  if (!isPlainObject(config.fiat)) fail("fiat must be an object");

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

  if (!isPlainObject(config.fees)) fail("fees must be an object");
  if (typeof config.fees.enabled !== "boolean") fail("fees.enabled must be a boolean");
  if (!Number.isInteger(config.fees.activationHeight) || config.fees.activationHeight < 0) {
    fail("fees.activationHeight must be a non-negative integer");
  }
  if (!/^\d+(?:\.\d{1,18})?$/.test(config.fees.perAsset) || Number(config.fees.perAsset) <= 0) {
    fail("fees.perAsset must be a positive decimal string with at most 18 decimal places");
  }
  if (!isPlainObject(config.fees.evm)) fail("fees.evm must be an object");
  if (
    !Number.isInteger(config.fees.evm.defaultBps) ||
    config.fees.evm.defaultBps < 0 ||
    config.fees.evm.defaultBps > MAX_FEE_BPS
  ) {
    fail(`fees.evm.defaultBps must be an integer from 0 to ${MAX_FEE_BPS}`);
  }
  if (!isPlainObject(config.fees.evm.assetBps)) fail("fees.evm.assetBps must be an object");
  for (const [asset, bps] of Object.entries(config.fees.evm.assetBps)) {
    if (!/^[a-z0-9]{1,16}$/i.test(asset)) {
      fail("fees.evm.assetBps keys must be 1-16 letter/number characters");
    }
    if (!Number.isInteger(bps) || bps < 0 || bps > MAX_FEE_BPS) {
      fail(`fees.evm.assetBps.${asset} must be an integer from 0 to ${MAX_FEE_BPS}`);
    }
  }
  if (typeof config.fees.dir !== "string" || config.fees.dir.trim().length === 0) {
    fail("fees.dir must be a non-empty path");
  }
  for (const [field, value] of [
    ["wallets", config.fees.wallets],
    ["burnAddresses", config.fees.burnAddresses],
  ] as const) {
    if (!isPlainObject(value)) fail(`fees.${field} must be an object`);
    for (const [asset, address] of Object.entries(value)) {
      // Runtime lookup accepts an all-lowercase or all-uppercase key. Reject
      // mixed case here so a key like `LvR` cannot skip the LVR address check.
      if (!/^(?:[a-z0-9]{1,16}|[A-Z0-9]{1,16})$/.test(asset)) {
        fail(`fees.${field} keys must be lowercase or uppercase asset codes`);
      }
      if (typeof address !== "string" || address.trim().length === 0) {
        fail(`fees.${field}.${asset} must be a non-empty address`);
      }
      // LVR uses the chain's own address format; BTC and AUD are disclosure-only
      // here. Every other configured fee asset is an EVM asset, so an EVM typo
      // must fail at load time rather than when a swap tries to use it.
      if (!NON_EVM_FEE_ASSETS.has(asset.toLowerCase()) && !isAddress(address)) {
        fail(`fees.${field}.${asset} must be a valid EVM address`);
      }
    }
  }
  const lvrWallet = config.fees.wallets.lvr ?? config.fees.wallets.LVR;
  if (lvrWallet !== undefined && !isValidAddress(lvrWallet)) {
    fail("fees.wallets.lvr must be a valid LVR address");
  }
  if (config.fees.enabled && lvrWallet === undefined) {
    fail("fees.wallets.lvr is required when fees.enabled is true");
  }
  const lvrBurnAddress = config.fees.burnAddresses.lvr ?? config.fees.burnAddresses.LVR;
  if (lvrBurnAddress !== undefined && !isValidAddress(lvrBurnAddress)) {
    fail("fees.burnAddresses.lvr must be a valid LVR address");
  }

  if (config.fiat.base !== "AUD") fail("fiat.base must be AUD");
  if (typeof config.fiat.enabled !== "boolean") fail("fiat.enabled must be a boolean");
  if (!Array.isArray(config.fiat.venues)) fail("fiat.venues must be an array");
  const venueNames = new Set<string>();
  const reservedVenueNames = new Set(["aud", "fiat", "lifi-usd"]);
  for (const [index, venue] of config.fiat.venues.entries()) {
    if (!isPlainObject(venue)) fail(`fiat.venues[${index}] must be an object`);
    if (typeof venue.name !== "string" || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(venue.name)) {
      fail(`fiat.venues[${index}].name must be a lowercase label of 1-32 characters`);
    }
    if (reservedVenueNames.has(venue.name)) {
      fail(`fiat.venues[${index}].name ${venue.name} is reserved`);
    }
    if (venueNames.has(venue.name)) fail(`fiat.venues has a duplicate name ${venue.name}`);
    venueNames.add(venue.name);
    if (
      venue.kind !== "coinspot" &&
      venue.kind !== "kraken" &&
      venue.kind !== "btcmarkets" &&
      venue.kind !== "independentreserve" &&
      venue.kind !== "generic"
    ) {
      fail(`fiat.venues[${index}].kind must be coinspot, kraken, btcmarkets, independentreserve or generic`);
    }
    if (venue.kind === "independentreserve") {
      if (!Array.isArray(venue.symbols) || venue.symbols.length === 0) {
        fail(`fiat.venues[${index}].symbols is required for independentreserve`);
      }
    }
    if (venue.symbols !== undefined) {
      if (!Array.isArray(venue.symbols) || venue.symbols.length > 50) {
        fail(`fiat.venues[${index}].symbols must be an array of at most 50 symbols`);
      }
      const symbols = new Set<string>();
      for (const symbol of venue.symbols) {
        if (typeof symbol !== "string" || !/^[a-z0-9]{1,16}$/i.test(symbol)) {
          fail(`fiat.venues[${index}].symbols entries must be short currency codes`);
        }
        const normalized = symbol.toLowerCase();
        if (symbols.has(normalized)) {
          fail(`fiat.venues[${index}].symbols has a duplicate ${normalized}`);
        }
        symbols.add(normalized);
      }
    }
    if (typeof venue.url !== "string" || !/^https?:\/\/\S+$/.test(venue.url)) {
      fail(`fiat.venues[${index}].url must be an http(s) URL`);
    }
    if (venue.mapping !== undefined) {
      if (!isPlainObject(venue.mapping)) fail(`fiat.venues[${index}].mapping must be an object`);
      for (const field of ["prices", "code", "bid", "ask", "last", "quotePrefix", "quoteSuffix"] as const) {
        const value = venue.mapping[field];
        // An empty `prices` path means the response root, which is useful for
        // a ticker that returns the code map directly.
        if (field === "prices" && value === "") continue;
        if (value !== undefined && (typeof value !== "string" || value.trim().length === 0)) {
          fail(`fiat.venues[${index}].mapping.${field} must be a non-empty string`);
        }
      }
      const aliases = venue.mapping.aliases;
      if (aliases !== undefined) {
        if (!isPlainObject(aliases)) {
          fail(`fiat.venues[${index}].mapping.aliases must be an object`);
        }
        for (const [from, to] of Object.entries(aliases as Record<string, unknown>)) {
          if (from.trim().length === 0 || typeof to !== "string" || to.trim().length === 0) {
            fail(`fiat.venues[${index}].mapping.aliases must map names to non-empty strings`);
          }
        }
      }
    }
  }
  if (!Number.isInteger(config.fiat.spreadBps) || config.fiat.spreadBps < 0 || config.fiat.spreadBps > 5_000) {
    fail("fiat.spreadBps must be an integer from 0 to 5000");
  }
  if (!Number.isInteger(config.fiat.maxAgeMs) || config.fiat.maxAgeMs < 1_000) {
    fail("fiat.maxAgeMs must be an integer of at least 1000");
  }
  if (!isPlainObject(config.fiat.assetDecimals)) {
    fail("fiat.assetDecimals must be an object of symbol to decimals");
  }
  for (const [symbol, decimals] of Object.entries(config.fiat.assetDecimals)) {
    if (!/^[a-z0-9]{1,32}$/i.test(symbol)) {
      fail(`fiat.assetDecimals keys must be 1-32 letter/number characters`);
    }
    if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) {
      fail(`fiat.assetDecimals.${symbol} must be an integer from 0 to 36`);
    }
  }
  if (
    !Number.isInteger(config.fiat.fetchTimeoutMs) ||
    config.fiat.fetchTimeoutMs < 100 ||
    config.fiat.fetchTimeoutMs > 30_000
  ) {
    fail("fiat.fetchTimeoutMs must be an integer from 100 to 30000");
  }
  if (
    !Number.isInteger(config.fiat.maxSourceDeviationBps) ||
    config.fiat.maxSourceDeviationBps < 0 ||
    config.fiat.maxSourceDeviationBps > 5_000
  ) {
    fail("fiat.maxSourceDeviationBps must be an integer from 0 to 5000");
  }
  if (
    !Number.isInteger(config.fiat.rateLimitPerMinute) ||
    config.fiat.rateLimitPerMinute < 1 ||
    config.fiat.rateLimitPerMinute > 100_000
  ) {
    fail("fiat.rateLimitPerMinute must be an integer from 1 to 100000");
  }
  if (
    !Number.isInteger(config.fiat.maxConcurrentQuotes) ||
    config.fiat.maxConcurrentQuotes < 1 ||
    config.fiat.maxConcurrentQuotes > 1_000
  ) {
    fail("fiat.maxConcurrentQuotes must be an integer from 1 to 1000");
  }
  if (
    !Number.isInteger(config.fiat.requestTimeoutMs) ||
    config.fiat.requestTimeoutMs < 100 ||
    config.fiat.requestTimeoutMs > 120_000
  ) {
    fail("fiat.requestTimeoutMs must be an integer from 100 to 120000");
  }
  if (
    !Number.isInteger(config.fiat.maxUrlLength) ||
    config.fiat.maxUrlLength < 256 ||
    config.fiat.maxUrlLength > 65_536
  ) {
    fail("fiat.maxUrlLength must be an integer from 256 to 65536");
  }
  const urls: [string, string][] = [["aggregatorUrl", config.fiat.aggregatorUrl]];
  if (!Array.isArray(config.fiat.aggregatorUrls) || config.fiat.aggregatorUrls.length > 5) {
    fail("fiat.aggregatorUrls must be an array of at most 5 URLs");
  }
  for (const [index, value] of config.fiat.aggregatorUrls.entries()) {
    if (typeof value !== "string" || !/^https?:\/\/\S+$/.test(value)) {
      fail(`fiat.aggregatorUrls[${index}] must be an http(s) URL`);
    }
  }
  if (
    config.fiat.veloraUrl !== null &&
    (typeof config.fiat.veloraUrl !== "string" || !/^https?:\/\/\S+$/.test(config.fiat.veloraUrl))
  ) {
    fail("fiat.veloraUrl must be an http(s) URL or null");
  }
  if (
    config.fiat.veloraPartner !== null &&
    (typeof config.fiat.veloraPartner !== "string" ||
      config.fiat.veloraPartner.trim().length === 0 ||
      config.fiat.veloraPartner.length > 64)
  ) {
    fail("fiat.veloraPartner must be null or 1-64 characters");
  }
  if (!isPlainObject(config.fiat.chainKeys)) {
    fail("fiat.chainKeys must be an object of key to numeric chain id");
  }
  for (const [key, value] of Object.entries(config.fiat.chainKeys)) {
    if (!/^[a-z0-9][a-z0-9-]{0,31}$/i.test(key)) {
      fail(`fiat.chainKeys keys must be 1-32 letters, digits or hyphens`);
    }
    if (!Number.isSafeInteger(value) || value <= 0) {
      fail(`fiat.chainKeys.${key} must be a positive safe integer`);
    }
  }
  // The legacy fields only participate when there is no explicit venue list.
  if (!Array.isArray(config.fiat.venues) || config.fiat.venues.length === 0) {
    urls.push(["pricesUrl", config.fiat.pricesUrl], ["krakenUrl", config.fiat.krakenUrl]);
  }
  for (const [name, value] of urls) {
    if (typeof value !== "string" || !/^https?:\/\/\S+$/.test(value)) {
      fail(`fiat.${name} must be an http(s) URL`);
    }
  }
}
