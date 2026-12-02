/**
 * Per-asset fee wallets and the monthly burn.
 *
 * A fee wallet is an ordinary key file plus `asset` and `kind` metadata. LVR
 * wallets use the chain's ed25519 format; EVM wallets use an ethers key. The
 * monthly burn sends the whole balance to the configured burn address and,
 * after the transfer confirms, deletes the local key file.
 *
 * BTC and AUD are deliberately not signable here: this project has no Bitcoin
 * transaction signer and no custody of fiat. Their fee addresses can still be
 * configured for disclosure, but burning them requires the operator's own
 * wallet.
 */

import { mkdir, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { ChainConfig } from "./config.ts";
import { ChainError, errorMessage } from "./errors.ts";
import { createWallet } from "./wallet.ts";
import type { WalletFile } from "./wallet.ts";
import { createTransaction } from "./tx.ts";
import { formatAmount, parseAmount } from "./units.ts";

export type FeeWalletKind = "lvr" | "evm";

export interface FeeWalletRecord extends Partial<WalletFile> {
  version: 1;
  asset: string;
  kind: FeeWalletKind;
  address: string;
  privateKey: string;
  createdAt: string;
}

export interface FeeWalletSummary {
  asset: string;
  kind: FeeWalletKind;
  address: string;
  path: string;
}

export interface BurnOptions {
  rpcUrl: string;
  burnAddress?: string;
  /** LVR network fee; default 0.001 LVR. */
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

export async function createFeeWallet(
  config: ChainConfig,
  asset: string,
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

  const path = walletPath(config, normalized);
  await mkdir(dirname(path), { recursive: true });

  let record: FeeWalletRecord;
  if (normalized === "lvr") {
    const wallet = createWallet();
    record = {
      ...wallet,
      version: 1,
      asset: normalized,
      kind: "lvr",
    };
  } else {
    const ethers = await import("ethers");
    const wallet = ethers.Wallet.createRandom();
    record = {
      version: 1,
      asset: normalized,
      kind: "evm",
      address: wallet.address,
      privateKey: wallet.privateKey,
      createdAt: new Date().toISOString(),
    };
  }

  await writeFile(path, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  return { asset: normalized, kind: record.kind, address: record.address, path };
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
  if (record.kind !== "lvr" && record.kind !== "evm") {
    throw new ChainError(`fee wallet ${path} has no valid kind`, "fee_wallet_invalid");
  }
  if (typeof record.privateKey !== "string" || record.privateKey.length === 0) {
    throw new ChainError(`fee wallet ${path} has no privateKey`, "fee_wallet_invalid");
  }
  if (typeof record.address !== "string" || record.address.length === 0) {
    throw new ChainError(`fee wallet ${path} has no address`, "fee_wallet_invalid");
  }
  return {
    version: 1,
    asset: (record.asset ?? asset).toLowerCase(),
    kind: record.kind,
    address: record.address,
    privateKey: record.privateKey,
    createdAt: record.createdAt ?? new Date().toISOString(),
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
        asset: wallet.asset,
        kind: wallet.kind,
        address: wallet.address,
        path: resolve(directory, name),
      });
    } catch {
      // A stray JSON file is not a fee wallet; ignore it rather than making
      // `fee-wallet list` unusable.
    }
  }
  return wallets;
}

/**
 * Burn one asset's whole spendable balance. LVR waits for the burn to appear in
 * a block before deleting the key; EVM waits for a successful receipt. A failed
 * or pending burn never deletes the key.
 */
export async function burnFeeWallet(
  config: ChainConfig,
  asset: string,
  options: BurnOptions,
): Promise<BurnResult> {
  const wallet = await readFeeWallet(config, asset);
  const burnAddress = options.burnAddress ?? config.fees.burnAddresses[wallet.asset];
  if (!burnAddress) {
    throw new ChainError(
      `no burn address for ${wallet.asset}; set fees.burnAddresses.${wallet.asset} or pass --burn-address`,
      "missing_burn_address",
    );
  }

  const result =
    wallet.kind === "lvr"
      ? await burnLvr(wallet, burnAddress, options)
      : await burnEvm(wallet, burnAddress, options);

  let keyDeleted = false;
  if (options.deleteKey !== false) {
    await unlink(walletPath(config, asset));
    keyDeleted = true;
  }
  return { ...result, keyDeleted };
}

/**
 * Burn every local fee wallet, continuing past an asset that cannot burn. This
 * is the monthly cron entry point: one failure does not strand the others, and
 * the caller can alert on any `ok: false` row.
 */
export async function burnAllFeeWallets(
  config: ChainConfig,
  options: BurnOptions,
): Promise<BurnAllResult[]> {
  const out: BurnAllResult[] = [];
  for (const wallet of await listFeeWallets(config)) {
    try {
      const result = await burnFeeWallet(config, wallet.asset, {
        ...options,
        rpcUrl:
          wallet.kind === "evm" ? (options.evmRpcUrl ?? options.rpcUrl) : options.rpcUrl,
      });
      out.push({ asset: wallet.asset, ok: true, result });
    } catch (error) {
      out.push({ asset: wallet.asset, ok: false, error: errorMessage(error) });
    }
  }
  return out;
}

async function burnLvr(
  wallet: FeeWalletRecord,
  burnAddress: string,
  options: BurnOptions,
): Promise<Omit<BurnResult, "keyDeleted">> {
  const base = options.rpcUrl.replace(/\/+$/, "");
  const account = await rpcJson<{ balance: string; nonce: number }>(
    `${base}/api/account/${encodeURIComponent(wallet.address)}`,
  );
  const balance = BigInt(account.balance);
  const fee = parseAmount(options.fee ?? "0.001");
  const amount = balance - fee;
  if (amount <= 0n) {
    throw new ChainError(
      `LVR fee wallet ${wallet.address} has ${formatAmount(balance)} LVR; it cannot cover the ${formatAmount(fee)} LVR network fee`,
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
    throw new ChainError("the node did not accept the LVR burn", "burn_rejected");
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
        `LVR burn ${accepted.hash} is still pending; the key was not deleted`,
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
