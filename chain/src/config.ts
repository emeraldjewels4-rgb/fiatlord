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
import { NIGHTOWL_FEE_ACTIVATION_HEIGHT } from "./fees.ts";
import { chainProfile, isEntangleTestChainId, isLocalGeneratorChainId } from "./chain-profiles.ts";
import { COIN_SYMBOL_PATTERN, NATIVE_SYMBOL } from "./types.ts";
import { isUnitString, parseUnits } from "./units.ts";

export interface GenesisAllocation {
  address: string;
  amount: string;
}

/** The chain's native coin metadata. */
export interface NativeCoinConfig {
  name: string;
  symbol: string;
  decimals: number;
}

/** A non-native coin created in the genesis state, with fixed supply. */
export interface GenesisCoinConfig {
  /** Upper-case symbol, for example "ZPC". */
  symbol: string;
  name: string;
  /** Display decimals. Base units are whole integers on the wire. */
  decimals: number;
  /** Optional cap in base units; null means unlimited supply. */
  maxSupply?: string | null;
  allocations: GenesisAllocation[];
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
  /** blocks per reward halving; 0 means the reward never halves */
  halvingInterval: number;
  /**
   * Optional NIGHTOWL cap in units. Block rewards stop at this cap when set.
   * Omit it or set it to null for unlimited supply (the launch configuration).
   */
  maxSupply?: string;
  allocations: GenesisAllocation[];
  /** Extra native coins issued at genesis, for example ZPC. */
  coins?: GenesisCoinConfig[];
  /** Address allowed to sign bridge mint transactions; null disables minting. */
  bridgeAuthority?: string | null;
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
  /** private key (or wallet path) used by POST /api/faucet; unset disables it */
  faucetPrivateKey: string | null;
}

/**
 * Read-only EVM JSON-RPC for wallets. The numeric chain id is a wallet label
 * and an EIP-155 value only: it is never written into a block, so it cannot
 * change the chain id `loveriver-entangle-1` or the genesis hash.
 */
export interface EvmRpcConfig {
  enabled: boolean;
  host: string;
  port: number;
  /** EIP-155 chain id; pick one unused by other networks and never change it. */
  chainId: number;
  /** Gas price in wei reported to wallets; it must cover the 0.66 NIGHTOWL minimum at 21000 gas. */
  gasPrice: string;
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
 * Fee collection. One receiving wallet per asset. The NIGHTOWL protocol amount and
 * activation height, and the EVM basis-point rate, are compiled constants in
 * `fees.ts`; only the enabled switch, destinations and wallet directory belong
 * to deployment config.
 */
export interface FeesConfig {
  enabled: boolean;
  /**
   * The height the legacy surcharge starts at. Compiled in `fees.ts` as
   * NIGHTOWL_FEE_ACTIVATION_HEIGHT and refused from raw config, so it appears here
   * as a parsed value the fee-policy lookup can read without importing fees.
   */
  activationHeight: number;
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
  /**
   * Optional operator-supplied decimals by symbol for fiat quotes. No token or
   * chain metadata is bundled: on-chain quotes use the provider's token data.
   */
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
  /** QuickSwap V2 EVM RPC URLs by numeric chain id; empty disables QuickSwap. */
  quickSwapRpcUrls: Record<string, string>;
  /** QuickSwap token addresses by `chainId:SYMBOL`, used for symbol quotes. */
  quickSwapTokens: Record<string, string>;
  /** Operator-provided chain keys; no chain keys are bundled. */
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
  nativeCoin?: NativeCoinConfig;
  dataDir: string;
  genesis: GenesisConfig;
  p2p: P2PConfig;
  rpc: RpcConfig;
  evm: EvmRpcConfig;
  mining: MiningConfig;
  mempool: MempoolConfig;
  fiat: FiatConfig;
  fees: FeesConfig;
}

const CHAIN_ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,31}$/;
const PEER_PATTERN = /^[A-Za-z0-9._-]+:\d{1,5}$/;
/** Fee assets that are disclosure-only and use no chain or EVM address here. */
const DISCLOSURE_ONLY_FEE_ASSETS = new Set(["btc", "aud"]);
/** Valid fixed NIGHTOWL fee wallet for `defaultConfig()`. Production configs set their own. */
export const DEFAULT_NIGHTOWL_FEE_WALLET = "flVVWPQaYvxTRgp1YhyAderiTHSN5RVZxpW8";

export function defaultConfig(): ChainConfig {
  return {
    chainId: "loveriver-entangle-1",
    nativeCoin: { name: "NightOwl", symbol: "NIGHTOWL", decimals: 8 },
    dataDir: "./data",
    genesis: {
      timestamp: 1796083200000,
      difficulty: 500000,
      blockReward: "100000000",
      blockTimeMs: 15000,
      retargetInterval: 20,
      minDifficulty: 1000,
      halvingInterval: 0,
      allocations: [],
    },
    p2p: { host: "0.0.0.0", port: 20100, peers: [], maxPeers: 32, deny: [] },
    rpc: { host: "0.0.0.0", port: 8545, mineEnabled: false, faucetPrivateKey: null },
    evm: {
      enabled: false,
      host: "127.0.0.1",
      port: 8546,
      chainId: 7712,
      gasPrice: "32000000000000",
    },
    mining: { enabled: false, minerKey: null },
    mempool: { maxTransactions: 5000, maxBlockTransactions: 500 },
    fees: {
      enabled: false,
      activationHeight: NIGHTOWL_FEE_ACTIVATION_HEIGHT,
      wallets: { nightowl: DEFAULT_NIGHTOWL_FEE_WALLET },
      burnAddresses: {},
      dir: "./fee-wallets",
    },
    fiat: {
      enabled: false,
      base: "AUD",
      spreadBps: 50,
      maxAgeMs: 120_000,
      assetDecimals: {},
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
      quickSwapRpcUrls: {},
      quickSwapTokens: {},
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

/** `genesis.maxSupply: null` asks for an uncapped chain. */
function hasUnlimitedSupply(raw: unknown): boolean {
  return (
    isPlainObject(raw) &&
    isPlainObject(raw.genesis) &&
    raw.genesis.maxSupply === null
  );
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

/** Lowercase asset codes once and reject case-insensitive duplicates. */
function normalizeFeeWalletKeys(
  wallets: Record<string, unknown>,
  source: string,
): Record<string, string> {
  const normalized: Record<string, string> = {};
  for (const [asset, address] of Object.entries(wallets)) {
    const key = asset.toLowerCase();
    if (Object.hasOwn(normalized, key)) {
      throw new ChainError(
        `${source} has duplicate asset code ${key} after lowercasing`,
        "config_invalid",
      );
    }
    normalized[key] = address as string;
  }
  return normalized;
}

function normalizeConfigFeeWalletKeys(config: ChainConfig): void {
  if (!isPlainObject(config.fees)) return;
  const fees = config.fees as { wallets?: unknown };
  if (!isPlainObject(fees.wallets)) return;
  fees.wallets = normalizeFeeWalletKeys(fees.wallets, "fees.wallets");
}

/** Trim burn addresses and drop blank entries so they load as unset. */
function normalizeConfigBurnAddresses(config: ChainConfig): void {
  if (!isPlainObject(config.fees)) return;
  const fees = config.fees as { burnAddresses?: unknown };
  if (!isPlainObject(fees.burnAddresses)) return;
  const normalized: Record<string, unknown> = {};
  for (const [asset, address] of Object.entries(fees.burnAddresses)) {
    if (typeof address === "string") {
      const trimmed = address.trim();
      if (trimmed.length > 0) normalized[asset] = trimmed;
    } else {
      normalized[asset] = address;
    }
  }
  fees.burnAddresses = normalized;
}

/**
 * Read chain.config.json (or the path given), layer environment overrides on
 * top, validate, and resolve the data directory. Throws ChainError on any
 * disagreement so a misconfigured server never starts on the wrong chain.
 */
/** The config file in effect: the explicit path, CHAIN_CONFIG, or ./chain.config.json. */
export function resolveConfigPath(
  configPath?: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  return configPath ?? env.CHAIN_CONFIG ?? (existsSync("chain.config.json") ? "chain.config.json" : undefined);
}

export function loadConfig(
  configPath?: string,
  env: NodeJS.ProcessEnv = process.env,
): ChainConfig {
  const path = resolveConfigPath(configPath, env);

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

  rejectFeePolicyOverrides(raw);
  const defaults = defaultConfig();
  // A loaded config must provide its own fees.wallets. Do not inherit the
  // default wallet, so a config that omits it fails validation.
  defaults.fees.wallets = {};
  const merged = mergeConfig(defaults, raw) as ChainConfig;
  // The default config carries a cap. A null in the file removes it instead of
  // letting the default put it back.
  if (hasUnlimitedSupply(raw)) delete merged.genesis.maxSupply;
  normalizeGenesisTimestamp(merged);
  normalizeConfigFeeWalletKeys(merged);
  applyEnvOverrides(merged, env);
  normalizeConfigBurnAddresses(merged);
  // Validate the user's list before filling the legacy fallback so an explicit
  // venue list does not have to carry the old, now-unused URL fields. The
  // fallback is built from the same fields validation just checked.
  validateConfig(merged);
  const profileKey =
    chainProfile(merged.chainId)?.key ??
    (isEntangleTestChainId(merged.chainId) || isLocalGeneratorChainId(merged.chainId)
      ? "entangle"
      : undefined);
  if (
    profileKey === "entangle" &&
    ((merged.fiat.venues as unknown) === undefined ||
      (Array.isArray(merged.fiat.venues) && merged.fiat.venues.length === 0))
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

function rejectFeePolicyOverrides(raw: unknown): void {
  if (!isPlainObject(raw) || !isPlainObject(raw.fees)) return;
  for (const field of ["activationHeight", "perAsset", "evm"]) {
    if (Object.prototype.hasOwnProperty.call(raw.fees, field)) {
      throw new ChainError(
        `fees.${field} is not configurable; fee policy is compiled into the chain binary`,
        "config_invalid",
      );
    }
  }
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

  if (env.CHAIN_EVM_RPC_ENABLED !== undefined) {
    config.evm.enabled = env.CHAIN_EVM_RPC_ENABLED === "1" || env.CHAIN_EVM_RPC_ENABLED === "true";
  }
  if (env.CHAIN_EVM_RPC_HOST) config.evm.host = env.CHAIN_EVM_RPC_HOST;
  if (env.CHAIN_EVM_RPC_PORT) config.evm.port = readEnvInt("CHAIN_EVM_RPC_PORT", env.CHAIN_EVM_RPC_PORT);
  if (env.CHAIN_EVM_CHAIN_ID) config.evm.chainId = readEnvInt("CHAIN_EVM_CHAIN_ID", env.CHAIN_EVM_CHAIN_ID);
  if (env.CHAIN_EVM_GAS_PRICE) config.evm.gasPrice = env.CHAIN_EVM_GAS_PRICE;

  if (env.CHAIN_MINE !== undefined) config.mining.enabled = env.CHAIN_MINE === "1" || env.CHAIN_MINE === "true";
  if (env.CHAIN_MINER_KEY !== undefined && env.CHAIN_MINER_KEY !== "") config.mining.minerKey = env.CHAIN_MINER_KEY;
  if (env.FAUCET_PRIVATE_KEY !== undefined && env.FAUCET_PRIVATE_KEY !== "") config.rpc.faucetPrivateKey = env.FAUCET_PRIVATE_KEY;

  const lockedFeeEnv = [
    "CHAIN_FEES_ACTIVATION_HEIGHT",
    "CHAIN_FEES_PER_ASSET",
    "CHAIN_FEES_EVM_DEFAULT_BPS",
    "CHAIN_FEES_EVM_ASSET_BPS",
  ];
  for (const name of lockedFeeEnv) {
    if (env[name] !== undefined) {
      throw new ChainError(
        `${name} is not configurable; fee policy is compiled into the chain binary`,
        "config_invalid",
      );
    }
  }
  if (!isPlainObject(config.fees)) return;
  if (env.CHAIN_FEES_ENABLED !== undefined) {
    config.fees.enabled = env.CHAIN_FEES_ENABLED === "1" || env.CHAIN_FEES_ENABLED === "true";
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
    if (isPlainObject(parsed)) {
      const override = normalizeFeeWalletKeys(parsed, "CHAIN_FEES_WALLETS");
      const existing = isPlainObject(config.fees.wallets) ? config.fees.wallets : {};
      (config.fees as { wallets?: unknown }).wallets = { ...existing, ...override };
    } else {
      (config.fees as { wallets?: unknown }).wallets = parsed;
    }
  }
  if (env.CHAIN_FEES_BURN_ADDRESSES !== undefined) {
    const rawBurn = env.CHAIN_FEES_BURN_ADDRESSES.trim();
    let parsed: unknown;
    if (rawBurn === "") {
      parsed = {};
    } else {
      try {
        parsed = JSON.parse(rawBurn);
      } catch (error) {
        throw new ChainError(
          `CHAIN_FEES_BURN_ADDRESSES is not valid JSON: ${(error as Error).message}`,
          "config_invalid",
        );
      }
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
  if (env.CHAIN_FIAT_QUICKSWAP_RPC_URLS !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(env.CHAIN_FIAT_QUICKSWAP_RPC_URLS);
    } catch (error) {
      throw new ChainError(
        `CHAIN_FIAT_QUICKSWAP_RPC_URLS is not valid JSON: ${(error as Error).message}`,
        "config_invalid",
      );
    }
    (config.fiat as { quickSwapRpcUrls?: unknown }).quickSwapRpcUrls = parsed;
  }
  if (env.CHAIN_FIAT_QUICKSWAP_TOKENS !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(env.CHAIN_FIAT_QUICKSWAP_TOKENS);
    } catch (error) {
      throw new ChainError(
        `CHAIN_FIAT_QUICKSWAP_TOKENS is not valid JSON: ${(error as Error).message}`,
        "config_invalid",
      );
    }
    (config.fiat as { quickSwapTokens?: unknown }).quickSwapTokens = parsed;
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
  const compiledProfile =
    chainProfile(config.chainId) ??
    (isLocalGeneratorChainId(config.chainId) ? chainProfile("loveriver-entangle-1") : undefined);
  if (!compiledProfile && !isEntangleTestChainId(config.chainId)) {
    fail(`unknown chainId ${JSON.stringify(config.chainId)}: no compiled chain profile`);
  }
  if (typeof config.dataDir !== "string" || config.dataDir.length === 0) fail("dataDir is required");

  const nativeCoin = config.nativeCoin ?? { name: "NightOwl", symbol: NATIVE_SYMBOL, decimals: 8 };
  if (!isPlainObject(nativeCoin)) fail("nativeCoin must be an object");
  if (typeof nativeCoin.name !== "string" || nativeCoin.name.trim().length === 0) {
    fail("nativeCoin.name must be a non-empty string");
  }
  if (typeof nativeCoin.symbol !== "string" || !COIN_SYMBOL_PATTERN.test(nativeCoin.symbol)) {
    fail("nativeCoin.symbol must be an uppercase symbol of 2-12 letters or digits");
  }
  if (!Number.isInteger(nativeCoin.decimals) || nativeCoin.decimals < 0 || nativeCoin.decimals > 18) {
    fail("nativeCoin.decimals must be an integer in [0, 18]");
  }
  const nativeSymbol = nativeCoin.symbol;
  const nativeAsset = nativeSymbol.toLowerCase();

  const genesis = config.genesis;
  if (!Number.isInteger(genesis.timestamp) || genesis.timestamp <= 0) fail("genesis.timestamp must be a positive integer");
  if (!Number.isInteger(genesis.difficulty) || genesis.difficulty < 1) fail("genesis.difficulty must be a positive integer");
  if (!Number.isInteger(genesis.blockTimeMs) || genesis.blockTimeMs < 1000) fail("genesis.blockTimeMs must be at least 1000");
  if (!Number.isInteger(genesis.retargetInterval) || genesis.retargetInterval < 2) fail("genesis.retargetInterval must be at least 2");
  if (!Number.isInteger(genesis.minDifficulty) || genesis.minDifficulty < 1) fail("genesis.minDifficulty must be at least 1");
  if (!Number.isInteger(genesis.halvingInterval) || genesis.halvingInterval < 0) fail("genesis.halvingInterval must be 0 or more");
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

  if (genesis.maxSupply !== undefined) {
    if (!isUnitString(genesis.maxSupply)) fail("genesis.maxSupply must be an integer unit string");
    const maxSupply = parseUnits(genesis.maxSupply);
    if (maxSupply <= 0n) fail("genesis.maxSupply must be positive");
    const allocated = genesis.allocations.reduce((sum, allocation) => sum + parseUnits(allocation.amount), 0n);
    if (allocated > maxSupply) fail("genesis allocations exceed genesis.maxSupply");
  }

  if (genesis.coins !== undefined) {
    if (!Array.isArray(genesis.coins)) fail("genesis.coins must be an array");
    const symbols = new Set<string>();
    for (const coin of genesis.coins) {
      if (!isPlainObject(coin)) fail("genesis.coins entries must be objects");
      if (
        typeof coin.symbol !== "string" ||
        !COIN_SYMBOL_PATTERN.test(coin.symbol) ||
        coin.symbol === nativeSymbol
      ) {
        fail(`genesis coin has an invalid symbol ${JSON.stringify(coin.symbol)}`);
      }
      if (symbols.has(coin.symbol)) fail(`duplicate genesis coin ${coin.symbol}`);
      symbols.add(coin.symbol);
      if (typeof coin.name !== "string" || coin.name.trim().length === 0) {
        fail(`genesis coin ${coin.symbol} needs a name`);
      }
      if (!Number.isInteger(coin.decimals) || coin.decimals < 0 || coin.decimals > 18) {
        fail(`genesis coin ${coin.symbol} decimals must be an integer in [0, 18]`);
      }
      if (!Array.isArray(coin.allocations)) {
        fail(`genesis coin ${coin.symbol} allocations must be an array`);
      }
      const coinSeen = new Set<string>();
      let allocated = 0n;
      for (const allocation of coin.allocations) {
        if (!isValidAddress(allocation?.address)) {
          fail(`genesis coin ${coin.symbol} allocation has an invalid address ${JSON.stringify(allocation?.address)}`);
        }
        if (!isUnitString(allocation?.amount)) {
          fail(`genesis coin ${coin.symbol} allocation amount must be an integer unit string`);
        }
        const amount = parseUnits(allocation.amount);
        if (amount <= 0n) fail(`genesis coin ${coin.symbol} allocation amount must be positive`);
        if (coinSeen.has(allocation.address)) {
          fail(`duplicate genesis coin allocation for ${allocation.address}`);
        }
        coinSeen.add(allocation.address);
        allocated += amount;
      }
      if (coin.maxSupply !== undefined && coin.maxSupply !== null) {
        if (!isUnitString(coin.maxSupply)) {
          fail(`genesis coin ${coin.symbol} maxSupply must be an integer unit string`);
        }
        const max = parseUnits(coin.maxSupply);
        if (max <= 0n) fail(`genesis coin ${coin.symbol} maxSupply must be positive`);
        if (allocated > max) fail(`genesis coin ${coin.symbol} allocations exceed its maxSupply`);
      }
    }
  }

  if (genesis.bridgeAuthority !== undefined && genesis.bridgeAuthority !== null) {
    if (typeof genesis.bridgeAuthority !== "string" || !isValidAddress(genesis.bridgeAuthority)) {
      fail("genesis.bridgeAuthority must be a valid address or null");
    }
  }

  // Port 0 asks the OS for a free port; useful in tests and for sidecar nodes.
  if (!Number.isInteger(config.p2p.port) || config.p2p.port < 0 || config.p2p.port > 65535) fail("p2p.port must be 0-65535");
  if (!Number.isInteger(config.rpc.port) || config.rpc.port < 0 || config.rpc.port > 65535) fail("rpc.port must be 0-65535");
  if (config.p2p.port !== 0 && config.p2p.port === config.rpc.port) fail("p2p.port and rpc.port must differ");

  if (!isPlainObject(config.evm)) fail("evm must be an object");
  if (typeof config.evm.enabled !== "boolean") fail("evm.enabled must be a boolean");
  if (compiledProfile && compiledProfile.key !== "entangle") {
    if (config.evm.enabled) fail(`evm.enabled must be false for profile ${compiledProfile.key}`);
    if (config.evm.chainId !== compiledProfile.evmChainId) {
      fail(`evm.chainId for ${compiledProfile.chainId} is reserved as ${compiledProfile.evmChainId}`);
    }
    if (config.fiat.enabled) fail(`fiat.enabled must be false for profile ${compiledProfile.key}`);
  }
  if (typeof config.evm.host !== "string" || config.evm.host.trim().length === 0) {
    fail("evm.host must be a non-empty string");
  }
  if (!Number.isInteger(config.evm.port) || config.evm.port < 0 || config.evm.port > 65535) {
    fail("evm.port must be 0-65535");
  }
  if (config.evm.port !== 0) {
    if (config.evm.port === config.rpc.port) fail("evm.port and rpc.port must differ");
    if (config.evm.port === config.p2p.port) fail("evm.port and p2p.port must differ");
  }
  if (
    !Number.isInteger(config.evm.chainId) ||
    config.evm.chainId < 1 ||
    config.evm.chainId > Number.MAX_SAFE_INTEGER
  ) {
    fail("evm.chainId must be a positive integer that fits in a JavaScript number");
  }
  if (!isUnitString(config.evm.gasPrice) || parseUnits(config.evm.gasPrice) <= 0n) {
    fail("evm.gasPrice must be a positive integer wei string");
  }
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
  if (config.rpc.faucetPrivateKey !== null && typeof config.rpc.faucetPrivateKey !== "string") fail("rpc.faucetPrivateKey must be a string or null");

  if (!isPlainObject(config.fees)) fail("fees must be an object");
  if (typeof config.fees.enabled !== "boolean") fail("fees.enabled must be a boolean");
  if (typeof config.fees.dir !== "string" || config.fees.dir.trim().length === 0) {
    fail("fees.dir must be a non-empty path");
  }
  // Chain coins use the chain's own address format for fee wallets, not an EVM
  // address. Include every genesis coin so a ZPC fee wallet is a valid fl... address.
  const chainFeeAssets = new Set([
    nativeAsset,
    ...(genesis.coins ?? []).map((coin) => coin.symbol.toLowerCase()),
  ]);
  for (const [field, value] of [
    ["wallets", config.fees.wallets],
    ["burnAddresses", config.fees.burnAddresses],
  ] as const) {
    if (!isPlainObject(value)) fail(`fees.${field} must be an object`);
    for (const [asset, address] of Object.entries(value)) {
      // Fee-wallet keys are lowercased before validation. Burn-address keys may
      // be all-lowercase or all-uppercase; reject mixed case here.
      if (!/^(?:[a-z0-9]{1,16}|[A-Z0-9]{1,16})$/.test(asset)) {
        fail(`fees.${field} keys must be lowercase or uppercase asset codes`);
      }
      if (typeof address !== "string" || address.trim().length === 0) {
        fail(`fees.${field}.${asset} must be a non-empty address`);
      }
      const lower = asset.toLowerCase();
      if (chainFeeAssets.has(lower)) {
        if (!isValidAddress(address)) {
          const label = lower === nativeAsset ? nativeSymbol : asset.toUpperCase();
          fail(`fees.${field}.${asset} must be a valid ${label} address`);
        }
      } else if (!DISCLOSURE_ONLY_FEE_ASSETS.has(lower) && !isAddress(address)) {
        // Every other configured fee asset is an EVM asset, so an EVM typo must
        // fail at load time rather than when a swap tries to use it.
        fail(`fees.${field}.${asset} must be a valid EVM address`);
      }
    }
  }
  for (const coin of genesis.coins ?? []) {
    const asset = coin.symbol.toLowerCase();
    if (!Object.hasOwn(config.fees.wallets, asset)) {
      fail(`fees.wallets.${asset} is required for genesis coin ${coin.symbol}`);
    }
  }
  const nativeWallet = config.fees.wallets[nativeAsset] ?? config.fees.wallets[nativeSymbol];
  if (nativeWallet === undefined) {
    if (nativeSymbol === NATIVE_SYMBOL) {
      fail("fees.wallets.nightowl is required for the NIGHTOWL fee fork");
    }
    fail(`fees.wallets.${nativeAsset} is required for the ${nativeSymbol} fee policy`);
  }
  if (!isValidAddress(nativeWallet)) {
    fail(`fees.wallets.${nativeAsset} must be a valid ${nativeSymbol} address`);
  }
  const nativeBurnAddress = config.fees.burnAddresses[nativeAsset] ?? config.fees.burnAddresses[nativeSymbol];
  if (nativeBurnAddress !== undefined && !isValidAddress(nativeBurnAddress)) {
    fail(`fees.burnAddresses.${nativeAsset} must be a valid ${nativeSymbol} address`);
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
  if (!isPlainObject(config.fiat.quickSwapRpcUrls)) {
    fail("fiat.quickSwapRpcUrls must be an object of chain id to RPC URL");
  }
  for (const [chainId, url] of Object.entries(config.fiat.quickSwapRpcUrls)) {
    if (!/^\d+$/.test(chainId) || !Number.isSafeInteger(Number(chainId)) || Number(chainId) <= 0) {
      fail(`fiat.quickSwapRpcUrls.${chainId} must use a positive numeric chain id`);
    }
    if (typeof url !== "string" || !/^https?:\/\/\S+$/.test(url)) {
      fail(`fiat.quickSwapRpcUrls.${chainId} must be an http(s) URL`);
    }
  }
  if (!isPlainObject(config.fiat.quickSwapTokens)) {
    fail("fiat.quickSwapTokens must be an object of chainId:SYMBOL to address");
  }
  for (const [key, address] of Object.entries(config.fiat.quickSwapTokens)) {
    const match = /^(\d+):([A-Za-z0-9]{1,32})$/.exec(key);
    if (!match || !Number.isSafeInteger(Number(match[1])) || Number(match[1]) <= 0) {
      fail(`fiat.quickSwapTokens.${key} key must be chainId:SYMBOL`);
    }
    if (typeof address !== "string" || !isAddress(address)) {
      fail(`fiat.quickSwapTokens.${key} must be a valid EVM address`);
    }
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
