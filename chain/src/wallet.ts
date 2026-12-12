/**
 * Wallet files.
 *
 * A wallet is a small JSON file holding the private key, its public key and the
 * address derived from them. The node accepts the private key inline or a path
 * to such a file, so a VPS can keep the key outside the config.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ChainConfig } from "./config.ts";
import { addressFromPublicKey, generateKeyPair, publicKeyFromPrivate } from "./crypto.ts";
import { ChainError } from "./errors.ts";

export const WALLET_VERSION = 1;

export interface WalletFile {
  version: number;
  address: string;
  publicKey: string;
  privateKey: string;
  createdAt: string;
  label?: string;
}

// One spelling word per hex digit, in order from 0 through f.
const keyWords = "alpha bravo charlie delta echo foxtrot golf hotel india juliett kilo lima mike november oscar papa".split(" ");

export function publicKeyWords(hex: string): string {
  if (!/^[0-9a-f]{64}$/i.test(hex)) throw new ChainError("expected a 32-byte public key", "bad_key");
  return Array.from(hex, digit => keyWords[parseInt(digit, 16)]!).join(" ");
}

export function walletLabel(label: unknown): string {
  if (typeof label !== "string" || !/^[A-Za-z0-9][A-Za-z0-9 .'-]{0,63}$/.test(label) || label.trim() !== label) {
    throw new ChainError("wallet label must be 1–64 printable letters, numbers, spaces, periods, apostrophes or hyphens", "wallet_invalid");
  }
  return label;
}

export function createWallet(label?: string): WalletFile {
  const pair = generateKeyPair();
  return {
    ...(label === undefined ? {} : { label: walletLabel(label) }),
    version: WALLET_VERSION,
    address: pair.address,
    publicKey: pair.publicKey,
    privateKey: pair.privateKey,
    createdAt: new Date().toISOString(),
  };
}

export function readWallet(path: string): WalletFile {
  const absolute = resolve(path);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(absolute, "utf8"));
  } catch {
    // JSON parser diagnostics can include a fragment of the wallet file.
    throw new ChainError(`cannot read wallet ${absolute} as JSON`, "wallet_unreadable");
  }

  if (typeof raw !== "object" || raw === null) {
    throw new ChainError(`wallet ${absolute} is not a JSON object`, "wallet_invalid");
  }
  const wallet = raw as Partial<WalletFile>;
  if (typeof wallet.privateKey !== "string") {
    throw new ChainError(`wallet ${absolute} has no privateKey`, "wallet_invalid");
  }

  let publicKey: string;
  try {
    publicKey = publicKeyFromPrivate(wallet.privateKey);
  } catch {
    throw new ChainError(
      `wallet ${absolute} has an unusable private key`,
      "wallet_invalid",
    );
  }

  if (wallet.publicKey !== undefined && (
    typeof wallet.publicKey !== "string" || wallet.publicKey.toLowerCase() !== publicKey
  )) {
    throw new ChainError(`wallet ${absolute} public key does not match its private key`, "wallet_invalid");
  }

  const address = addressFromPublicKey(publicKey);
  if (wallet.address && wallet.address !== address) {
    throw new ChainError(
      `wallet ${absolute} address does not match its private key`,
      "wallet_invalid",
    );
  }

  return {
    version: WALLET_VERSION,
    address,
    publicKey,
    privateKey: wallet.privateKey,
    ...(wallet.label === undefined ? {} : { label: walletLabel(wallet.label) }),
    createdAt: wallet.createdAt ?? new Date().toISOString(),
  };
}

export interface MinerIdentity {
  address: string;
  privateKey: string;
}

/**
 * Resolves `mining.minerKey`: either a base58 private key or a path to a wallet
 * file. Returns null when mining is disabled.
 */
export function resolveMinerKey(config: ChainConfig): MinerIdentity | null {
  const key = config.mining.minerKey;
  if (!key) return null;

  if (key.endsWith(".json") || key.includes("/") || key.startsWith(".")) {
    const wallet = readWallet(key);
    return { address: wallet.address, privateKey: wallet.privateKey };
  }

  const publicKey = publicKeyFromPrivate(key);
  return { address: addressFromPublicKey(publicKey), privateKey: key };
}
