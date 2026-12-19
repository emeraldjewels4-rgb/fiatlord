/**
 * Local signer for the Drughub wallet set.
 *
 * Reads public wallet data from `index.csv`. Balance commands never open key
 * files. Callers choose a wallet by its label (`operator-01`, `admin-01`,
 * `user-00001`, `faucet`, and so on); a key file is loaded only when signing
 * or sending, and is checked against its index address first. Private keys
 * stay inside this module: no method or error message returns them.
 */

import { readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3";
import { isValidAddress } from "./crypto.ts";
import { ChainError, errorMessage } from "./errors.ts";
import { chainAddressOfEthAddress, isEthAddress } from "./evm-address.ts";
import { EVM_CHAIN_ID, EVM_GAS_PRICE, TRANSFER_GAS, evmRawHash, signEvmTransaction } from "./evm-tx.ts";
import { jsonObject } from "./fetch.ts";
import { sendFeeAt } from "./nightowl-fork.ts";
import { createTransaction, txHash } from "./tx.ts";
import type { SignedTx } from "./types.ts";
import { formatAmount, parseAmount } from "./units.ts";
import { readWallet } from "./wallet.ts";

const CHAIN_DIR = fileURLToPath(new URL("..", import.meta.url));
const REPO_DIR = resolve(CHAIN_DIR, "..");

/** The Drughub index written by `scripts/generate-drughub-wallets.mjs`. */
export const DEFAULT_DRUGHUB_INDEX = join(CHAIN_DIR, "keys", "generated", "drughub", "index.csv");

const REQUIRED_COLUMNS = [
  "role",
  "label",
  "nightowl_address",
  "nightowl_file",
  "evm_address",
  "evm_file",
  "evm_chain_address",
  "amount_nightowl",
] as const;

type RequiredColumn = (typeof REQUIRED_COLUMNS)[number];

const EVM_KEY_PATTERN = /^0x[0-9a-fA-F]{64}$/;
const HASH_PATTERN = /^0x[0-9a-fA-F]{64}$/;
const QUANTITY_PATTERN = /^0x[0-9a-fA-F]+$/;
const REQUEST_TIMEOUT_MS = 30_000;

/** Public metadata for one indexed wallet. It never includes a key. */
export interface DrughubWalletInfo {
  role: string;
  label: string;
  nightowlAddress: string;
  evmAddress: string;
  evmChainAddress: string;
  amountNightowl: string | null;
}

export interface DrughubSignerOptions {
  /** Default: `chain/keys/generated/drughub/index.csv`. */
  indexPath?: string;
  /** Base directory for the paths in the CSV. Default: the repository root. */
  baseDir?: string;
  /** NIGHTOWL node RPC for `sendNightowl`. Default: `http://127.0.0.1:8545`. */
  rpcUrl?: string;
  /** EVM JSON-RPC for `sendEvm`. Default: `http://127.0.0.1:8546`. */
  evmRpcUrl?: string;
}

export interface DrughubBalance {
  label: string;
  role: string;
  nightowlAddress: string;
  /** chain units (8 decimals), as returned by the node */
  nightowlBalance: string;
  evmChainAddress: string;
  /** chain units (8 decimals), as returned by the node */
  evmChainBalance: string;
}

export interface DrughubBalanceMismatch {
  label: string;
  role: string;
  addressType: "nightowl" | "evmChain";
  address: string;
  /** Expected NIGHTOWL amount from index.csv. */
  expected: string;
  /** Actual NIGHTOWL balance from the node. */
  actual: string;
  expectedUnits: string;
  actualUnits: string;
}

export interface DrughubBalanceCheckResult {
  checked: number;
  skipped: number;
  mismatches: DrughubBalanceMismatch[];
}

export interface NightowlSignInput {
  to: string;
  amount: bigint;
  fee: bigint;
  nonce: number;
  memo?: string;
  timestamp?: number;
}

export interface NightowlSendInput {
  to: string;
  amount: bigint;
  /** Default: the standard send fee for the next block height. */
  fee?: bigint;
  /** Default: the next nonce from the node's account endpoint. */
  nonce?: number;
  memo?: string;
  timestamp?: number;
  rpcUrl?: string;
  expectedChainId?: string;
  /** Build and sign the transfer, but do not broadcast it. */
  dryRun?: boolean;
}

export interface NightowlSendResult {
  label: string;
  role: string;
  from: string;
  to: string;
  amount: string;
  fee: string;
  nonce: number;
  hash: string;
}

export interface EvmSignInput {
  to: string;
  /** wei */
  value: bigint;
  nonce: bigint | number;
  chainId?: bigint | number;
  gasPrice?: bigint;
  gasLimit?: bigint;
}

export interface EvmSendInput {
  to: string;
  /** wei */
  value: bigint;
  nonce?: bigint | number;
  chainId?: bigint | number;
  gasPrice?: bigint;
  gasLimit?: bigint;
  rpcUrl?: string;
  expectedChainId?: string;
  /** Build and sign the transfer, but do not broadcast it. */
  dryRun?: boolean;
}

export interface EvmSendResult {
  label: string;
  role: string;
  from: string;
  to: string;
  value: string;
  nonce: string;
  chainId: string;
  hash: string;
}

interface IndexRow {
  role: string;
  label: string;
  nightowlAddress: string;
  nightowlFile: string;
  evmAddress: string;
  evmFile: string;
  evmChainAddress: string;
  amountNightowl: string;
}

interface WalletRecord {
  info: DrughubWalletInfo;
  row: IndexRow;
}

function parseCsvLine(line: string): string[] {
  const cells: string[] = [];
  let cell = "";
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index]!;
    if (character === '"') {
      if (quoted && line[index + 1] === '"') {
        cell += '"';
        index += 1;
      } else {
        quoted = !quoted;
      }
    } else if (character === "," && !quoted) {
      cells.push(cell);
      cell = "";
    } else {
      cell += character;
    }
  }
  if (quoted) {
    throw new ChainError("Drughub index has an unclosed quote", "drughub_index_invalid");
  }
  cells.push(cell);
  return cells;
}

function parseIndex(text: string): IndexRow[] {
  const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
  const header = lines.shift();
  if (!header) {
    throw new ChainError("Drughub index is empty", "drughub_index_invalid");
  }

  const columns = new Map<string, number>();
  for (const [index, rawName] of parseCsvLine(header).entries()) {
    columns.set((index === 0 ? rawName.replace(/^\uFEFF/, "") : rawName).trim(), index);
  }
  for (const column of REQUIRED_COLUMNS) {
    if (!columns.has(column)) {
      throw new ChainError(`Drughub index is missing column ${column}`, "drughub_index_invalid");
    }
  }

  return lines.map((line, rowIndex) => {
    const cells = parseCsvLine(line);
    const cell = (column: RequiredColumn): string =>
      (cells[columns.get(column)!] ?? "").trim();
    const row: IndexRow = {
      role: cell("role"),
      label: cell("label"),
      nightowlAddress: cell("nightowl_address"),
      nightowlFile: cell("nightowl_file"),
      evmAddress: cell("evm_address"),
      evmFile: cell("evm_file"),
      evmChainAddress: cell("evm_chain_address"),
      amountNightowl: cell("amount_nightowl"),
    };
    if (
      !row.role ||
      !row.label ||
      !row.nightowlAddress ||
      !row.nightowlFile ||
      !row.evmAddress ||
      !row.evmFile ||
      !row.evmChainAddress
    ) {
      throw new ChainError(`Drughub index line ${rowIndex + 2} is incomplete`, "drughub_index_invalid");
    }
    return row;
  });
}

function resolveWalletPath(baseDir: string, file: string): string {
  return isAbsolute(file) ? file : resolve(baseDir, file);
}

function evmAddressFromPrivateKey(privateKey: string): string {
  const bytes = Buffer.from(privateKey.slice(2), "hex");
  const publicKey = secp256k1.getPublicKey(bytes, false).subarray(1);
  const digest = keccak_256(publicKey);
  return `0x${Buffer.from(digest.subarray(digest.length - 20)).toString("hex")}`;
}

function loadEvmKey(path: string, label: string): string {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new ChainError(`cannot read EVM wallet for ${label} at ${path}`, "drughub_wallet_invalid");
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    // Do not repeat parser text: it can contain a fragment of the key file.
    throw new ChainError(
      `cannot read EVM wallet for ${label} at ${path} as JSON`,
      "drughub_wallet_invalid",
    );
  }

  const key = jsonObject(raw)?.privateKey;
  if (typeof key !== "string" || !EVM_KEY_PATTERN.test(key)) {
    throw new ChainError(
      `EVM wallet for ${label} at ${path} has no valid privateKey`,
      "drughub_wallet_invalid",
    );
  }
  return key;
}

function normalizeRpcUrl(value: string, name: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new ChainError(`${name} ${JSON.stringify(value)} is not a URL`, "bad_url");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ChainError(`${name} must be http(s)`, "bad_url");
  }
  return parsed.toString().replace(/\/+$/, "");
}

async function requestJson(
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: init.method ?? "GET",
      headers: { accept: "application/json", ...(init.headers ?? {}) },
      ...(init.body === undefined ? {} : { body: init.body }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    throw new ChainError(`request to ${url} failed: ${errorMessage(error)}`, "rpc_unavailable");
  }

  const text = await response.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new ChainError(`request to ${url} returned non-JSON`, "rpc_error");
  }
  if (!response.ok) {
    const detail = jsonObject(body)?.error;
    throw new ChainError(
      typeof detail === "string" ? detail : `request to ${url} failed with HTTP ${response.status}`,
      "rpc_error",
    );
  }
  return body;
}

async function evmRpcCall(
  url: string,
  method: string,
  params: unknown[],
): Promise<unknown> {
  const body = await requestJson(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const root = jsonObject(body);
  if (!root) {
    throw new ChainError(`EVM RPC answered ${method} with a non-object`, "rpc_error");
  }
  if (root.error !== undefined) {
    const detail = jsonObject(root.error);
    const message =
      typeof detail?.message === "string" ? detail.message : `EVM RPC refused ${method}`;
    throw new ChainError(message, "rpc_error");
  }
  return root.result;
}

async function readBalance(base: string, address: string): Promise<string> {
  const account = jsonObject(
    await requestJson(`${base}/api/account/${encodeURIComponent(address)}`),
  );
  if (!account || typeof account.balance !== "string" || !/^\d+$/.test(account.balance)) {
    throw new ChainError("node returned an invalid account balance response", "rpc_error");
  }
  return account.balance;
}

async function fetchBalances(base: string, info: DrughubWalletInfo): Promise<DrughubBalance> {
  const [nightowlBalance, evmChainBalance] = await Promise.all([
    readBalance(base, info.nightowlAddress),
    readBalance(base, info.evmChainAddress),
  ]);
  return {
    label: info.label,
    role: info.role,
    nightowlAddress: info.nightowlAddress,
    nightowlBalance,
    evmChainAddress: info.evmChainAddress,
    evmChainBalance,
  };
}

function parseQuantity(value: unknown, field: string): bigint {
  if (typeof value !== "string" || !QUANTITY_PATTERN.test(value)) {
    throw new ChainError(`EVM RPC returned an invalid ${field}`, "rpc_error");
  }
  return BigInt(value);
}

/**
 * Public Drughub index data and NIGHTOWL balance checks. Reads only index.csv;
 * it never opens a key file.
 */
export class DrughubBalances {
  readonly indexPath: string;
  protected readonly records: Map<string, WalletRecord>;
  protected readonly rpcUrl: string;
  protected readonly evmRpcUrl: string;

  constructor(
    indexPath: string,
    records: Map<string, WalletRecord>,
    options: DrughubSignerOptions,
  ) {
    this.indexPath = indexPath;
    this.records = records;
    this.rpcUrl = normalizeRpcUrl(options.rpcUrl ?? "http://127.0.0.1:8545", "RPC URL");
    this.evmRpcUrl = normalizeRpcUrl(options.evmRpcUrl ?? "http://127.0.0.1:8546", "EVM RPC URL");
  }

  get size(): number {
    return this.records.size;
  }

  /** Public metadata for every wallet, in index.csv order. */
  list(): DrughubWalletInfo[] {
    return [...this.records.values()].map((entry) => ({ ...entry.info }));
  }

  get(label: string): DrughubWalletInfo {
    return { ...this.requireRecord(label).info };
  }

  /** NIGHTOWL balances of one wallet and its EVM chain address. */
  async balance(label: string, options: { rpcUrl?: string } = {}): Promise<DrughubBalance> {
    const entry = this.requireRecord(label);
    const base = normalizeRpcUrl(options.rpcUrl ?? this.rpcUrl, "RPC URL");
    return fetchBalances(base, entry.info);
  }

  /** NIGHTOWL balances of every indexed wallet and its EVM chain address. */
  async balances(options: { rpcUrl?: string } = {}): Promise<DrughubBalance[]> {
    const base = normalizeRpcUrl(options.rpcUrl ?? this.rpcUrl, "RPC URL");
    const result: DrughubBalance[] = [];
    for (const entry of this.records.values()) {
      result.push(await fetchBalances(base, entry.info));
    }
    return result;
  }

  /** Compare every indexed wallet with the amount_nightowl column. */
  async checkBalances(options: { rpcUrl?: string } = {}): Promise<DrughubBalanceCheckResult> {
    const base = normalizeRpcUrl(options.rpcUrl ?? this.rpcUrl, "RPC URL");
    const mismatches: DrughubBalanceMismatch[] = [];
    let checked = 0;
    let skipped = 0;
    for (const entry of this.records.values()) {
      const info = entry.info;
      if (info.amountNightowl === null) {
        skipped += 1;
        continue;
      }
      const balances = await fetchBalances(base, info);
      checked += 1;
      const expectedUnits = parseAmount(info.amountNightowl);
      const comparisons = [
        ["nightowl", info.nightowlAddress, balances.nightowlBalance],
        ["evmChain", info.evmChainAddress, balances.evmChainBalance],
      ] as const;
      for (const [addressType, address, actualRaw] of comparisons) {
        const actualUnits = BigInt(actualRaw);
        if (actualUnits !== expectedUnits) {
          mismatches.push({
            label: info.label,
            role: info.role,
            addressType,
            address,
            expected: info.amountNightowl,
            actual: formatAmount(actualUnits),
            expectedUnits: expectedUnits.toString(),
            actualUnits: actualUnits.toString(),
          });
        }
      }
    }
    return { checked, skipped, mismatches };
  }

  protected requireRecord(label: string): WalletRecord {
    const entry = this.records.get(label);
    if (!entry) {
      throw new ChainError(
        `unknown Drughub wallet label ${JSON.stringify(label)}`,
        "wallet_not_found",
      );
    }
    return entry;
  }
}

/**
 * Holds the Drughub index and loads a wallet's key only when signing or sending.
 * All lookups and results expose public addresses only.
 */
export class DrughubSigner extends DrughubBalances {
  readonly #baseDir: string;
  readonly #nightowlKeys = new Map<string, string>();
  readonly #evmKeys = new Map<string, string>();

  constructor(
    indexPath: string,
    records: Map<string, WalletRecord>,
    baseDir: string,
    options: DrughubSignerOptions,
  ) {
    super(indexPath, records, options);
    this.#baseDir = baseDir;
  }

  #nightowlKey(label: string): string {
    const cached = this.#nightowlKeys.get(label);
    if (cached !== undefined) return cached;
    const { info, row } = this.requireRecord(label);
    let nightowl;
    try {
      nightowl = readWallet(resolveWalletPath(this.#baseDir, row.nightowlFile));
    } catch (error) {
      throw new ChainError(
        `Drughub wallet ${info.label} cannot load its NIGHTOWL key: ${errorMessage(error)}`,
        "drughub_wallet_invalid",
      );
    }
    if (nightowl.address !== info.nightowlAddress) {
      throw new ChainError(
        `Drughub wallet ${info.label} NIGHTOWL address does not match its key`,
        "drughub_wallet_invalid",
      );
    }
    this.#nightowlKeys.set(label, nightowl.privateKey);
    return nightowl.privateKey;
  }

  #evmKey(label: string): string {
    const cached = this.#evmKeys.get(label);
    if (cached !== undefined) return cached;
    const { info, row } = this.requireRecord(label);
    const evmKey = loadEvmKey(resolveWalletPath(this.#baseDir, row.evmFile), info.label);
    let evmAddress: string;
    try {
      evmAddress = evmAddressFromPrivateKey(evmKey);
    } catch {
      throw new ChainError(
        `Drughub wallet ${info.label} has an unusable EVM key`,
        "drughub_wallet_invalid",
      );
    }
    if (evmAddress !== info.evmAddress.toLowerCase()) {
      throw new ChainError(
        `Drughub wallet ${info.label} EVM address does not match its key`,
        "drughub_wallet_invalid",
      );
    }
    this.#evmKeys.set(label, evmKey);
    return evmKey;
  }

  signNightowl(label: string, input: NightowlSignInput): SignedTx {
    const key = this.#nightowlKey(label);
    return createTransaction(
      {
        to: input.to,
        amount: input.amount,
        fee: input.fee,
        nonce: input.nonce,
        ...(input.memo === undefined ? {} : { memo: input.memo }),
        ...(input.timestamp === undefined ? {} : { timestamp: input.timestamp }),
      },
      key,
    );
  }

  async sendNightowl(label: string, input: NightowlSendInput): Promise<NightowlSendResult> {
    const entry = this.requireRecord(label);
    const base = normalizeRpcUrl(input.rpcUrl ?? this.rpcUrl, "RPC URL");
    const [accountBody, statusBody] = await Promise.all([
      requestJson(`${base}/api/account/${encodeURIComponent(entry.info.nightowlAddress)}`),
      requestJson(`${base}/api/status`),
    ]);
    const account = jsonObject(accountBody);
    const status = jsonObject(statusBody);
    if (
      !account ||
      typeof account.nonce !== "number" ||
      !Number.isInteger(account.nonce) ||
      account.nonce < 0 ||
      typeof status?.height !== "number" ||
      !Number.isInteger(status.height) ||
      status.height < 0 ||
      typeof status.chainId !== "string" ||
      status.chainId.length === 0
    ) {
      throw new ChainError("node returned an invalid account or status response", "rpc_error");
    }
    if (input.expectedChainId !== undefined && status.chainId !== input.expectedChainId) {
      throw new ChainError(
        `node chain ID ${status.chainId} does not match expected ${input.expectedChainId}`,
        "chain_id_mismatch",
      );
    }

    const nonce = input.nonce ?? account.nonce;
    const fee = input.fee ?? sendFeeAt(status.height + 1);
    const tx = this.signNightowl(label, {
      to: input.to,
      amount: input.amount,
      fee,
      nonce,
      ...(input.memo === undefined ? {} : { memo: input.memo }),
      ...(input.timestamp === undefined ? {} : { timestamp: input.timestamp }),
    });
    if (input.dryRun) {
      return {
        label,
        role: entry.info.role,
        from: entry.info.nightowlAddress,
        to: input.to,
        amount: input.amount.toString(),
        fee: fee.toString(),
        nonce,
        hash: txHash(tx),
      };
    }
    const accepted = jsonObject(
      await requestJson(`${base}/api/tx`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(tx),
      }),
    );
    if (!accepted || accepted.accepted !== true || typeof accepted.hash !== "string") {
      throw new ChainError("node did not accept the NIGHTOWL transfer", "tx_rejected");
    }

    return {
      label,
      role: entry.info.role,
      from: entry.info.nightowlAddress,
      to: input.to,
      amount: input.amount.toString(),
      fee: fee.toString(),
      nonce,
      hash: accepted.hash,
    };
  }

  signEvm(label: string, input: EvmSignInput): string {
    const key = this.#evmKey(label);
    return signEvmTransaction(
      {
        type: "legacy",
        chainId: BigInt(input.chainId ?? EVM_CHAIN_ID),
        nonce: BigInt(input.nonce),
        to: input.to,
        value: input.value,
        gasLimit: input.gasLimit ?? TRANSFER_GAS,
        gasPrice: input.gasPrice ?? EVM_GAS_PRICE,
      },
      key.slice(2),
    );
  }

  async sendEvm(label: string, input: EvmSendInput): Promise<EvmSendResult> {
    const entry = this.requireRecord(label);
    const url = normalizeRpcUrl(input.rpcUrl ?? this.evmRpcUrl, "EVM RPC URL");
    const nodeChainId = parseQuantity(await evmRpcCall(url, "eth_chainId", []), "chain id");
    if (input.expectedChainId !== undefined) {
      const expected = input.expectedChainId.trim();
      if (!/^\d+$/.test(expected)) {
        throw new ChainError("EVM expected chain ID must be a non-negative integer", "bad_flag");
      }
      if (nodeChainId !== BigInt(expected)) {
        throw new ChainError(
          `node EVM chain ID ${nodeChainId} does not match expected ${expected}`,
          "chain_id_mismatch",
        );
      }
    }
    const chainId = input.chainId === undefined ? nodeChainId : BigInt(input.chainId);
    const nonce =
      input.nonce === undefined
        ? parseQuantity(
            await evmRpcCall(url, "eth_getTransactionCount", [entry.info.evmAddress, "pending"]),
            "nonce",
          )
        : BigInt(input.nonce);
    const gasPrice =
      input.gasPrice ?? parseQuantity(await evmRpcCall(url, "eth_gasPrice", []), "gas price");

    const raw = this.signEvm(label, {
      to: input.to,
      value: input.value,
      nonce,
      chainId,
      gasPrice,
      ...(input.gasLimit === undefined ? {} : { gasLimit: input.gasLimit }),
    });
    if (input.dryRun) {
      return {
        label,
        role: entry.info.role,
        from: entry.info.evmAddress,
        to: input.to,
        value: input.value.toString(),
        nonce: nonce.toString(),
        chainId: chainId.toString(),
        hash: evmRawHash(raw),
      };
    }
    const hash = await evmRpcCall(url, "eth_sendRawTransaction", [raw]);
    if (typeof hash !== "string" || !HASH_PATTERN.test(hash)) {
      throw new ChainError("EVM RPC returned an invalid transaction hash", "rpc_error");
    }

    return {
      label,
      role: entry.info.role,
      from: entry.info.evmAddress,
      to: input.to,
      value: input.value.toString(),
      nonce: nonce.toString(),
      chainId: chainId.toString(),
      hash,
    };
  }
}

interface DrughubIndexData {
  indexPath: string;
  baseDir: string;
  records: Map<string, WalletRecord>;
}

/** Reads index.csv and checks only its public addresses. No key file is opened. */
function readDrughubIndex(options: DrughubSignerOptions): DrughubIndexData {
  const indexPath = resolve(options.indexPath ?? DEFAULT_DRUGHUB_INDEX);
  const baseDir = resolve(options.baseDir ?? REPO_DIR);

  let text: string;
  try {
    text = readFileSync(indexPath, "utf8");
  } catch {
    throw new ChainError(`cannot read Drughub index ${indexPath}`, "drughub_index_invalid");
  }

  const rows = parseIndex(text);
  if (rows.length === 0) {
    throw new ChainError(`Drughub index ${indexPath} has no wallet rows`, "drughub_index_invalid");
  }

  const records = new Map<string, WalletRecord>();
  for (const row of rows) {
    if (records.has(row.label)) {
      throw new ChainError(
        `duplicate Drughub wallet label ${JSON.stringify(row.label)}`,
        "drughub_index_invalid",
      );
    }
    if (!isValidAddress(row.nightowlAddress)) {
      throw new ChainError(
        `Drughub wallet ${row.label} NIGHTOWL address is not valid`,
        "drughub_wallet_invalid",
      );
    }
    if (!isEthAddress(row.evmAddress)) {
      throw new ChainError(
        `Drughub wallet ${row.label} EVM address is not valid`,
        "drughub_wallet_invalid",
      );
    }
    const evmChainAddress = chainAddressOfEthAddress(row.evmAddress);
    if (evmChainAddress !== row.evmChainAddress) {
      throw new ChainError(
        `Drughub wallet ${row.label} EVM chain address does not match its EVM address`,
        "drughub_wallet_invalid",
      );
    }
    records.set(row.label, {
      row,
      info: {
        role: row.role,
        label: row.label,
        nightowlAddress: row.nightowlAddress,
        evmAddress: row.evmAddress,
        evmChainAddress,
        amountNightowl: row.amountNightowl.length === 0 ? null : row.amountNightowl,
      },
    });
  }
  return { indexPath, baseDir, records };
}

export type DrughubBalancesOptions = Pick<DrughubSignerOptions, "indexPath" | "rpcUrl">;

/** Loads public addresses from index.csv for balance checks. Never reads keys. */
export function loadDrughubBalances(options: DrughubBalancesOptions = {}): DrughubBalances {
  const { indexPath, records } = readDrughubIndex(options);
  return new DrughubBalances(indexPath, records, options);
}

/** Loads the public index; keys are read only when a sign or send runs. */
export function loadDrughubSigner(options: DrughubSignerOptions = {}): DrughubSigner {
  const { indexPath, baseDir, records } = readDrughubIndex(options);
  return new DrughubSigner(indexPath, records, baseDir, options);
}
