/**
 * secp256k1 signatures for EVM-style addresses.
 *
 * ZipChain wallets are secp256k1 keys with 0x addresses. The chain stores the
 * same 20-byte address body as an fl… account, so an imported ZPC balance sits
 * on an account whose owner holds the secp256k1 key, not an ed25519 key.
 *
 * A secp256k1 transaction signs the canonical transaction text with Ethereum
 * personal_sign (EIP-191). The signature recovers the uncompressed public key,
 * and the last 20 bytes of keccak-256 of that key must equal the sender body.
 */

import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3";

import { bytesToHex, encodeAddressBody, hexToBytes } from "./crypto.ts";
import { ChainError } from "./errors.ts";

/** Uncompressed secp256k1 point without the 0x04 prefix, 64 bytes hex. */
export const SECP256K1_PUBLIC_KEY_PATTERN = /^[0-9a-f]{128}$/;
/** Compact r || s plus one recovery byte, 65 bytes hex. */
export const SECP256K1_SIGNATURE_PATTERN = /^[0-9a-f]{130}$/;

function privateKeyBytes(privateKeyHex: string): Uint8Array {
  if (typeof privateKeyHex !== "string") {
    throw new ChainError("secp256k1 private key must be hex", "bad_key");
  }
  const raw = privateKeyHex.trim();
  const body = raw.startsWith("0x") || raw.startsWith("0X") ? raw.slice(2) : raw;
  if (!/^[0-9a-fA-F]{64}$/.test(body)) {
    throw new ChainError("secp256k1 private key must be 32 bytes of hex", "bad_key");
  }
  const bytes = hexToBytes(body);
  try {
    secp256k1.getPublicKey(bytes, false);
  } catch {
    throw new ChainError("secp256k1 private key is out of range", "bad_key");
  }
  return bytes;
}

/** The Ethereum personal_sign hash of a UTF-8 message. */
export function personalSignHash(message: string): Uint8Array {
  const prefix = Buffer.from(
    `\x19Ethereum Signed Message:\n${Buffer.byteLength(message, "utf8")}`,
    "utf8",
  );
  return keccak_256(new Uint8Array(Buffer.concat([prefix, Buffer.from(message, "utf8")])));
}

/** Uncompressed public key (64 bytes hex) for a 32-byte secp256k1 private key. */
export function secp256k1PublicKeyFromPrivate(privateKeyHex: string): string {
  const publicKey = secp256k1.getPublicKey(privateKeyBytes(privateKeyHex), false);
  return bytesToHex(publicKey.subarray(1));
}

/** fl… account address for a 64-byte uncompressed secp256k1 public key. */
export function addressFromSecp256k1PublicKey(publicKeyHex: string): string {
  if (!SECP256K1_PUBLIC_KEY_PATTERN.test(publicKeyHex)) {
    throw new ChainError("secp256k1 public key must be 64 bytes of hex", "bad_key");
  }
  const hash = keccak_256(hexToBytes(publicKeyHex));
  return encodeAddressBody(hash.subarray(12));
}

/** fl… account address for a secp256k1 private key, which is also its 0x address body. */
export function secp256k1AddressFromPrivate(privateKeyHex: string): string {
  return addressFromSecp256k1PublicKey(secp256k1PublicKeyFromPrivate(privateKeyHex));
}

/** Ethereum personal_sign signature as 65 bytes of hex (r || s || v, v 27 or 28). */
export function signSecp256k1Message(message: string, privateKeyHex: string): string {
  const bytes = privateKeyBytes(privateKeyHex);
  const signature = secp256k1.sign(personalSignHash(message), bytes, { lowS: true });
  const compact = signature.toCompactRawBytes();
  const out = new Uint8Array(65);
  out.set(compact, 0);
  out[64] = signature.recovery + 27;
  return bytesToHex(out);
}

/**
 * Checks a personal_sign signature against the expected sender and public key.
 * Invalid hex, recovery failure, wrong key or wrong address all return false.
 */
export function verifySecp256k1Message(
  address: string,
  publicKeyHex: string,
  message: string,
  signatureHex: string,
): boolean {
  if (!SECP256K1_PUBLIC_KEY_PATTERN.test(publicKeyHex)) return false;
  if (!SECP256K1_SIGNATURE_PATTERN.test(signatureHex)) return false;

  const bytes = hexToBytes(signatureHex);
  let recovery = bytes[64]!;
  if (recovery === 27 || recovery === 28) recovery -= 27;
  if (recovery !== 0 && recovery !== 1) return false;

  let recovered: string;
  try {
    const signature = secp256k1.Signature.fromCompact(bytes.subarray(0, 64))
      .addRecoveryBit(recovery);
    const publicKey = signature.recoverPublicKey(personalSignHash(message)).toRawBytes(false);
    if (publicKey.length !== 65 || publicKey[0] !== 4) return false;
    recovered = bytesToHex(publicKey.subarray(1));
  } catch {
    return false;
  }

  if (recovered !== publicKeyHex) return false;
  return addressFromSecp256k1PublicKey(publicKeyHex) === address;
}
