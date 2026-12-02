/**
 * Quote request types, query parsing and request validation.
 *
 * The parser and the service share these checks, so a request is rejected the
 * same way whether it arrived over HTTP or was built by a caller. Amounts are
 * integer strings in the source asset's smallest unit, so no decimal point is
 * ever guessed at. `fromChain`/`toChain` are LI.FI chain ids or keys; omitting
 * both sides' chains means an AUD-only quote from the fiat book. Decimals are
 * required for a token and default to 2 for AUD.
 */

import { ChainError } from "./errors.ts";
import { FIAT_CHAIN } from "./fiat.ts";

const AUD_SYMBOL = "AUD";

export interface AssetRef {
  /** ticker used by the fiat book and in the answer, e.g. BTC or USDC */
  symbol: string;
  /** LI.FI chain id or key; "fiat" for AUD */
  chain: number | string;
  /** LI.FI token address, or the ticker when LI.FI accepts it */
  token: string;
  decimals: number;
}

export interface QuoteRequest {
  from: AssetRef;
  to: AssetRef;
  /** smallest units of the source asset */
  amount: bigint;
  /** the wallet that would send; LI.FI requires it */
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
  if (amount <= 0n) throw new ChainError(message, "bad_request");
}

function validateAssetRef(asset: AssetRef, label: string): void {
  if (typeof asset.symbol !== "string" || asset.symbol.trim().length === 0) {
    throw new ChainError(`${label}.symbol is required`, "bad_request");
  }
  if (typeof asset.chain !== "string" && typeof asset.chain !== "number") {
    throw new ChainError(`${label}.chain is required`, "bad_request");
  }
  if (typeof asset.chain === "string" && asset.chain.trim().length === 0) {
    throw new ChainError(`${label}.chain is required`, "bad_request");
  }
  if (typeof asset.token !== "string" || asset.token.trim().length === 0) {
    throw new ChainError(`${label}.token is required`, "bad_request");
  }
  requireDecimals(asset.decimals, `${label}.decimals`);
}

/** Shape checks for a programmatic request; parseQuoteQuery builds valid ones. */
export function validateQuoteRequest(request: QuoteRequest): void {
  validateAssetRef(request.from, "from");
  validateAssetRef(request.to, "to");
  validateAmount(request.amount, "amount must be a positive integer");
  if (
    request.from.symbol.toLowerCase() === request.to.symbol.toLowerCase() &&
    String(request.from.chain) === String(request.to.chain)
  ) {
    throw new ChainError("from and to are the same asset", "bad_request");
  }
  validateSlippage(request.slippage);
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

  return { symbol, chain, token, decimals };
}

export function parseQuoteQuery(params: URLSearchParams): QuoteRequest {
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
