/**
 * Bitcoin addresses to Electrum scripthashes.
 *
 * Electrum indexes outputs by scripthash: sha256(scriptPubKey), byte-reversed,
 * hex. Bitcoin wallets show addresses instead, so this module decodes the
 * standard mainnet address formats (base58check P2PKH/P2SH, bech32 segwit v0
 * and bech32m taproot) and builds the scriptPubKey each one commits to.
 *
 * No network is involved: a scripthash is derived only from the address. The
 * client and its default gateway are mainnet, so testnet and regtest addresses
 * are rejected instead of being looked up on the wrong chain.
 */

import { base58Decode, bytesToHex, concatBytes, equalBytes, sha256 } from "./crypto.ts";
import { ChainError } from "./errors.ts";

const BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const BECH32_CONST = 1;
const BECH32M_CONST = 0x2bc830a3;
const BECH32_MAX_LENGTH = 90;
const BECH32_HRP_MAX_LENGTH = 83;
const SCRIPTHASH_PATTERN = /^[0-9a-f]{64}$/i;

type Base58AddressType = "p2pkh" | "p2sh";

/** Version bytes of the standard base58check addresses on mainnet. */
const BASE58_VERSIONS = new Map<number, Base58AddressType>([
  [0x00, "p2pkh"], // 1...
  [0x05, "p2sh"], // 3...
]);

/** Testnet and regtest version bytes, rejected explicitly rather than as unknown. */
const NON_MAINNET_BASE58_VERSIONS = new Map<number, string>([
  [0x6f, "testnet P2PKH"],
  [0xc4, "testnet P2SH"],
]);

/**
 * Accept either an Electrum scripthash or a Bitcoin address and return the
 * scripthash. A 64-character hex string is passed through (lowercased);
 * anything else is decoded as an address.
 */
export function electrumScripthash(value: string): string {
  const subject = value.trim();
  if (subject.length === 0) {
    throw new ChainError(
      "an address or Electrum scripthash is required",
      "bad_request",
    );
  }
  if (SCRIPTHASH_PATTERN.test(subject)) return subject.toLowerCase();

  const digest = sha256(scriptPubKeyForAddress(subject));
  digest.reverse();
  return bytesToHex(digest);
}

/**
 * Validate a standard mainnet Bitcoin address and return its canonical form.
 * Bech32 addresses are lowercased; base58check addresses keep their case.
 * Raw Electrum scripthashes and non-mainnet addresses are rejected.
 */
export function normalizeMainnetBitcoinAddress(value: string): string {
  if (typeof value !== "string") {
    throw new ChainError("a Bitcoin address is required", "bad_request");
  }
  const subject = value.trim();
  if (subject.length === 0) {
    throw new ChainError("a Bitcoin address is required", "bad_request");
  }
  if (SCRIPTHASH_PATTERN.test(subject)) {
    throw new ChainError("a Bitcoin address is required, not a raw scripthash", "bad_request");
  }
  scriptPubKeyForAddress(subject);
  return subject.toLowerCase().startsWith("bc1") ? subject.toLowerCase() : subject;
}

/** Compare two mainnet addresses, ignoring case for bech32 addresses. */
export function sameBitcoinAddress(left: string, right: string): boolean {
  if (left === right) return true;
  const lowerLeft = left.toLowerCase();
  return lowerLeft.startsWith("bc1") && lowerLeft === right.toLowerCase();
}

/** The output script an address commits to, as bytes. */
function scriptPubKeyForAddress(address: string): Uint8Array {
  const lower = address.toLowerCase();
  if (lower.startsWith("bc1") || lower.startsWith("tb1") || lower.startsWith("bcrt1")) {
    return scriptPubKeyFromSegwit(address);
  }
  return scriptPubKeyFromBase58(address);
}

interface DecodedBech32 {
  hrp: string;
  words: number[];
  /** 1 for bech32, BECH32M_CONST for bech32m. */
  constant: number;
}

/** Decode and checksum-check bech32/bech32m, returning the data words. */
function decodeBech32(address: string): DecodedBech32 {
  if (address.length > BECH32_MAX_LENGTH) {
    throw invalidAddress(address, `longer than ${BECH32_MAX_LENGTH} characters`);
  }
  if (address !== address.toLowerCase() && address !== address.toUpperCase()) {
    throw invalidAddress(address, "mixed upper and lower case");
  }

  const lower = address.toLowerCase();
  const separator = lower.lastIndexOf("1");
  if (separator < 1 || separator > BECH32_HRP_MAX_LENGTH) {
    throw invalidAddress(address, "missing a valid human-readable prefix");
  }
  // One witness-version word plus six checksum words.
  if (lower.length - separator - 1 < 7) {
    throw invalidAddress(address, "missing the checksum");
  }

  const hrp = lower.slice(0, separator);
  for (const character of hrp) {
    const code = character.charCodeAt(0);
    if (code < 33 || code > 126) {
      throw invalidAddress(address, "invalid character in the prefix");
    }
  }

  const values: number[] = [];
  for (const character of lower.slice(separator + 1)) {
    const value = BECH32_CHARSET.indexOf(character);
    if (value === -1) {
      throw invalidAddress(address, `invalid character ${JSON.stringify(character)}`);
    }
    values.push(value);
  }

  const constant = bech32Polymod([...bech32HrpExpand(hrp), ...values]);
  if (constant !== BECH32_CONST && constant !== BECH32M_CONST) {
    throw invalidAddress(address, "checksum mismatch");
  }

  return { hrp, words: values.slice(0, -6), constant };
}

function scriptPubKeyFromSegwit(address: string): Uint8Array {
  const { hrp, words, constant } = decodeBech32(address);
  if (hrp !== "bc") {
    throw invalidAddress(address, `network prefix ${JSON.stringify(hrp)} is not mainnet`);
  }

  const version = words[0];
  if (version === undefined || version > 16) {
    throw invalidAddress(address, "unsupported witness version");
  }

  const program = convertBits(words.slice(1), 5, 8);
  if (program === null) {
    throw invalidAddress(address, "witness program is not valid base32");
  }
  if (program.length < 2 || program.length > 40) {
    throw invalidAddress(address, "witness program must be 2 to 40 bytes");
  }
  if (version === 0 && program.length !== 20 && program.length !== 32) {
    throw invalidAddress(address, "witness v0 program must be 20 or 32 bytes");
  }

  // BIP350: v0 uses bech32, v1 and later use bech32m. Checking this after
  // decoding the words rejects an address whose checksum is valid for the
  // wrong witness version instead of silently accepting it.
  const expected = version === 0 ? BECH32_CONST : BECH32M_CONST;
  if (constant !== expected) {
    const encoding = version === 0 ? "bech32" : "bech32m";
    throw invalidAddress(address, `witness v${version} must use ${encoding}`);
  }

  const script = new Uint8Array(2 + program.length);
  script[0] = version === 0 ? 0 : 0x50 + version;
  script[1] = program.length;
  script.set(program, 2);
  return script;
}

function scriptPubKeyFromBase58(address: string): Uint8Array {
  let raw: Uint8Array;
  try {
    raw = base58Decode(address);
  } catch (error) {
    throw invalidAddress(address, (error as Error).message);
  }

  if (raw.length !== 25) {
    throw invalidAddress(address, `base58check must decode to 25 bytes, got ${raw.length}`);
  }

  const body = raw.subarray(0, 21);
  const givenChecksum = raw.subarray(21);
  const expectedChecksum = sha256(sha256(body)).subarray(0, 4);
  if (!equalBytes(givenChecksum, expectedChecksum)) {
    throw invalidAddress(address, "base58check checksum mismatch");
  }

  const type = BASE58_VERSIONS.get(body[0]!);
  if (type === undefined) {
    const network = NON_MAINNET_BASE58_VERSIONS.get(body[0]!);
    if (network !== undefined) {
      throw invalidAddress(address, `${network} address is not mainnet`);
    }
    throw invalidAddress(address, `unsupported address version ${body[0]}`);
  }

  const hash = body.subarray(1);
  return type === "p2pkh"
    ? concatBytes(Uint8Array.from([0x76, 0xa9, 0x14]), hash, Uint8Array.from([0x88, 0xac]))
    : concatBytes(Uint8Array.from([0xa9, 0x14]), hash, Uint8Array.from([0x87]));
}

/** Bech32's 5-bit to 8-bit conversion, rejecting non-zero padding. */
function convertBits(values: number[], fromBits: number, toBits: number): number[] | null {
  const maxValue = (1 << toBits) - 1;
  const maxAccumulator = (1 << (fromBits + toBits - 1)) - 1;
  let accumulator = 0;
  let bits = 0;
  const output: number[] = [];

  for (const value of values) {
    if (value < 0 || value >> fromBits !== 0) return null;
    accumulator = ((accumulator << fromBits) | value) & maxAccumulator;
    bits += fromBits;
    while (bits >= toBits) {
      bits -= toBits;
      output.push((accumulator >> bits) & maxValue);
    }
  }

  if (bits >= fromBits || ((accumulator << (toBits - bits)) & maxValue) !== 0) {
    return null;
  }
  return output;
}

function bech32HrpExpand(hrp: string): number[] {
  const high: number[] = [];
  const low: number[] = [];
  for (const character of hrp) {
    const code = character.charCodeAt(0);
    high.push(code >> 5);
    low.push(code & 31);
  }
  return [...high, 0, ...low];
}

function bech32Polymod(values: number[]): number {
  const generators = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let checksum = 1;
  for (const value of values) {
    const top = checksum >> 25;
    checksum = ((checksum & 0x1ffffff) << 5) ^ value;
    for (let i = 0; i < generators.length; i += 1) {
      if (((top >> i) & 1) !== 0) checksum ^= generators[i]!;
    }
  }
  return checksum;
}

/** Encode a segwit program as a bech32/bech32m address. */
export function encodeSegwitAddress(hrp: string, version: number, program: Uint8Array): string {
  if (hrp.length === 0 || hrp.length > BECH32_HRP_MAX_LENGTH || hrp !== hrp.toLowerCase()) {
    throw new ChainError(`invalid segwit human-readable part ${JSON.stringify(hrp)}`, "bad_request");
  }
  if (!Number.isInteger(version) || version < 0 || version > 16) {
    throw new ChainError(`invalid segwit witness version ${String(version)}`, "bad_request");
  }
  if (program.length < 2 || program.length > 40) {
    throw new ChainError(`invalid segwit program length ${program.length}`, "bad_request");
  }
  if (version === 0 && program.length !== 20 && program.length !== 32) {
    throw new ChainError(`witness v0 program must be 20 or 32 bytes, got ${program.length}`, "bad_request");
  }
  const converted = convertBits([...program], 8, 5);
  if (converted === null) {
    throw new ChainError("segwit program could not be converted to bech32 words", "bad_request");
  }
  const data = [version, ...converted];
  const constant = version === 0 ? BECH32_CONST : BECH32M_CONST;
  const polymod = bech32Polymod([...bech32HrpExpand(hrp), ...data, 0, 0, 0, 0, 0, 0]) ^ constant;
  const checksum: number[] = [];
  for (let i = 0; i < 6; i += 1) checksum.push((polymod >> (5 * (5 - i))) & 31);
  const encoded = [...data, ...checksum].map((value) => BECH32_CHARSET[value]!).join("");
  const address = `${hrp}1${encoded}`;
  if (address.length > BECH32_MAX_LENGTH) {
    throw new ChainError(`segwit address exceeds ${BECH32_MAX_LENGTH} characters`, "bad_request");
  }
  return address;
}

function invalidAddress(address: string, detail: string): ChainError {
  return new ChainError(
    `invalid Bitcoin address ${JSON.stringify(address)}: ${detail}`,
    "bad_request",
  );
}
