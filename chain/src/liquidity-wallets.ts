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
import { chainProfile } from "./chain-profiles.ts";
import type { ChainProfile, ChainProfileKey } from "./chain-profiles.ts";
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

export interface LiquidityWalletOptions {
  /** Profile of the node serving the list. Non-Entangle profiles fail closed. */
  profile?: ChainProfile | ChainProfileKey;
}

function profileKey(profile: ChainProfile | ChainProfileKey | undefined): ChainProfileKey | undefined {
  if (profile === undefined) return undefined;
  return typeof profile === "string" ? profile : profile.key;
}

export async function loadLiquidityWallets(
  path: string = DEFAULT_LIQUIDITY_WALLETS_PATH,
  options: LiquidityWalletOptions = {},
): Promise<LiquidityWalletsSummary> {
  const selected = profileKey(options.profile);
  if (selected !== undefined && selected !== "entangle") {
    throw new ChainError(
      `liquidity wallet list is Entangle/NIGHTOWL data and is not supported for profile ${selected}; ` +
        "this node will not read or expose those keys for another chain",
      "liquidity_wallets_unavailable",
    );
  }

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
  const listChainId = readString(raw, "chainId", "list");
  const listAsset = readString(raw, "asset", "list");
  const listProfile = chainProfile(listChainId);
  if (listProfile?.key !== "entangle" || listAsset !== "NIGHTOWL") {
    throw new ChainError(
      `liquidity wallet list at ${path} is for ${listProfile?.key ?? "an unknown chain"} (${listChainId}, ${listAsset}); ` +
        "only the Entangle/NIGHTOWL list is supported",
      "liquidity_wallets_unavailable",
    );
  }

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
    chainId: listChainId,
    asset: listAsset,
    publicAddressesOnly: true,
    source: readString(raw, "source", "list"),
    selection: readString(raw, "selection", "list"),
    generatedAt: readString(raw, "generatedAt", "list"),
    count: wallets.length,
    wallets,
  };
}
