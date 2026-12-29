/**
 * Per-asset fee wallets and the monthly burn.
 *
 * A fee wallet is an ordinary key file plus `asset` and `kind` metadata. Native
 * coin wallets use the chain's ed25519 format; EVM wallets use an ethers key.
 * The monthly burn sends the whole balance to the configured burn address and,
 * after the transfer confirms, deletes the local key file. Native burns remove
 * coins from supply only on the legacy NIGHTOWL phase before the fee fork:
 * from block 172,800 a split block credits every transfer, including the burn
 * address. Ember and Tide use that credited rule from block 1.
 *
 * BTC and AUD are deliberately not signable here: this project has no Bitcoin
 * transaction signer and no custody of fiat. Their fee addresses can still be
 * configured for disclosure, but burning them requires the operator's own
 * wallet.
 */

import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { resolveChainProfile } from "./chain-profiles.ts";
import type { ChainProfile } from "./chain-profiles.ts";
import type { ChainConfig } from "./config.ts";
import { isValidAddress } from "./crypto.ts";
import { ChainError, errorMessage } from "./errors.ts";
import {
  minimumFeeForProfile,
  sendFeeForProfile,
  splitStartHeight,
} from "./fee-policy.ts";
import { burnAddressFor } from "./fees.ts";
import { createWallet } from "./wallet.ts";
import type { WalletFile } from "./wallet.ts";
import { createTransaction } from "./tx.ts";
import { formatCoinAmount, parseCoinAmount } from "./units.ts";

export type FeeWalletKind = "native" | "nightowl" | "evm" | "coin";

export interface FeeWalletRecord extends Partial<WalletFile> {
  version: 1;
  asset: string;
  kind: FeeWalletKind;
  address: string;
  privateKey: string;
  createdAt: string;
  /** ERC-20 contract for an EVM fee wallet; absent for a native asset. */
  token?: string;
  /** Chain coin symbol for a genesis coin fee wallet (kind "coin"). */
  coin?: string;
}

export interface FeeWalletSummary {
  asset: string;
  kind: FeeWalletKind;
  address: string;
  path: string;
  token?: string;
  coin?: string;
}

export interface CreateFeeWalletOptions {
  /** ERC-20 contract to record for an EVM fee wallet. */
  token?: string;
}

export interface BurnOptions {
  rpcUrl: string;
  /** Burn destination override; a blank value falls back to `fees.burnAddresses`. */
  burnAddress?: string;
  /**
   * Native coin network fee; omitted, it follows the chain profile for the
   * target height (the minimum fee from the split start, or the legacy 0.001
   * NIGHTOWL fee before the Entangle fork).
   */
  fee?: string;
  /** EVM ERC-20 contract; omit for the native asset. */
  token?: string;
  /** EVM JSON-RPC endpoint for `burnAllFeeWallets`; defaults to rpcUrl. */
  evmRpcUrl?: string;
  /** Delete the key file after the burn confirms; default true. */
  deleteKey?: boolean;
  waitTimeoutMs?: number;
  pollIntervalMs?: number;
}

export interface BurnResult {
  asset: string;
  address: string;
  amount: string;
  burnAddress: string;
  tx: string;
  keyDeleted: boolean;
}

export interface BurnAllResult {
  asset: string;
  ok: boolean;
  result?: BurnResult;
  error?: string;
  /** True when the asset has no burn address, so there was nothing to do. */
  skipped?: boolean;
  reason?: string;
}

function walletDirectory(config: ChainConfig): string {
  return resolve(config.fees.dir);
}

function walletPath(config: ChainConfig, asset: string): string {
  return resolve(walletDirectory(config), `${asset.toLowerCase()}.json`);
}

export function feeWalletPath(config: ChainConfig, asset: string): string {
  return walletPath(config, asset);
}

/**
 * The burn destination for `asset`: a non-blank override wins, then the
 * configured address. A blank override falls back to config, and a blank
 * configured entry means no burn destination.
 */
function resolvedBurnAddress(config: ChainConfig, asset: string, override?: string): string | null {
  return override?.trim() || burnAddressFor(config.fees, asset);
}

function feeWalletSummary(record: FeeWalletRecord, path: string): FeeWalletSummary {
  return {
    asset: record.asset,
    kind: record.kind,
    address: record.address,
    path,
    ...(record.token === undefined ? {} : { token: record.token }),
    ...(record.coin === undefined ? {} : { coin: record.coin }),
  };
}

/** Replace the key file atomically, keeping its private key out of the output. */
async function writeFeeWalletRecord(path: string, record: FeeWalletRecord): Promise<void> {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

export async function createFeeWallet(
  config: ChainConfig,
  asset: string,
  options: CreateFeeWalletOptions = {},
): Promise<FeeWalletSummary> {
  const normalized = asset.trim().toLowerCase();
  if (!/^[a-z0-9]{1,16}$/.test(normalized)) {
    throw new ChainError(`invalid asset ${JSON.stringify(asset)}`, "bad_asset");
  }
  if (normalized === "btc" || normalized === "aud") {
    throw new ChainError(
      `cannot create a ${normalized.toUpperCase()} fee wallet here; this project has no ${normalized.toUpperCase()} signer`,
      "unsupported_fee_wallet",
    );
  }

  const profile = resolveChainProfile(config);
  const nativeKey = profile.nativeCoin.symbol.toLowerCase();
  const isNative = normalized === nativeKey;
  const token = options.token?.trim();
  if (token !== undefined && token.length === 0) {
    throw new ChainError("fee wallet token must be a non-empty EVM address", "bad_token");
  }
  if (isNative && token !== undefined) {
    throw new ChainError(`${profile.nativeCoin.symbol} fee wallets cannot use an ERC-20 token`, "bad_token");
  }
  const coin = (config.genesis.coins ?? []).find(
    (entry) => entry.symbol.toLowerCase() === normalized,
  );
  if (coin !== undefined && token !== undefined) {
    throw new ChainError(`${coin.symbol} fee wallets cannot use an ERC-20 token`, "bad_token");
  }

  const path = walletPath(config, normalized);
  await mkdir(dirname(path), { recursive: true });

  let record: FeeWalletRecord;
  if (isNative || coin !== undefined) {
    const wallet = createWallet();
    record = {
      ...wallet,
      version: 1,
      asset: normalized,
      kind: coin === undefined ? "native" : "coin",
      ...(coin === undefined ? {} : { coin: coin.symbol }),
    };
  } else {
    const ethers = await import("ethers");
    if (token !== undefined && !ethers.isAddress(token)) {
      throw new ChainError(`fee wallet token ${token} is not an EVM address`, "bad_token");
    }
    const wallet = ethers.Wallet.createRandom();
    record = {
      version: 1,
      asset: normalized,
      kind: "evm",
      address: wallet.address,
      privateKey: wallet.privateKey,
      createdAt: new Date().toISOString(),
      ...(token === undefined ? {} : { token }),
    };
  }

  await writeFeeWalletRecord(path, record);
  return feeWalletSummary(record, path);
}

/**
 * Record or replace the ERC-20 contract on an existing EVM fee wallet. The
 * private key and address are preserved, so this upgrades wallets created
 * before token metadata existed without creating a new wallet.
 */
export async function setFeeWalletToken(
  config: ChainConfig,
  asset: string,
  token: string,
): Promise<FeeWalletSummary> {
  const normalized = asset.trim().toLowerCase();
  if (!/^[a-z0-9]{1,16}$/.test(normalized)) {
    throw new ChainError(`invalid asset ${JSON.stringify(asset)}`, "bad_asset");
  }

  const wallet = await readFeeWallet(config, normalized);
  if (wallet.kind !== "evm") {
    throw new ChainError(
      `fee wallet ${normalized} is not an EVM wallet; only EVM fee wallets can record an ERC-20 token`,
      "bad_token",
    );
  }

  const normalizedToken = token.trim();
  if (normalizedToken.length === 0) {
    throw new ChainError("fee wallet token must be a non-empty EVM address", "bad_token");
  }
  const ethers = await import("ethers");
  if (!ethers.isAddress(normalizedToken)) {
    throw new ChainError(`fee wallet token ${normalizedToken} is not an EVM address`, "bad_token");
  }

  const record: FeeWalletRecord = { ...wallet, asset: normalized, token: normalizedToken };
  const path = walletPath(config, normalized);
  await writeFeeWalletRecord(path, record);
  return feeWalletSummary(record, path);
}

export async function readFeeWallet(
  config: ChainConfig,
  asset: string,
): Promise<FeeWalletRecord> {
  const path = walletPath(config, asset);
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    throw new ChainError(
      `cannot read fee wallet ${path}: ${(error as Error).message}`,
      "fee_wallet_unreadable",
    );
  }

  if (typeof raw !== "object" || raw === null) {
    throw new ChainError(`fee wallet ${path} is not a JSON object`, "fee_wallet_invalid");
  }
  const record = raw as Partial<FeeWalletRecord>;
  if (
    record.kind !== "native" &&
    record.kind !== "nightowl" &&
    record.kind !== "evm" &&
    record.kind !== "coin"
  ) {
    throw new ChainError(`fee wallet ${path} has no valid kind`, "fee_wallet_invalid");
  }
  if (typeof record.privateKey !== "string" || record.privateKey.length === 0) {
    throw new ChainError(`fee wallet ${path} has no privateKey`, "fee_wallet_invalid");
  }
  if (typeof record.address !== "string" || record.address.length === 0) {
    throw new ChainError(`fee wallet ${path} has no address`, "fee_wallet_invalid");
  }
  if (
    record.token !== undefined &&
    (typeof record.token !== "string" || record.token.trim().length === 0)
  ) {
    throw new ChainError(`fee wallet ${path} has no valid token`, "fee_wallet_invalid");
  }
  if (
    record.coin !== undefined &&
    (typeof record.coin !== "string" || record.coin.trim().length === 0)
  ) {
    throw new ChainError(`fee wallet ${path} has no valid coin`, "fee_wallet_invalid");
  }
  return {
    version: 1,
    asset: (record.asset ?? asset).toLowerCase(),
    // Old Entangle records use kind "nightowl"; native is the generic kind.
    kind: record.kind === "nightowl" ? "native" : record.kind,
    address: record.address,
    privateKey: record.privateKey,
    createdAt: record.createdAt ?? new Date().toISOString(),
    ...(record.token === undefined ? {} : { token: record.token }),
    ...(record.coin === undefined ? {} : { coin: record.coin }),
  };
}

export async function listFeeWallets(config: ChainConfig): Promise<FeeWalletSummary[]> {
  const directory = walletDirectory(config);
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new ChainError(
      `cannot list fee wallets in ${directory}: ${(error as Error).message}`,
      "fee_wallet_unreadable",
    );
  }

  const wallets: FeeWalletSummary[] = [];
  for (const name of names.filter((entry) => entry.endsWith(".json")).sort()) {
    const asset = name.slice(0, -".json".length);
    try {
      const wallet = await readFeeWallet(config, asset);
      wallets.push({
        ...feeWalletSummary(wallet, resolve(directory, name)),
      });
    } catch {
      // A stray JSON file is not a fee wallet; ignore it rather than making
      // `fee-wallet list` unusable.
    }
  }
  return wallets;
}

/**
 * Burn one asset's whole spendable balance. A native coin waits for the burn to
 * appear in a block before deleting the key; EVM waits for a successful receipt.
 * A failed or pending burn never deletes the key.
 */
export async function burnFeeWallet(
  config: ChainConfig,
  asset: string,
  options: BurnOptions,
): Promise<BurnResult> {
  const profile = resolveChainProfile(config);
  const wallet = await readFeeWallet(config, asset);
  const burnAddress = resolvedBurnAddress(config, wallet.asset, options.burnAddress);
  if (!burnAddress) {
    throw new ChainError(
      `no burn address for ${wallet.asset}; set fees.burnAddresses.${wallet.asset} or pass --burn-address`,
      "missing_burn_address",
    );
  }
  const nativeKind = wallet.kind === "native" || wallet.kind === "nightowl";
  if (nativeKind && wallet.asset !== profile.nativeCoin.symbol.toLowerCase()) {
    throw new ChainError(
      `fee wallet ${wallet.asset} is not the native ${profile.nativeCoin.symbol} fee wallet for ${profile.chainId}`,
      "unsupported_fee_wallet",
    );
  }
  if (nativeKind && !isValidAddress(burnAddress)) {
    throw new ChainError(
      `burn address ${JSON.stringify(burnAddress)} is not a valid ${profile.nativeCoin.symbol} address`,
      "bad_address",
    );
  }

  if (wallet.kind === "coin") {
    throw new ChainError(
      `burning the ${wallet.asset.toUpperCase()} fee wallet needs a coin transfer; ` +
        `send its balance to ${burnAddress} with wallet send --coin ${wallet.coin ?? wallet.asset.toUpperCase()}`,
      "unsupported_fee_wallet",
    );
  }
  const result = nativeKind
    ? await burnNative(profile, wallet, burnAddress, options)
    : await burnEvm(wallet, burnAddress, {
        ...options,
        token: options.token?.trim() || wallet.token,
      });

  let keyDeleted = false;
  if (options.deleteKey !== false) {
    await unlink(walletPath(config, asset));
    keyDeleted = true;
  }
  return { ...result, keyDeleted };
}

/**
 * Burn every local fee wallet, continuing past an asset that cannot burn. This
 * is the monthly systemd-timer entry point: one failure does not strand the
 * others, and the caller can alert on any `ok: false` row.
 */
export async function burnAllFeeWallets(
  config: ChainConfig,
  options: BurnOptions,
): Promise<BurnAllResult[]> {
  const out: BurnAllResult[] = [];
  // The timer passes --evm-rpc= when CHAIN_FEE_BURN_EVM_RPC is blank; treat that
  // the same as omitting the flag instead of creating an empty RPC URL.
  const evmRpcUrl = options.evmRpcUrl?.trim() || options.rpcUrl;
  for (const wallet of await listFeeWallets(config)) {
    if (wallet.kind === "coin") {
      out.push({
        asset: wallet.asset,
        ok: true,
        skipped: true,
        reason: "chain coin fee wallet burn is not configured",
      });
      continue;
    }
    // An absent or blank burn address is a deployment choice, not a failure:
    // the timer skips the asset, keeps its key, and stays green until an
    // address is configured.
    const burnAddress = resolvedBurnAddress(config, wallet.asset, options.burnAddress);
    if (!burnAddress) {
      out.push({
        asset: wallet.asset,
        ok: true,
        skipped: true,
        reason: "no burn address configured",
      });
      continue;
    }
    try {
      const result = await burnFeeWallet(config, wallet.asset, {
        ...options,
        burnAddress,
        // Each EVM wallet knows its own ERC-20 contract. The per-wallet record
        // wins over a global --token so one asset's contract cannot be used
        // for another.
        token: wallet.token ?? options.token,
        rpcUrl: wallet.kind === "evm" ? evmRpcUrl : options.rpcUrl,
      });
      out.push({ asset: wallet.asset, ok: true, result });
    } catch (error) {
      out.push({ asset: wallet.asset, ok: false, error: errorMessage(error) });
    }
  }
  return out;
}

async function burnNative(
  profile: ChainProfile,
  wallet: FeeWalletRecord,
  burnAddress: string,
  options: BurnOptions,
): Promise<Omit<BurnResult, "keyDeleted">> {
  const base = options.rpcUrl.replace(/\/+$/, "");
  const [account, status] = await Promise.all([
    rpcJson<{ balance: string; nonce: number }>(
      `${base}/api/account/${encodeURIComponent(wallet.address)}`,
    ),
    rpcJson<{ height: number }>(`${base}/api/status`),
  ]);
  const balance = BigInt(account.balance);
  const symbol = profile.nativeCoin.symbol;
  const decimals = profile.nativeCoin.decimals;
  // The burn is a normal transaction, so its default fee has to follow the same
  // rule as `wallet send`: from the fee split start the fee is the whole
  // protocol fee and the legacy 0.001 NIGHTOWL fee would be refused by the
  // minimum, so the default becomes that minimum instead. An explicit --fee
  // below it is named back to the operator. Before the NIGHTOWL fork the burn
  // address is not credited, so burning removes coins from supply. From the
  // split start a block credits every transfer, including the burn address:
  // the burn moves coins there and the fee goes to the native fee wallet.
  // Ember and Tide use that credited rule from block 1.
  const nextHeight = status.height + 1;
  const forkActive = nextHeight >= splitStartHeight(profile);
  const minimumFee = minimumFeeForProfile(profile);
  const fee =
    options.fee === undefined
      ? sendFeeForProfile(profile, nextHeight)
      : parseCoinAmount(options.fee, decimals);
  if (forkActive && fee < minimumFee) {
    throw new ChainError(
      `a version-2 fee of ${formatCoinAmount(fee, decimals)} ${symbol} is below the ` +
        `${formatCoinAmount(minimumFee, decimals)} ${symbol} minimum; ` +
        `pass --fee ${formatCoinAmount(minimumFee, decimals)} or more`,
      "fee_below_minimum",
    );
  }
  const amount = balance - fee;
  if (amount <= 0n) {
    throw new ChainError(
      `${symbol} fee wallet ${wallet.address} has ${formatCoinAmount(balance, decimals)} ${symbol}; it cannot cover the ${formatCoinAmount(fee, decimals)} ${symbol} network fee`,
      "fee_wallet_empty",
    );
  }

  const tx = createTransaction(
    { to: burnAddress, amount, fee, nonce: account.nonce, memo: "fee-wallet monthly burn" },
    wallet.privateKey,
  );
  const accepted = await rpcJson<{ accepted: boolean; hash: string }>(`${base}/api/tx`, {
    method: "POST",
    body: JSON.stringify(tx),
  });
  if (!accepted.accepted) {
    throw new ChainError(`the node did not accept the ${symbol} burn`, "burn_rejected");
  }

  const timeout = options.waitTimeoutMs ?? 120_000;
  const poll = options.pollIntervalMs ?? 1_500;
  const deadline = Date.now() + timeout;
  for (;;) {
    const status = await rpcJson<{ inChain?: boolean }>(`${base}/api/tx/${accepted.hash}`).catch(
      () => null,
    );
    if (status?.inChain) break;
    if (Date.now() >= deadline) {
      throw new ChainError(
        `${symbol} burn ${accepted.hash} is still pending; the key was not deleted`,
        "burn_pending",
      );
    }
    await sleep(poll);
  }

  return {
    asset: wallet.asset,
    address: wallet.address,
    amount: amount.toString(),
    burnAddress,
    tx: accepted.hash,
  };
}

async function burnEvm(
  wallet: FeeWalletRecord,
  burnAddress: string,
  options: BurnOptions,
): Promise<Omit<BurnResult, "keyDeleted">> {
  let ethers: typeof import("ethers");
  try {
    ethers = await import("ethers");
  } catch (error) {
    throw new ChainError(
      `EVM fee-wallet burns need the ethers dependency: run npm install (${(error as Error).message})`,
      "fee_wallet_unavailable",
    );
  }

  if (!ethers.isAddress(burnAddress)) {
    throw new ChainError(`burn address ${burnAddress} is not an EVM address`, "bad_address");
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(wallet.privateKey)) {
    throw new ChainError(`fee wallet ${wallet.address} has an invalid EVM key`, "fee_wallet_invalid");
  }

  const provider = new ethers.JsonRpcProvider(options.rpcUrl);
  try {
    const signer = new ethers.Wallet(wallet.privateKey, provider);

    if (options.token) {
      if (!ethers.isAddress(options.token)) {
        throw new ChainError(`token ${options.token} is not an EVM address`, "bad_address");
      }
      const token = new ethers.Contract(
        options.token,
        [
          "function balanceOf(address) view returns (uint256)",
          "function transfer(address,uint256) returns (bool)",
        ],
        signer,
      );
      const balance = (await token.getFunction("balanceOf")(signer.address)) as bigint;
      if (balance <= 0n) {
        throw new ChainError(`fee wallet ${signer.address} has no token balance`, "fee_wallet_empty");
      }
      const transfer = token.getFunction("transfer");
      const gas = await transfer.estimateGas!(burnAddress, balance);
      const tx = await transfer(burnAddress, balance, {
        gasLimit: (gas * 6n) / 5n,
      });
      const receipt = await tx.wait();
      if (!receipt || receipt.status !== 1) {
        throw new ChainError(`token burn ${tx.hash} reverted`, "burn_failed");
      }
      return {
        asset: wallet.asset,
        address: signer.address,
        amount: balance.toString(),
        burnAddress,
        tx: tx.hash,
      };
    }

    const balance = await provider.getBalance(signer.address);
    const fees = await provider.getFeeData();
    const gasPrice = fees.maxFeePerGas ?? fees.gasPrice;
    if (!gasPrice || gasPrice <= 0n) {
      throw new ChainError("the EVM RPC returned no usable gas price", "rpc_error");
    }
    const gasLimit = 21_000n;
    // Leave a two-gas-limit cushion for a base-fee move between estimate and
    // inclusion; the remainder is burned with the wallet.
    const amount = balance - gasLimit * gasPrice * 2n;
    if (amount <= 0n) {
      throw new ChainError(
        `fee wallet ${signer.address} cannot cover the native burn gas`,
        "fee_wallet_empty",
      );
    }
    const tx = await signer.sendTransaction({
      to: burnAddress,
      value: amount,
      gasLimit,
    });
    const receipt = await tx.wait();
    if (!receipt || receipt.status !== 1) {
      throw new ChainError(`native burn ${tx.hash} reverted`, "burn_failed");
    }
    return {
      asset: wallet.asset,
      address: signer.address,
      amount: amount.toString(),
      burnAddress,
      tx: tx.hash,
    };
  } finally {
    provider.destroy();
  }
}

async function rpcJson<T>(url: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      headers: { accept: "application/json", "content-type": "application/json", ...init?.headers },
    });
  } catch (error) {
    throw new ChainError(`cannot reach the node at ${url}: ${(error as Error).message}`, "rpc_unavailable");
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new ChainError(`the node at ${url} returned non-JSON`, "rpc_error");
  }
  if (!response.ok) {
    const message =
      typeof body === "object" && body !== null && "error" in body
        ? String((body as { error: unknown }).error)
        : `HTTP ${response.status}`;
    throw new ChainError(message, "rpc_error");
  }
  return body as T;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
