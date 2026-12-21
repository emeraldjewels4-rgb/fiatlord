/**
 * Read-only Bitcoin Core `blk*.dat` scanner.
 *
 * Bitcoin Core stores raw blocks in `<datadir>/blocks/blkNNNNN.dat` as:
 *
 *   <4-byte network magic><4-byte little-endian block size><raw block>
 *
 * This module reads those files without touching Bitcoin Core's databases,
 * wallets or indexes. It parses only the serialized block header and enough of
 * each transaction to compute its txid and boundary, including SegWit witness
 * data. Nothing is signed, broadcast or written.
 */

import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { bytesToHex, sha256 } from "./crypto.ts";
import { ChainError } from "./errors.ts";

const BLOCK_MAGICS = new Set([
  "f9beb4d9", // mainnet
  "0b110907", // testnet3
  "1c163f28", // testnet4
  "fabfb5da", // regtest
  "0a03cf40", // signet
]);
const MAX_BLOCK_BYTES = 4_000_000;
const MAX_ITEMS = 1_000_000;
const MAX_LIMIT = 1_000_000;
export const DEFAULT_BLK_LIMIT = 100;

export interface ScannedBlock {
  /** Basename of the blk*.dat file. */
  file: string;
  /** Byte offset of the raw block, after the magic and size. */
  offset: number;
  /** Serialized block size from the record. */
  size: number;
  /** Display-order block hash. */
  hash: string;
  version: number;
  previousHash: string;
  merkleRoot: string;
  /** Header timestamp in Unix seconds. */
  time: number;
  /** Compact target as eight hex digits. */
  bits: string;
  nonce: number;
  transactionIds: string[];
}

export interface ScannedTransaction {
  txid: string;
  blockHash: string;
  file: string;
  blockOffset: number;
  /** Byte offset of the transaction inside the file. */
  offset: number;
  /** Serialized transaction size, including witness data when present. */
  size: number;
}

interface ParsedTransaction {
  txid: string;
  offset: number;
  size: number;
  next: number;
}

interface ParsedBlock {
  file: string;
  offset: number;
  size: number;
  hash: string;
  version: number;
  previousHash: string;
  merkleRoot: string;
  time: number;
  bits: string;
  nonce: number;
  transactions: ParsedTransaction[];
}

interface BlkFile {
  name: string;
  path: string;
}

/** Yield every block in `<datadir>/blocks/blk*.dat`, in file and record order. */
export async function* scanBlkBlocks(datadir: string): AsyncGenerator<ScannedBlock> {
  for await (const block of scanParsedBlocks(datadir)) {
    yield {
      file: block.file,
      offset: block.offset,
      size: block.size,
      hash: block.hash,
      version: block.version,
      previousHash: block.previousHash,
      merkleRoot: block.merkleRoot,
      time: block.time,
      bits: block.bits,
      nonce: block.nonce,
      transactionIds: block.transactions.map((transaction) => transaction.txid),
    };
  }
}

/** Yield every transaction in `<datadir>/blocks/blk*.dat`, in block order. */
export async function* scanBlkTransactions(datadir: string): AsyncGenerator<ScannedTransaction> {
  for await (const block of scanParsedBlocks(datadir)) {
    for (const transaction of block.transactions) {
      yield {
        txid: transaction.txid,
        blockHash: block.hash,
        file: block.file,
        blockOffset: block.offset,
        offset: transaction.offset,
        size: transaction.size,
      };
    }
  }
}

export async function listBlkBlocks(
  datadir: string,
  limit = DEFAULT_BLK_LIMIT,
): Promise<ScannedBlock[]> {
  return collect(scanBlkBlocks(datadir), limit);
}

export async function listBlkTransactions(
  datadir: string,
  limit = DEFAULT_BLK_LIMIT,
): Promise<ScannedTransaction[]> {
  return collect(scanBlkTransactions(datadir), limit);
}

async function collect<T>(source: AsyncGenerator<T>, limit: number): Promise<T[]> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw new ChainError(
      `blk scan limit must be an integer from 1 to ${MAX_LIMIT}`,
      "bad_request",
    );
  }
  const out: T[] = [];
  for await (const item of source) {
    out.push(item);
    if (out.length >= limit) break;
  }
  return out;
}

async function* scanParsedBlocks(datadir: string): AsyncGenerator<ParsedBlock> {
  for (const file of await blkFiles(datadir)) {
    const data = await readFile(file.path);
    let offset = 0;
    while (offset < data.length) {
      // Bitcoin Core preallocates blk files and leaves the unused tail as zero.
      if (data.length - offset < 8) {
        if (allZero(data.subarray(offset))) break;
        fail(file.name, offset, "truncated block record");
      }
      if (allZero(data.subarray(offset, offset + 4))) break;

      const magic = data.subarray(offset, offset + 4).toString("hex");
      if (!BLOCK_MAGICS.has(magic)) {
        fail(file.name, offset, `unknown block magic ${magic}`);
      }
      const size = data.readUInt32LE(offset + 4);
      if (size < 81) fail(file.name, offset, `invalid block size ${size}`);
      if (size > MAX_BLOCK_BYTES) {
        fail(file.name, offset, `block size ${size} exceeds ${MAX_BLOCK_BYTES}`);
      }
      const start = offset + 8;
      if (start + size > data.length) {
        fail(file.name, offset, `block size ${size} exceeds the file`);
      }

      yield parseBlock(data, start, size, file.name);
      offset = start + size;
    }
  }
}

async function blkFiles(datadir: string): Promise<BlkFile[]> {
  const blocksDir = join(resolve(datadir), "blocks");
  let entries;
  try {
    entries = await readdir(blocksDir, { withFileTypes: true });
  } catch (error) {
    throw new ChainError(
      `cannot read Bitcoin blocks directory ${blocksDir}: ${(error as Error).message}`,
      "blk_datadir_missing",
    );
  }

  return entries
    .filter((entry) => entry.isFile() && /^blk\d+\.dat$/.test(entry.name))
    .map((entry) => ({
      name: entry.name,
      path: join(blocksDir, entry.name),
      index: Number(/^blk(\d+)\.dat$/.exec(entry.name)![1]),
    }))
    .sort((left, right) => left.index - right.index)
    .map(({ name, path }) => ({ name, path }));
}

function parseBlock(data: Buffer, offset: number, size: number, file: string): ParsedBlock {
  const end = offset + size;
  requireRange(data, offset, 80, end, file, "block header");
  const header = data.subarray(offset, offset + 80);
  const transactionCount = readCompactSize(data, offset + 80, end, file, "transaction count");
  if (transactionCount.value > MAX_ITEMS) {
    fail(file, offset, `block has too many transactions (${transactionCount.value})`);
  }

  const transactions: ParsedTransaction[] = [];
  let cursor = transactionCount.next;
  for (let index = 0; index < transactionCount.value; index += 1) {
    const transaction = parseTransaction(data, cursor, end, file);
    transactions.push(transaction);
    cursor = transaction.next;
  }
  if (cursor !== end) {
    fail(file, offset, `block size does not match its transactions (${cursor - offset}/${size})`);
  }

  return {
    file,
    offset,
    size,
    hash: displayHash(header),
    version: header.readInt32LE(0),
    previousHash: displayField(header, 4),
    merkleRoot: displayField(header, 36),
    time: header.readUInt32LE(68),
    bits: header.readUInt32LE(72).toString(16).padStart(8, "0"),
    nonce: header.readUInt32LE(76),
    transactions,
  };
}

function parseTransaction(
  data: Buffer,
  offset: number,
  limit: number,
  file: string,
): ParsedTransaction {
  const versionStart = offset;
  requireRange(data, versionStart, 4, limit, file, "transaction version");
  let cursor = versionStart + 4;

  const hasWitness =
    cursor + 1 < limit && data[cursor] === 0x00 && data[cursor + 1] !== 0x00;
  if (hasWitness) cursor += 2;
  const bodyStart = cursor;

  const inputCount = readCompactSize(data, cursor, limit, file, "input count");
  cursor = inputCount.next;
  if (inputCount.value > MAX_ITEMS) fail(file, offset, "transaction has too many inputs");
  for (let index = 0; index < inputCount.value; index += 1) {
    requireRange(data, cursor, 36, limit, file, "transaction input outpoint");
    cursor += 36;
    cursor = skipVarBytes(data, cursor, limit, file, "input script");
    requireRange(data, cursor, 4, limit, file, "transaction input sequence");
    cursor += 4;
  }

  const outputCount = readCompactSize(data, cursor, limit, file, "output count");
  cursor = outputCount.next;
  if (outputCount.value > MAX_ITEMS) fail(file, offset, "transaction has too many outputs");
  for (let index = 0; index < outputCount.value; index += 1) {
    requireRange(data, cursor, 8, limit, file, "transaction output value");
    cursor += 8;
    cursor = skipVarBytes(data, cursor, limit, file, "output script");
  }

  const outputsEnd = cursor;
  if (hasWitness) {
    for (let index = 0; index < inputCount.value; index += 1) {
      const itemCount = readCompactSize(data, cursor, limit, file, "witness item count");
      cursor = itemCount.next;
      if (itemCount.value > MAX_ITEMS) fail(file, offset, "witness has too many items");
      for (let item = 0; item < itemCount.value; item += 1) {
        cursor = skipVarBytes(data, cursor, limit, file, "witness item");
      }
    }
  }

  const lockTimeStart = cursor;
  requireRange(data, lockTimeStart, 4, limit, file, "transaction locktime");
  cursor += 4;
  const end = cursor;
  const unsigned = Buffer.concat([
    data.subarray(versionStart, versionStart + 4),
    data.subarray(bodyStart, outputsEnd),
    data.subarray(lockTimeStart, end),
  ]);
  return {
    txid: displayHash(unsigned),
    offset,
    size: end - offset,
    next: end,
  };
}

function readCompactSize(
  data: Buffer,
  offset: number,
  limit: number,
  file: string,
  label: string,
): { value: number; next: number } {
  requireRange(data, offset, 1, limit, file, label);
  const first = data[offset]!;
  if (first < 0xfd) return { value: first, next: offset + 1 };
  if (first === 0xfd) {
    requireRange(data, offset + 1, 2, limit, file, label);
    return { value: data.readUInt16LE(offset + 1), next: offset + 3 };
  }
  if (first === 0xfe) {
    requireRange(data, offset + 1, 4, limit, file, label);
    return { value: data.readUInt32LE(offset + 1), next: offset + 5 };
  }

  requireRange(data, offset + 1, 8, limit, file, label);
  const value = data.readBigUInt64LE(offset + 1);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    fail(file, offset, `${label} is too large`);
  }
  return { value: Number(value), next: offset + 9 };
}

function skipVarBytes(
  data: Buffer,
  offset: number,
  limit: number,
  file: string,
  label: string,
): number {
  const length = readCompactSize(data, offset, limit, file, label);
  requireRange(data, length.next, length.value, limit, file, label);
  return length.next + length.value;
}

function requireRange(
  data: Buffer,
  offset: number,
  length: number,
  limit: number,
  file: string,
  label: string,
): void {
  if (offset < 0 || length < 0 || offset > limit || offset + length > limit) {
    fail(file, offset, `truncated ${label}`);
  }
}

function displayField(header: Buffer, offset: number): string {
  return bytesToHex(header.subarray(offset, offset + 32).reverse());
}

function displayHash(value: Uint8Array): string {
  return bytesToHex(sha256(sha256(value)).reverse());
}

function allZero(value: Uint8Array): boolean {
  return value.every((byte) => byte === 0);
}

function fail(file: string, offset: number, message: string): never {
  throw new ChainError(`${file} at byte ${offset}: ${message}`, "blk_bad_data");
}
