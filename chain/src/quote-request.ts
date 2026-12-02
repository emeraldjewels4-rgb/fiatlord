/**
 * Query parsing for the quote route and the standalone quote server.
 *
 * Amounts are integer strings in the source asset's smallest unit, so no
 * decimal point is ever guessed at. `fromChain`/`toChain` are LI.FI chain ids
 * or keys; omitting both sides' chains means an AUD-only quote from the fiat
 * book. Decimals are required for a token and default to 2 for AUD.
 */

import { ChainError } from "./errors.ts";
import { FIAT_CHAIN } from "./fiat.ts";
import type { AssetRef, QuoteRequest } from "./quote-service.ts";

const AUD_SYMBOL = "AUD";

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
  const decimals = rawDecimals === null || rawDecimals.trim().length === 0
    ? isAud
      ? 2
      : null
    : Number(rawDecimals);
  if (decimals === null || !Number.isInteger(decimals) || decimals < 0 || decimals > 36) {
    throw new ChainError(`${side}Decimals must be an integer from 0 to 36`, "bad_request");
  }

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
    throw new ChainError("amount must be a positive integer in the source's smallest unit", "bad_request");
  }
  const amount = BigInt(rawAmount);
  if (amount <= 0n) {
    throw new ChainError("amount must be a positive integer in the source's smallest unit", "bad_request");
  }

  const slippageRaw = params.get("slippage");
  let slippage: number | undefined;
  if (slippageRaw !== null && slippageRaw.trim().length > 0) {
    slippage = Number(slippageRaw);
    if (!Number.isFinite(slippage) || slippage <= 0 || slippage >= 1) {
      throw new ChainError("slippage must be between 0 and 1", "bad_request");
    }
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
