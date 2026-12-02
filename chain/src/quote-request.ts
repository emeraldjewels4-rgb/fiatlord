/**
 * Quote request types, query parsing and request validation.
 *
 * The parser and the service share these checks, so a request is rejected the
 * same way whether it arrived over HTTP or was built by a caller. Amounts are
 * integer strings in the source asset's smallest unit, so no decimal point is
 * ever guessed at. `fromChain`/`toChain` are aggregator chain ids or keys;
 * omitting both sides' chains means an AUD-only quote from the fiat book. Decimals are
 * required for a token and default to 2 for AUD.
 */

import { ChainError } from "./errors.ts";
import { FIAT_CHAIN } from "./fiat.ts";

const AUD_SYMBOL = "AUD";
const MAX_UINT256 = (1n << 256n) - 1n;
const MAX_SYMBOL_LENGTH = 32;
const MAX_TOKEN_LENGTH = 128;
const MAX_CHAIN_KEY_LENGTH = 32;
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
/** The explicit native-asset sentinel used by aggregator requests. */
export const NATIVE_TOKEN_ADDRESS = "0x0000000000000000000000000000000000000000";

/** True for a 20-byte EVM address; quote routes are EVM-only. */
export function isEvmAddress(value: string): boolean {
  return EVM_ADDRESS.test(value);
}

/** Common EVM chain keys. Unknown keys cannot be checked against a route. */
const CHAIN_IDS: Record<string, number> = {
  ethereum: 1,
  mainnet: 1,
  optimism: 10,
  cronos: 25,
  rootstock: 30,
  telos: 40,
  bsc: 56,
  gnosis: 100,
  polygon: 137,
  fantom: 250,
  moonbeam: 1284,
  base: 8453,
  arbitrum: 42161,
  avalanche: 43114,
  linea: 59144,
  scroll: 534352,
  zksync: 324,
  mode: 34443,
  blast: 81457,
  sepolia: 11155111,
  celo: 42220,
  mantle: 5000,
  unichain: 130,
  worldchain: 480,
  sonic: 146,
  berachain: 80094,
  ink: 57073,
  soneium: 1868,
  aurora: 1313161554,
  metis: 1088,
  polygonzkevm: 1101,
  kava: 2222,
  zetachain: 7000,
  moonriver: 1285,
  fuse: 122,
  wemix: 1116,
};

/**
 * Resolve a numeric id or a known chain key to a numeric EVM chain id.
 * `overrides` lets a deployment add or replace keys without editing the built-in
 * map; an override is still checked against the route before execution.
 */
export function chainIdOf(
  chain: number | string,
  overrides: Readonly<Record<string, number>> = {},
): number | null {
  if (typeof chain === "number") return Number.isInteger(chain) && chain > 0 ? chain : null;
  const trimmed = chain.trim().toLowerCase();
  if (/^\d+$/.test(trimmed)) {
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  if (overrides[trimmed] !== undefined) return overrides[trimmed]!;
  const alias = Object.entries(overrides).find(([key]) => key.trim().toLowerCase() === trimmed);
  return alias?.[1] ?? CHAIN_IDS[trimmed] ?? null;
}

export interface AssetRef {
  /** ticker used by the fiat book and in the answer, e.g. BTC or USDC */
  symbol: string;
  /** Aggregator chain id or key; "fiat" for AUD */
  chain: number | string;
  /** Aggregator token address, or the ticker when the provider accepts it */
  token: string;
  decimals: number;
}

export interface QuoteRequest {
  from: AssetRef;
  to: AssetRef;
  /** smallest units of the source asset */
  amount: bigint;
  /** the wallet that would send; an aggregator requires it */
  fromAddress?: string;
  toAddress?: string;
  slippage?: number;
}

/** Enforce the shared 0..36 decimal bound, naming the field the caller used. */
function requireDecimals(value: unknown, field: string): number {
  if (!Number.isInteger(value) || (value as number) < 0 || (value as number) > 36) {
    throw new ChainError(`${field} must be an integer from 0 to 36`, "bad_request");
  }
  return value as number;
}

function validateSlippage(slippage: number | undefined): void {
  if (
    slippage !== undefined &&
    (!Number.isFinite(slippage) || slippage <= 0 || slippage >= 1)
  ) {
    throw new ChainError("slippage must be between 0 and 1", "bad_request");
  }
}

function validateAmount(amount: bigint, message: string): void {
  if (typeof amount !== "bigint") {
    throw new ChainError(message, "bad_request");
  }
  if (amount <= 0n) throw new ChainError(message, "bad_request");
  if (amount > MAX_UINT256) {
    throw new ChainError("amount must fit in uint256", "bad_request");
  }
}

function validateAssetRef(asset: AssetRef, label: string): void {
  if (
    typeof asset.symbol !== "string" ||
    asset.symbol.trim().length === 0 ||
    asset.symbol.trim().length > MAX_SYMBOL_LENGTH
  ) {
    throw new ChainError(`${label}.symbol must be 1 to ${MAX_SYMBOL_LENGTH} characters`, "bad_request");
  }
  if (typeof asset.chain !== "string" && typeof asset.chain !== "number") {
    throw new ChainError(`${label}.chain is required`, "bad_request");
  }
  if (typeof asset.chain === "number") {
    if (!Number.isSafeInteger(asset.chain) || asset.chain <= 0) {
      throw new ChainError(`${label}.chain must be a positive integer or chain key`, "bad_request");
    }
  } else if (
    asset.chain.trim().length === 0 ||
    asset.chain.trim().length > MAX_CHAIN_KEY_LENGTH
  ) {
    throw new ChainError(`${label}.chain must be 1 to ${MAX_CHAIN_KEY_LENGTH} characters`, "bad_request");
  }
  if (
    typeof asset.token !== "string" ||
    asset.token.trim().length === 0 ||
    asset.token.trim().length > MAX_TOKEN_LENGTH
  ) {
    throw new ChainError(`${label}.token must be 1 to ${MAX_TOKEN_LENGTH} characters`, "bad_request");
  }
  if (asset.token.startsWith("0x") && !isEvmAddress(asset.token)) {
    throw new ChainError(`${label}.token is not a 20-byte EVM address`, "bad_request");
  }
  requireDecimals(asset.decimals, `${label}.decimals`);
}

/**
 * Canonical identity for same-asset checks. An address is authoritative: two
 * token addresses compare by chain plus lowercase address, never by ticker.
 * A ticker without an address compares by chain plus symbol, which is what the
 * fiat book uses. A zero address is the explicit native sentinel, so all
 * zero-address references on one chain identify the same native asset; a
 * ticker-only reference keeps its symbol identity and is not guessed to be
 * native, because native symbols differ by chain.
 */
export function assetIdentity(
  asset: AssetRef,
  chainKeys: Readonly<Record<string, number>> = {},
): string {
  const id = chainIdOf(asset.chain, chainKeys);
  const chain = id === null
    ? `key:${asset.chain.toString().trim().toLowerCase()}`
    : `id:${id}`;
  const token = asset.token.trim();
  if (isEvmAddress(token)) {
    const address = token.toLowerCase();
    return `${chain}:${address === NATIVE_TOKEN_ADDRESS ? "native" : `address:${address}`}`;
  }
  return `${chain}:symbol:${asset.symbol.trim().toLowerCase()}`;
}

function sameAsset(
  a: AssetRef,
  b: AssetRef,
  chainKeys: Readonly<Record<string, number>> = {},
): boolean {
  return assetIdentity(a, chainKeys) === assetIdentity(b, chainKeys);
}

/** Shape checks for a programmatic request; parseQuoteQuery builds valid ones. */
export function validateQuoteRequest(
  request: QuoteRequest,
  chainKeys: Readonly<Record<string, number>> = {},
): void {
  validateAssetRef(request.from, "from");
  validateAssetRef(request.to, "to");
  validateAmount(request.amount, "amount must be a positive integer");
  if (sameAsset(request.from, request.to, chainKeys)) {
    throw new ChainError("from and to are the same asset", "bad_request");
  }
  for (const [label, address] of [
    ["fromAddress", request.fromAddress],
    ["toAddress", request.toAddress],
  ] as const) {
    if (address !== undefined && !isEvmAddress(address)) {
      throw new ChainError(`${label} must be a 20-byte EVM address`, "bad_request");
    }
  }
  validateSlippage(request.slippage);
}

const QUOTE_PARAMS = new Set([
  "from",
  "to",
  "amount",
  "fromChain",
  "toChain",
  "fromToken",
  "toToken",
  "fromDecimals",
  "toDecimals",
  "fromAddress",
  "toAddress",
  "slippage",
]);

function strictParams(params: URLSearchParams): void {
  for (const key of params.keys()) {
    if (!QUOTE_PARAMS.has(key)) {
      throw new ChainError(`unknown query parameter ${JSON.stringify(key)}`, "bad_request");
    }
  }
  for (const key of QUOTE_PARAMS) {
    if (params.getAll(key).length > 1) {
      throw new ChainError(`query parameter ${key} must appear once`, "bad_request");
    }
  }
}

function required(params: URLSearchParams, name: string): string {
  const value = params.get(name);
  if (value === null || value.trim().length === 0) {
    throw new ChainError(`${name} is required`, "bad_request");
  }
  return value.trim();
}

function asset(
  params: URLSearchParams,
  side: "from" | "to",
  symbol: string,
  otherSideIsAud: boolean,
): AssetRef {
  const isAud = symbol === AUD_SYMBOL;

  const rawChain = params.get(`${side}Chain`);
  const chain = rawChain !== null && rawChain.trim().length > 0
    ? rawChain.trim()
    : isAud || otherSideIsAud
      ? FIAT_CHAIN
      : null;
  if (chain === null) {
    throw new ChainError(`${side}Chain is required for ${symbol}`, "bad_request");
  }
  // Keep a numeric chain numeric end to end; a named key stays a key for
  // chainIdOf to resolve (or reject) against the aggregator route.
  const normalizedChain: number | string = /^\d+$/.test(chain) ? Number(chain) : chain;

  const rawToken = params.get(`${side}Token`);
  const token = rawToken !== null && rawToken.trim().length > 0 ? rawToken.trim() : symbol;

  const rawDecimals = params.get(`${side}Decimals`);
  const decimals = requireDecimals(
    rawDecimals === null || rawDecimals.trim().length === 0
      ? isAud
        ? 2
        : null
      : Number(rawDecimals),
    `${side}Decimals`,
  );

  return { symbol, chain: normalizedChain, token, decimals };
}

export function parseQuoteQuery(params: URLSearchParams): QuoteRequest {
  strictParams(params);
  const fromSymbol = required(params, "from").toUpperCase();
  const toSymbol = required(params, "to").toUpperCase();
  const from = asset(params, "from", fromSymbol, toSymbol === AUD_SYMBOL);
  const to = asset(params, "to", toSymbol, fromSymbol === AUD_SYMBOL);

  const rawAmount = required(params, "amount");
  // 78 digits covers a uint256 and keeps a huge string from becoming a slow
  // BigInt parse on a public endpoint.
  if (!/^\d+$/.test(rawAmount) || rawAmount.length > 78) {
    throw new ChainError(
      "amount must be a positive integer in the source's smallest unit",
      "bad_request",
    );
  }
  const amount = BigInt(rawAmount);
  validateAmount(amount, "amount must be a positive integer in the source's smallest unit");
  if (amount > MAX_UINT256) {
    throw new ChainError("amount must fit in uint256", "bad_request");
  }

  const slippageRaw = params.get("slippage");
  let slippage: number | undefined;
  if (slippageRaw !== null && slippageRaw.trim().length > 0) {
    slippage = Number(slippageRaw);
    validateSlippage(slippage);
  }

  const fromAddress = params.get("fromAddress")?.trim() || undefined;
  const toAddress = params.get("toAddress")?.trim() || undefined;

  return {
    from,
    to,
    amount,
    ...(fromAddress ? { fromAddress } : {}),
    ...(toAddress ? { toAddress } : {}),
    ...(slippage !== undefined ? { slippage } : {}),
  };
}
