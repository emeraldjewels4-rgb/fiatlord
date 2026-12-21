/**
 * Read-only view of the trade-liquidity wallet list.
 *
 * The list is public data: labels, public addresses and nominal balances. This
 * loader copies only those public fields, so an unexpected key in the source
 * file is never returned by the RPC.
 */

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ChainError, errorMessage } from "./errors.ts";

const CHAIN_DIR = fileURLToPath(new URL("..", import.meta.url));

export const DEFAULT_LIQUIDITY_WALLETS_PATH = resolve(
  CHAIN_DIR,
  "keys/generated/drughub-9999/liquidity-wallets.json",
);

export interface LiquidityWalletSummary {
  label: string;
  role: string;
  nightowlAddress: string;
  evmAddress: string;
  chainAddress: string;
  nominalBalanceNightowl: string;
}

export interface LiquidityWalletsSummary {
  ok: true;
  kind: string;
  chainId: string;
  asset: string;
  publicAddressesOnly: true;
  source: string;
  selection: string;
  generatedAt: string;
  count: number;
  wallets: LiquidityWalletSummary[];
}

function invalid(message: string): never {
  throw new ChainError(`liquidity wallet list ${message}`, "bad_liquidity_wallets");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(record: Record<string, unknown>, field: string, where: string): string {
  const value = record[field];
  if (typeof value !== "string" || value.trim().length === 0) {
    invalid(`${where}.${field} must be a non-empty string`);
  }
  return value;
}

export async function loadLiquidityWallets(
  path: string = DEFAULT_LIQUIDITY_WALLETS_PATH,
): Promise<LiquidityWalletsSummary> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    throw new ChainError(
      `liquidity wallet list is not available at ${path}: ${errorMessage(error)}. ` +
        "Copy chain/config/liquidity-wallets.sample.json to that path and edit it, " +
        "or set CHAIN_LIQUIDITY_WALLETS_PATH.",
      "liquidity_wallets_unavailable",
    );
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    invalid(`is not valid JSON: ${errorMessage(error)}`);
  }
  if (!isRecord(raw)) invalid("must be a JSON object");
  if (raw.publicAddressesOnly !== true) {
    invalid("must set publicAddressesOnly to true");
  }
  if (!Array.isArray(raw.wallets)) invalid("wallets must be an array");

  const wallets = raw.wallets.map((entry, index) => {
    const where = `wallets[${index}]`;
    if (!isRecord(entry)) invalid(`${where} must be an object`);
    return {
      label: readString(entry, "label", where),
      role: readString(entry, "role", where),
      nightowlAddress: readString(entry, "nightowlAddress", where),
      evmAddress: readString(entry, "evmAddress", where),
      chainAddress: readString(entry, "chainAddress", where),
      nominalBalanceNightowl: readString(entry, "nominalBalanceNightowl", where),
    };
  });

  return {
    ok: true,
    kind: readString(raw, "kind", "list"),
    chainId: readString(raw, "chainId", "list"),
    asset: readString(raw, "asset", "list"),
    publicAddressesOnly: true,
    source: readString(raw, "source", "list"),
    selection: readString(raw, "selection", "list"),
    generatedAt: readString(raw, "generatedAt", "list"),
    count: wallets.length,
    wallets,
  };
}
