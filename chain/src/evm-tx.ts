/**
 * EVM transaction decoding and signing.
 *
 * This is the first part of the send path. It turns the raw bytes a wallet
 * such as MetaMask sends into the fields this chain needs, and it recovers the
 * sender with secp256k1. It does not touch the mempool, the state or the node:
 * accept and execute come in a later step.
 *
 * Two transaction forms are read:
 *   - legacy (type 0) with EIP-155 replay protection
 *   - EIP-1559 (type 2) with a max fee and a priority fee
 *
 * A transfer only: no contract creation, no call data, no access list, no
 * type 1 and no blob form. Amounts are wei here; the chain stores 8-decimal
 * units, so wei must divide by 10^10 with no remainder.
 */

import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3";
import { ChainError } from "./errors.ts";
import { NATIVE_SYMBOL } from "./types.ts";
import {
  chainAddressOfEthAddress,
  isEthAddress,
  unitsToWei,
  WEI_PER_UNIT,
} from "./evm-address.ts";

/** The approval in docs/evm-rpc-spec.md, pin 1. */
export const EVM_CHAIN_ID = 7712n;
/** 21,000 gas pays the base cost of a transfer. */
export const TRANSFER_GAS = 21_000n;
/** Pin 3: the gas price the node reports. */
export const EVM_GAS_PRICE = 32_000_000_000_000n;
/**
 * Pin 2: the height where EVM transfers may start, and where header version 3
 * will begin.
 *
 * This constant is a gate for the EVM send path only. Block validation still
 * accepts versions 1 and 2, and the miner still writes version 2, so no block
 * can carry an EVM transfer yet. The version-3 block rule belongs to the
 * execution step and is not built.
 */
export const EVM_FORK_HEIGHT = 345_600;
/** The smallest transfer fee the protocol accepts: 0.66 native coin, in chain units. */
export const MIN_TRANSFER_FEE_UNITS = 66_000_000n;

/** A height a test has pinned in place of the approved fork height, or null. */
let forkHeightOverride: number | null = null;

/**
 * The EVM gate height in force. Production always gets `EVM_FORK_HEIGHT`.
 * It guards `eth_sendRawTransaction`; it does not change block validation or
 * the version the miner writes.
 */
export function evmForkHeight(): number {
  return forkHeightOverride ?? EVM_FORK_HEIGHT;
}

/** Test seam: lower the fork height for this process. Pass null to restore it. */
export function setEvmForkHeightForTests(height: number | null): void {
  if (height !== null && (!Number.isInteger(height) || height < 0)) {
    throw new ChainError(
      `a test fork height must be a non-negative integer, got ${height}`,
      "bad_fork_height",
    );
  }
  forkHeightOverride = height;
}

const SECP256K1_N = secp256k1.CURVE.n;
const HALF_N = SECP256K1_N >> 1n;
const HEX_PATTERN = /^[0-9a-f]*$/i;
const PRIVATE_KEY_PATTERN = /^[0-9a-f]{64}$/i;

export type EvmTxType = "legacy" | "eip1559";

export interface EvmTransactionInput {
  type: EvmTxType;
  chainId: bigint;
  nonce: bigint;
  /** 0x address of the recipient; 20 bytes, never empty */
  to: string;
  /** wei */
  value: bigint;
  gasLimit: bigint;
  /** legacy only */
  gasPrice?: bigint;
  /** eip1559 only */
  maxFeePerGas?: bigint;
  /** eip1559 only */
  maxPriorityFeePerGas?: bigint;
}

export interface DecodedEvmTransaction {
  /** keccak-256 of the raw bytes, as 0x… */
  hash: string;
  type: EvmTxType;
  chainId: bigint;
  nonce: bigint;
  to: string;
  /** wei */
  value: bigint;
  gasLimit: bigint;
  /** legacy gasPrice, or the max fee of an EIP-1559 transaction */
  gasPrice: bigint;
  maxPriorityFeePerGas: bigint;
  /** the sender, recovered from the signature, as 0x… */
  from: string;
  /** the same sender as a chain account */
  fromChainAddress: string;
  raw: Uint8Array;
  signature: { r: bigint; s: bigint; yParity: number };
}

// ---------------------------------------------------------------------------
// RLP

type RlpItem = Uint8Array | RlpItem[];

function encodeLength(length: number, offset: number): Uint8Array {
  if (length <= 55) return new Uint8Array([offset + length]);
  const lengthBytes = bigIntToBytes(BigInt(length));
  return new Uint8Array([offset + 55 + lengthBytes.length, ...lengthBytes]);
}

export function rlpEncode(item: RlpItem): Uint8Array {
  if (item instanceof Uint8Array) {
    if (item.length === 1 && item[0]! < 0x80) return item;
    return concatBytes(encodeLength(item.length, 0x80), item);
  }
  const body = concatBytes(...item.map(rlpEncode));
  return concatBytes(encodeLength(body.length, 0xc0), body);
}

function rlpDecode(bytes: Uint8Array, offset = 0): { item: RlpItem; next: number } {
  if (offset >= bytes.length) throw badRlp("unexpected end of input");
  const prefix = bytes[offset]!;

  if (prefix < 0x80) return { item: bytes.subarray(offset, offset + 1), next: offset + 1 };

  if (prefix <= 0xb7) {
    const length = prefix - 0x80;
    const start = offset + 1;
    const end = start + length;
    if (end > bytes.length) throw badRlp("short string runs past the end");
    if (length === 1 && bytes[start]! < 0x80) throw badRlp("single byte is not canonical");
    return { item: bytes.subarray(start, end), next: end };
  }

  if (prefix <= 0xbf) {
    const lengthOfLength = prefix - 0xb7;
    const { value: length, next: start } = readLongLength(bytes, offset + 1, lengthOfLength);
    const end = start + length;
    if (end > bytes.length) throw badRlp("short string runs past the end");
    return { item: bytes.subarray(start, end), next: end };
  }

  if (prefix <= 0xf7) {
    const length = prefix - 0xc0;
    return readList(bytes, offset + 1, length);
  }

  const lengthOfLength = prefix - 0xf7;
  const { value: length, next: start } = readLongLength(bytes, offset + 1, lengthOfLength);
  return readList(bytes, start, length);
}

function readLongLength(
  bytes: Uint8Array,
  offset: number,
  lengthOfLength: number,
): { value: number; next: number } {
  const end = offset + lengthOfLength;
  if (end > bytes.length) throw badRlp("length runs past the end");
  if (bytes[offset] === 0x00) throw badRlp("length has a leading zero");
  const value = bigIntFromBytes(bytes.subarray(offset, end));
  if (value > BigInt(bytes.length)) throw badRlp("length is larger than the input");
  return { value: Number(value), next: end };
}

function readList(bytes: Uint8Array, offset: number, length: number): { item: RlpItem; next: number } {
  const end = offset + length;
  if (end > bytes.length) throw badRlp("list runs past the end");
  const items: RlpItem[] = [];
  let cursor = offset;
  while (cursor < end) {
    const read = rlpDecode(bytes, cursor);
    items.push(read.item);
    cursor = read.next;
  }
  if (cursor !== end) throw badRlp("list length does not match its items");
  return { item: items, next: end };
}

function decodeRlpList(bytes: Uint8Array): RlpItem[] {
  const read = rlpDecode(bytes);
  if (read.next !== bytes.length) throw badRlp("trailing bytes after the transaction");
  if (!Array.isArray(read.item)) throw badRlp("transaction is not a list");
  return read.item;
}

function badRlp(reason: string): ChainError {
  return new ChainError(`EVM transaction: ${reason}`, "bad_rlp");
}

// ---------------------------------------------------------------------------
// bytes

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  let length = 0;
  for (const chunk of chunks) length += chunk.length;
  const out = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function bigIntFromBytes(bytes: Uint8Array): bigint {
  if (bytes.length === 0) return 0n;
  return BigInt(`0x${Buffer.from(bytes).toString("hex")}`);
}

function bigIntToBytes(value: bigint): Uint8Array {
  if (value < 0n) throw new ChainError("EVM transaction: negative integer", "bad_rlp");
  if (value === 0n) return new Uint8Array(0);
  let hex = value.toString(16);
  if (hex.length % 2 !== 0) hex = `0${hex}`;
  return new Uint8Array(Buffer.from(hex, "hex"));
}

function bytesField(item: RlpItem | undefined, label: string): Uint8Array {
  if (!(item instanceof Uint8Array)) throw badRlp(`${label} is not a byte string`);
  return item;
}

function integerField(item: RlpItem | undefined, label: string): bigint {
  const bytes = bytesField(item, label);
  if (bytes.length > 0 && bytes[0] === 0x00) throw badRlp(`${label} has a leading zero`);
  return bigIntFromBytes(bytes);
}

function bytesToHex(bytes: Uint8Array): string {
  return `0x${Buffer.from(bytes).toString("hex")}`;
}

function hexToBytes(hex: string, label: string): Uint8Array {
  const body = hex.startsWith("0x") || hex.startsWith("0X") ? hex.slice(2) : hex;
  if (!HEX_PATTERN.test(body) || body.length % 2 !== 0) {
    throw new ChainError(`EVM transaction: ${label} is not valid hex`, "bad_hex");
  }
  return new Uint8Array(Buffer.from(body, "hex"));
}

function signatureParts(r: bigint, s: bigint, yParity: number): { r: bigint; s: bigint; yParity: number } {
  if (r === 0n || r >= SECP256K1_N) throw new ChainError("EVM transaction: r is out of range", "bad_signature");
  if (s === 0n || s >= SECP256K1_N) throw new ChainError("EVM transaction: s is out of range", "bad_signature");
  if (s > HALF_N) throw new ChainError("EVM transaction: s is not a low value", "bad_signature");
  if (yParity !== 0 && yParity !== 1) {
    throw new ChainError("EVM transaction: recovery bit must be 0 or 1", "bad_signature");
  }
  return { r, s, yParity };
}

function senderOf(hash: Uint8Array, signature: { r: bigint; s: bigint; yParity: number }): string {
  const compact = new Uint8Array(64);
  compact.set(leftPad(bigIntToBytes(signature.r), 32), 0);
  compact.set(leftPad(bigIntToBytes(signature.s), 32), 32);
  let publicKey: Uint8Array;
  try {
    const sig = secp256k1.Signature.fromCompact(compact).addRecoveryBit(signature.yParity);
    publicKey = sig.recoverPublicKey(hash).toRawBytes(false);
  } catch {
    throw new ChainError("EVM transaction: the signature does not recover a sender", "bad_signature");
  }
  return bytesToHex(keccak256(publicKey.subarray(1)).subarray(12));
}

function leftPad(bytes: Uint8Array, length: number): Uint8Array {
  if (bytes.length > length) throw new ChainError("EVM transaction: field is too wide", "bad_rlp");
  const out = new Uint8Array(length);
  out.set(bytes, length - bytes.length);
  return out;
}

function keccak256(bytes: Uint8Array): Uint8Array {
  return keccak_256(bytes);
}

// ---------------------------------------------------------------------------
// decode

/**
 * Reads one raw transfer and recovers its sender.
 *
 * `expectedChainId` is the node's own chain id. A transaction for another
 * chain is refused, never replayed here.
 */
export function decodeEvmTransaction(
  raw: string | Uint8Array,
  expectedChainId: bigint = EVM_CHAIN_ID,
): DecodedEvmTransaction {
  const bytes = typeof raw === "string" ? hexToBytes(raw, "raw transaction") : raw;
  if (bytes.length === 0) throw new ChainError("EVM transaction: no bytes", "bad_tx");

  const type: EvmTxType = bytes[0] === 0x02 ? "eip1559" : "legacy";
  if (bytes[0] === 0x01) {
    throw new ChainError("EVM transaction: type 1 is not supported", "unsupported_tx_type");
  }
  if (bytes[0] !== 0x02 && bytes[0]! < 0x80) {
    throw new ChainError("EVM transaction: unknown type byte", "unsupported_tx_type");
  }

  const payload = type === "eip1559" ? bytes.subarray(1) : bytes;
  const fields = decodeRlpList(payload);

  let chainId: bigint;
  let nonce: bigint;
  let gasLimit: bigint;
  let to: Uint8Array;
  let value: bigint;
  let data: Uint8Array;
  let gasPrice: bigint;
  let maxPriorityFeePerGas: bigint;
  let yParity: number;
  let r: bigint;
  let s: bigint;
  let signingHash: Uint8Array;

  if (type === "eip1559") {
    if (fields.length !== 12) throw badRlp("an EIP-1559 transaction needs 12 fields");
    chainId = integerField(fields[0], "chainId");
    nonce = integerField(fields[1], "nonce");
    maxPriorityFeePerGas = integerField(fields[2], "maxPriorityFeePerGas");
    gasPrice = integerField(fields[3], "maxFeePerGas");
    gasLimit = integerField(fields[4], "gasLimit");
    to = bytesField(fields[5], "to");
    value = integerField(fields[6], "value");
    data = bytesField(fields[7], "data");
    const accessList = fields[8];
    if (!Array.isArray(accessList) || accessList.length > 0) {
      throw new ChainError("EVM transaction: an access list is not supported", "unsupported_tx_field");
    }
    yParity = Number(integerField(fields[9], "yParity"));
    r = integerField(fields[10], "r");
    s = integerField(fields[11], "s");
    signingHash = keccak256(
      concatBytes(
        new Uint8Array([0x02]),
        rlpEncode([
          bigIntToBytes(chainId),
          bigIntToBytes(nonce),
          bigIntToBytes(maxPriorityFeePerGas),
          bigIntToBytes(gasPrice),
          bigIntToBytes(gasLimit),
          to,
          bigIntToBytes(value),
          data,
          [],
        ]),
      ),
    );
  } else {
    if (fields.length !== 9) throw badRlp("a legacy transaction needs 9 fields");
    nonce = integerField(fields[0], "nonce");
    gasPrice = integerField(fields[1], "gasPrice");
    gasLimit = integerField(fields[2], "gasLimit");
    to = bytesField(fields[3], "to");
    value = integerField(fields[4], "value");
    data = bytesField(fields[5], "data");
    const v = integerField(fields[6], "v");
    r = integerField(fields[7], "r");
    s = integerField(fields[8], "s");
    maxPriorityFeePerGas = gasPrice;

    if (v === 27n || v === 28n) {
      throw new ChainError(
        "EVM transaction: legacy transaction has no chain id (EIP-155 is required)",
        "missing_chain_id",
      );
    }
    if (v < 35n) throw new ChainError("EVM transaction: v is out of range", "bad_signature");
    chainId = (v - 35n) / 2n;
    yParity = Number((v - 35n) % 2n);
    signingHash = keccak256(
      rlpEncode([
        bigIntToBytes(nonce),
        bigIntToBytes(gasPrice),
        bigIntToBytes(gasLimit),
        to,
        bigIntToBytes(value),
        data,
        bigIntToBytes(chainId),
        new Uint8Array(0),
        new Uint8Array(0),
      ]),
    );
  }

  if (chainId !== expectedChainId) {
    throw new ChainError(
      `EVM transaction: chain id ${chainId} does not match ${expectedChainId}`,
      "wrong_chain_id",
    );
  }
  if (to.length !== 20) {
    throw new ChainError(
      to.length === 0
        ? "EVM transaction: contract creation is not supported"
        : "EVM transaction: the recipient must be 20 bytes",
      "bad_address",
    );
  }
  if (data.length !== 0) {
    throw new ChainError("EVM transaction: call data is not supported", "unsupported_tx_field");
  }
  if (nonce > 0xffffffffn) throw new ChainError("EVM transaction: nonce is too large", "bad_nonce");

  const signature = signatureParts(r, s, yParity);
  const from = senderOf(signingHash, signature);

  return {
    hash: bytesToHex(keccak256(bytes)),
    type,
    chainId,
    nonce,
    to: bytesToHex(to),
    value,
    gasLimit,
    gasPrice,
    maxPriorityFeePerGas,
    from,
    fromChainAddress: chainAddressOfEthAddress(from),
    raw: bytes,
    signature,
  };
}

// ---------------------------------------------------------------------------
// sign

/**
 * Signs one transfer and returns the raw bytes a node would receive.
 *
 * This is the wallet side of the send path: tests use it, and a later step
 * can use it for the CLI. It is not wired into the node.
 */
export function signEvmTransaction(input: EvmTransactionInput, privateKeyHex: string): string {
  if (!PRIVATE_KEY_PATTERN.test(privateKeyHex)) {
    throw new ChainError("EVM transaction: the private key must be 32 bytes of hex", "bad_key");
  }
  if (!isEthAddress(input.to)) {
    throw new ChainError(`EVM transaction: invalid recipient ${JSON.stringify(input.to)}`, "bad_address");
  }

  const privateKey = hexToBytes(privateKeyHex, "private key");
  const fields: { signingHash: Uint8Array; suffix: (yParity: number, r: bigint, s: bigint) => RlpItem[] } =
    input.type === "eip1559"
      ? eip1559Shape(input)
      : legacyShape(input);

  const signature = secp256k1.sign(fields.signingHash, privateKey, { lowS: true });
  const r = bigIntFromBytes(signature.toCompactRawBytes().subarray(0, 32));
  const s = bigIntFromBytes(signature.toCompactRawBytes().subarray(32));
  const body = rlpEncode(fields.suffix(signature.recovery, r, s));
  const raw = input.type === "eip1559" ? concatBytes(new Uint8Array([0x02]), body) : body;
  return bytesToHex(raw);
}

function eip1559Shape(input: EvmTransactionInput): {
  signingHash: Uint8Array;
  suffix: (yParity: number, r: bigint, s: bigint) => RlpItem[];
} {
  const to = hexToBytes(input.to, "recipient");
  const maxFeePerGas = input.maxFeePerGas ?? EVM_GAS_PRICE;
  const maxPriorityFeePerGas = input.maxPriorityFeePerGas ?? 0n;
  const unsigned: RlpItem[] = [
    bigIntToBytes(input.chainId),
    bigIntToBytes(input.nonce),
    bigIntToBytes(maxPriorityFeePerGas),
    bigIntToBytes(maxFeePerGas),
    bigIntToBytes(input.gasLimit),
    to,
    bigIntToBytes(input.value),
    new Uint8Array(0),
    [],
  ];
  return {
    signingHash: keccak256(concatBytes(new Uint8Array([0x02]), rlpEncode(unsigned))),
    suffix: (yParity, r, s) => [...unsigned, bigIntToBytes(BigInt(yParity)), bigIntToBytes(r), bigIntToBytes(s)],
  };
}

function legacyShape(input: EvmTransactionInput): {
  signingHash: Uint8Array;
  suffix: (yParity: number, r: bigint, s: bigint) => RlpItem[];
} {
  const to = hexToBytes(input.to, "recipient");
  const gasPrice = input.gasPrice ?? EVM_GAS_PRICE;
  const unsigned: RlpItem[] = [
    bigIntToBytes(input.nonce),
    bigIntToBytes(gasPrice),
    bigIntToBytes(input.gasLimit),
    to,
    bigIntToBytes(input.value),
    new Uint8Array(0),
  ];
  const signed = [...unsigned, bigIntToBytes(input.chainId), new Uint8Array(0), new Uint8Array(0)];
  return {
    signingHash: keccak256(rlpEncode(signed)),
    suffix: (yParity, r, s) => [
      ...unsigned,
      bigIntToBytes(input.chainId * 2n + 35n + BigInt(yParity)),
      bigIntToBytes(r),
      bigIntToBytes(s),
    ],
  };
}

// ---------------------------------------------------------------------------
// amounts

/** The keccak-256 hash of raw transaction bytes, without decoding the fields. */
export function evmRawHash(raw: string): string {
  return bytesToHex(keccak256(hexToBytes(raw, "raw transaction")));
}

/**
 * The fields of one accepted transfer, ready for the mempool.
 * Amounts are chain units; the fee is for 21,000 gas at the transaction price.
 */
export interface EvmTransfer {
  /** keccak-256 of the raw bytes, as 0x… */
  hash: string;
  /** chain account recovered from the signature */
  from: string;
  /** chain account of the recipient */
  to: string;
  nonce: number;
  /** chain units */
  amount: bigint;
  /** chain units, for 21,000 gas */
  fee: bigint;
  /** the signed bytes, normalised as 0x… hex, for the block body */
  raw: string;
}

/**
 * Checks one raw transfer against the node rules: the version-3 height, its
 * chain id, the 21,000 gas a transfer needs, the fee floor and whole chain
 * units. It reads no state and touches no mempool, so the RPC endpoint and the
 * peer network can share it.
 *
 * `nextHeight` is the block the transfer would enter.
 */
export function validateEvmTransfer(
  raw: string,
  options: { chainId: bigint; nextHeight: number; nativeSymbol?: string; minimumFee?: bigint },
): EvmTransfer {
  const forkHeight = evmForkHeight();
  if (options.nextHeight < forkHeight) {
    throw new ChainError(
      `EVM transfers start at block ${forkHeight}; the next block is ${options.nextHeight}`,
      "before_evm_fork",
    );
  }

  const tx = decodeEvmTransaction(raw, options.chainId);
  if (tx.gasLimit < TRANSFER_GAS) {
    throw new ChainError(
      `gas limit ${tx.gasLimit} is below the ${TRANSFER_GAS} gas a transfer needs`,
      "gas_too_low",
    );
  }
  if (tx.type === "eip1559" && tx.maxPriorityFeePerGas > tx.gasPrice) {
    throw new ChainError("maxPriorityFeePerGas is above maxFeePerGas", "bad_gas_fee");
  }

  const feeWei = tx.gasPrice * TRANSFER_GAS;
  const minimumUnits = options.minimumFee ?? MIN_TRANSFER_FEE_UNITS;
  if (feeWei < unitsToWei(minimumUnits)) {
    throw new ChainError(
      `fee ${feeWei} wei is below the 0.66 ${options.nativeSymbol ?? NATIVE_SYMBOL} minimum (${unitsToWei(minimumUnits)} wei)`,
      "fee_too_low",
    );
  }

  return {
    hash: tx.hash,
    from: tx.fromChainAddress,
    to: chainAddressOfEthAddress(tx.to),
    nonce: Number(tx.nonce),
    amount: weiToUnits(tx.value, "value"),
    fee: weiToUnits(feeWei, "fee"),
    raw: bytesToHex(tx.raw),
  };
}

/**
 * Wei to chain units under pin 4. A value that does not divide exactly is
 * refused, never rounded or cut.
 */
export function weiToUnits(wei: bigint, field = "value"): bigint {
  if (wei < 0n) throw new ChainError(`EVM transaction: ${field} is negative`, "bad_amount");
  if (wei % WEI_PER_UNIT !== 0n) {
    throw new ChainError(
      `EVM transaction: ${field} ${wei} wei is not a whole number of chain units (1 unit = ${WEI_PER_UNIT} wei)`,
      "value_below_unit",
    );
  }
  return wei / WEI_PER_UNIT;
}
