/**
 * Keys, addresses and hashes.
 *
 * Signatures are ed25519 from node:crypto. An address is
 *   "fl" + base58( 0x46 || ripemd-free sha256(publicKey)[0..20] || checksum[0..4] )
 * which is self-certifying: a transaction carries its public key, and anyone
 * can recompute the sending address from it.
 */

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign as signBytes,
  verify as verifyBytes,
} from "node:crypto";

import { ChainError } from "./errors.ts";

import type { KeyObject } from "node:crypto";

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE58_INDEX = new Map<string, number>(
  [...BASE58_ALPHABET].map((character, index) => [character, index]),
);

/** DER prefix of an ed25519 SubjectPublicKeyInfo; the raw key is the last 32 bytes. */
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

const ADDRESS_PREFIX = "fl";
const ADDRESS_VERSION = 0x46;
const PRIVATE_KEY_VERSION = 0x80;
const ADDRESS_BODY_BYTES = 20;

export const ZERO_HASH = "0".repeat(64);
export const EMPTY_MERKLE_ROOT = ZERO_HASH;
export const PUBLIC_KEY_BYTES = 32;
export const PUBLIC_KEY_PATTERN = /^[0-9a-f]{64}$/;
export const ADDRESS_PATTERN = /^fl[1-9A-HJ-NP-Za-km-z]{28,40}$/;

export function bytesToHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

export function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(hex)) {
    throw new ChainError(`invalid hex string: ${JSON.stringify(hex)}`, "bad_hex");
  }
  return new Uint8Array(Buffer.from(hex, "hex"));
}

export function concatBytes(...chunks: Uint8Array[]): Uint8Array {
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

export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function sha256(input: string | Uint8Array): Uint8Array {
  const data = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  return new Uint8Array(createHash("sha256").update(data).digest());
}

export function sha256Hex(input: string | Uint8Array): string {
  return bytesToHex(sha256(input));
}

/** SHA-256 applied twice, the hash some external formats expect. */
export function doubleSha256Hex(input: string | Uint8Array): string {
  return sha256Hex(sha256(input));
}

export function randomId(bytes = 8): string {
  return bytesToHex(new Uint8Array(randomBytes(bytes)));
}

// ---------------------------------------------------------------------------
// base58

export function base58Encode(bytes: Uint8Array): string {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros += 1;

  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);

  let encoded = "";
  while (value > 0n) {
    encoded = BASE58_ALPHABET[Number(value % 58n)] + encoded;
    value /= 58n;
  }
  return "1".repeat(zeros) + encoded;
}

export function base58Decode(text: string): Uint8Array {
  let zeros = 0;
  while (zeros < text.length && text.charAt(zeros) === "1") zeros += 1;

  let value = 0n;
  for (const character of text) {
    const digit = BASE58_INDEX.get(character);
    if (digit === undefined) {
      throw new ChainError(`base58: invalid character ${JSON.stringify(character)}`, "bad_base58");
    }
    value = value * 58n + BigInt(digit);
  }

  const bytes: number[] = [];
  while (value > 0n) {
    bytes.unshift(Number(value % 256n));
    value /= 256n;
  }

  const out = new Uint8Array(zeros + bytes.length);
  out.set(bytes, zeros);
  return out;
}

function checksum(payload: Uint8Array): Uint8Array {
  return sha256(payload).subarray(0, 4);
}

/** Encodes a PKCS#8 ed25519 private key as base58check with version byte 0x80. */
export function encodePrivateKey(pkcs8: Uint8Array): string {
  const body = concatBytes(new Uint8Array([PRIVATE_KEY_VERSION]), pkcs8);
  return base58Encode(concatBytes(body, checksum(body)));
}

/** Decodes a private key back to PKCS#8 DER, rejecting a bad checksum or version. */
export function decodePrivateKey(text: string): Uint8Array {
  return base58CheckDecode(text, PRIVATE_KEY_VERSION, "private key");
}

function base58CheckDecode(text: string, expectedVersion: number, label: string): Uint8Array {
  const raw = base58Decode(text);
  if (raw.length < 5) throw new ChainError(`${label}: too short`, "bad_encoding");

  const body = raw.subarray(0, raw.length - 4);
  const given = raw.subarray(raw.length - 4);
  if (!equalBytes(checksum(body), given)) {
    throw new ChainError(`${label}: checksum mismatch`, "bad_checksum");
  }
  if (body[0] !== expectedVersion) {
    throw new ChainError(`${label}: unsupported version ${body[0]}`, "bad_version");
  }
  return body.subarray(1);
}

// ---------------------------------------------------------------------------
// keys and addresses

export interface KeyPair {
  /** base58check(PKCS#8 DER), portable across machines. */
  privateKey: string;
  /** raw 32-byte ed25519 public key, hex. */
  publicKey: string;
  address: string;
}

export function generateKeyPair(): KeyPair {
  const pair = generateKeyPairSync("ed25519");
  const der = pair.privateKey.export({ format: "der", type: "pkcs8" });
  const privateKey = encodePrivateKey(new Uint8Array(der as Buffer));
  const publicKey = publicKeyFromPrivate(privateKey);
  return { privateKey, publicKey, address: addressFromPublicKey(publicKey) };
}

export function parsePrivateKeyObject(privateKey: string): KeyObject {
  return createPrivateKey({ key: Buffer.from(decodePrivateKey(privateKey)), format: "der", type: "pkcs8" });
}

export function publicKeyFromPrivate(privateKey: string): string {
  const spki = createPublicKey(parsePrivateKeyObject(privateKey)).export({
    format: "der",
    type: "spki",
  });
  const der = new Uint8Array(spki as Buffer);
  if (der.length < 32) throw new ChainError("public key: unexpected encoding", "bad_key");
  return bytesToHex(der.subarray(der.length - 32));
}

/**
 * Reads a raw ed25519 public key from a byte field whose writer dropped the
 * key's insignificant leading zero bytes.
 *
 * The field runs from `offset` to the end of the buffer. Leading 0x00 bytes are
 * skipped and the remaining big-endian value is left-padded back to 32 bytes, so
 * the padding the writer omitted is restored. Trimming alone would be wrong
 * here: ed25519 keys are uniformly random, so one key in 256 begins with 0x00,
 * and dropping that byte would leave a 31-byte value that cannot name the key it
 * came from. Anything with more than 32 significant bytes has no 32-byte key it
 * could mean, and an all-zero field names no key at all, so both are refused
 * rather than hashed into an address nobody can sign for.
 */
export function readPublicKey(bytes: Uint8Array, offset = 0): string {
  if (!Number.isInteger(offset) || offset < 0 || offset > bytes.length) {
    throw new ChainError(
      `public key: offset ${offset} is outside the ${bytes.length}-byte buffer`,
      "bad_key",
    );
  }

  let start = offset;
  while (start < bytes.length && bytes[start] === 0x00) start += 1;

  const significant = bytes.subarray(start);
  if (significant.length === 0) {
    throw new ChainError("public key: field holds no significant bytes", "bad_key");
  }
  if (significant.length > PUBLIC_KEY_BYTES) {
    throw new ChainError(
      `public key: ${significant.length} significant bytes exceed ${PUBLIC_KEY_BYTES}`,
      "bad_key",
    );
  }

  const key = new Uint8Array(PUBLIC_KEY_BYTES);
  key.set(significant, PUBLIC_KEY_BYTES - significant.length);
  return bytesToHex(key);
}

/** Encodes a 20-byte address body as `fl` + base58check with the address version. */
export function encodeAddressBody(bytes: Uint8Array): string {
  if (bytes.length !== ADDRESS_BODY_BYTES) {
    throw new ChainError(
      `address: body must be ${ADDRESS_BODY_BYTES} bytes, got ${bytes.length}`,
      "bad_address",
    );
  }
  const body = new Uint8Array(1 + ADDRESS_BODY_BYTES);
  body[0] = ADDRESS_VERSION;
  body.set(bytes, 1);
  return ADDRESS_PREFIX + base58Encode(concatBytes(body, checksum(body)));
}

/** Reads the 20-byte body back, rejecting a bad prefix, checksum or version. */
export function decodeAddressBody(address: string): Uint8Array {
  if (!isValidAddress(address)) {
    throw new ChainError(`invalid address ${JSON.stringify(address)}`, "bad_address");
  }
  return base58CheckDecode(
    address.slice(ADDRESS_PREFIX.length),
    ADDRESS_VERSION,
    "address",
  );
}

export function addressFromPublicKey(publicKeyHex: string): string {
  const publicKey = hexToBytes(publicKeyHex);
  if (publicKey.length !== 32) {
    throw new ChainError("address: public key must be 32 bytes", "bad_key");
  }
  return encodeAddressBody(sha256(publicKey).subarray(0, ADDRESS_BODY_BYTES));
}

export function isValidAddress(address: unknown): address is string {
  if (typeof address !== "string" || !ADDRESS_PATTERN.test(address)) return false;
  try {
    const payload = base58CheckDecode(
      address.slice(ADDRESS_PREFIX.length),
      ADDRESS_VERSION,
      "address",
    );
    return payload.length === ADDRESS_BODY_BYTES;
  } catch {
    return false;
  }
}

export function sign(message: string | Uint8Array, privateKey: string): string {
  const data = typeof message === "string" ? Buffer.from(message, "utf8") : message;
  return signBytes(null, data, parsePrivateKeyObject(privateKey)).toString("hex");
}

export function verify(
  publicKeyHex: string,
  message: string | Uint8Array,
  signatureHex: string,
): boolean {
  if (!PUBLIC_KEY_PATTERN.test(publicKeyHex)) return false;
  if (!/^[0-9a-f]{128}$/.test(signatureHex)) return false;

  try {
    const key = createPublicKey({
      key: Buffer.from(concatBytes(ED25519_SPKI_PREFIX, hexToBytes(publicKeyHex))),
      format: "der",
      type: "spki",
    });
    const data = typeof message === "string" ? Buffer.from(message, "utf8") : message;
    return verifyBytes(null, data, key, hexToBytes(signatureHex));
  } catch {
    return false;
  }
}

/** Merkle root of a list of hex hashes; the empty tree has the zero hash. */
export function merkleRoot(hashes: string[]): string {
  if (hashes.length === 0) return EMPTY_MERKLE_ROOT;
  let level = hashes.map((hash) => hexToBytes(hash));
  while (level.length > 1) {
    const next: Uint8Array[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const left = level[i]!;
      const right = level[i + 1] ?? left;
      next.push(sha256(concatBytes(left, right)));
    }
    level = next;
  }
  return bytesToHex(level[0]!);
}
