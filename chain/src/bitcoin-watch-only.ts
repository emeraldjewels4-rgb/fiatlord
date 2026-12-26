/**
 * Fresh watch-only Bitcoin addresses from an account xpub.
 *
 * The desk needs one address per order and no private key. An account-level
 * native SegWit watch-only key (xpub or zpub) can derive the external chain:
 *   account / 0 / 0, account / 0 / 1, ...
 * Each derived public key becomes a P2WPKH mainnet address (bc1q...).
 *
 * Only public BIP32 keys are accepted. Private xprv/yprv/zprv keys, testnet
 * keys and script-wrapped ypub keys are rejected before any address is made.
 */

import { createHash, createHmac } from "node:crypto";
import { secp256k1 } from "@noble/curves/secp256k1";
import { encodeSegwitAddress } from "./bitcoin-address.ts";
import {
  base58Decode,
  concatBytes,
  equalBytes,
  sha256,
} from "./crypto.ts";
import { ChainError } from "./errors.ts";

export const WATCH_ONLY_XPUB_ENV = "NIGHTOWL_BTC_DESK_BTC_XPUB";
const XPUB_VERSION = 0x0488b21e;
const ZPUB_VERSION = 0x04b24746;
const YPUB_VERSION = 0x049d7cb2;
const HARDENED_OFFSET = 0x80000000;
const CURVE_ORDER = secp256k1.CURVE.n;
const XPUB_RAW_BYTES = 82;
const XPUB_PAYLOAD_BYTES = 78;
const EXTERNAL_CHAIN_INDEX = 0;
const PRIVATE_XPUB_VERSIONS = new Map<number, string>([
  [0x0488ade4, "xprv"],
  [0x049d7878, "yprv"],
  [0x04b2430c, "zprv"],
]);
const TESTNET_XPUB_VERSIONS = new Map<number, string>([
  [0x043587cf, "tpub"],
  [0x044a5262, "upub"],
  [0x045f1cf6, "vpub"],
]);

interface PublicNode {
  chainCode: Uint8Array;
  publicKey: Uint8Array;
}

export class WatchOnlyAddressGenerator {
  /** Trimmed watch-only key. It is public material, never a private key. */
  readonly xpub: string;
  private readonly externalNode: PublicNode;
  private nextIndex = 0;

  constructor(xpub: string) {
    const parsed = parseWatchOnlyXpub(xpub);
    this.xpub = parsed.xpub;
    this.externalNode = deriveChild(parsed.node, EXTERNAL_CHAIN_INDEX);
  }

  /** Address for account / 0 / index. */
  addressAt(index: number): string {
    if (!Number.isSafeInteger(index) || index < 0 || index >= HARDENED_OFFSET) {
      throw new ChainError(
        `BIP32 external address index must be 0-${HARDENED_OFFSET - 1}`,
        "bad_xpub",
      );
    }
    const child = deriveChild(this.externalNode, index);
    const program = hash160(child.publicKey);
    return encodeSegwitAddress("bc", 0, program);
  }

  /** First external address that is not in usedAddresses. */
  next(usedAddresses: ReadonlySet<string>): string {
    while (this.nextIndex < HARDENED_OFFSET) {
      const index = this.nextIndex;
      this.nextIndex += 1;
      const address = this.addressAt(index);
      if (!usedAddresses.has(address)) return address;
    }
    throw new ChainError(
      "watch-only xpub has no unused addresses left in its external chain",
      "xpub_exhausted",
    );
  }
}

/**
 * Build a desk address provider. The desk passes every address already in the
 * saved orders, so a restart skips old addresses and keeps each order fresh.
 */
export function createWatchOnlyAddressProvider(
  xpub: string,
): (usedAddresses: ReadonlySet<string>) => string {
  const generator = new WatchOnlyAddressGenerator(xpub);
  return (usedAddresses) => generator.next(usedAddresses);
}

function parseWatchOnlyXpub(value: string): { xpub: string; node: PublicNode } {
  const xpub = value.trim();
  if (xpub === "") {
    throw new ChainError("a watch-only xpub or zpub is required", "bad_xpub");
  }

  let raw: Uint8Array;
  try {
    raw = base58Decode(xpub);
  } catch (error) {
    throw new ChainError(
      `invalid watch-only xpub: ${(error as Error).message}`,
      "bad_xpub",
    );
  }
  if (raw.length !== XPUB_RAW_BYTES) {
    throw new ChainError(
      `watch-only xpub must decode to ${XPUB_RAW_BYTES} bytes, got ${raw.length}`,
      "bad_xpub",
    );
  }

  const payload = raw.subarray(0, XPUB_PAYLOAD_BYTES);
  const checksum = raw.subarray(XPUB_PAYLOAD_BYTES);
  const expectedChecksum = sha256(sha256(payload)).subarray(0, 4);
  if (!equalBytes(checksum, expectedChecksum)) {
    throw new ChainError("watch-only xpub base58check checksum mismatch", "bad_xpub");
  }

  const version = readUint32BE(payload, 0);
  const privatePrefix = PRIVATE_XPUB_VERSIONS.get(version);
  if (privatePrefix !== undefined) {
    throw new ChainError(
      `${privatePrefix} is a private key; use only a watch-only public xpub or zpub`,
      "bad_xpub",
    );
  }
  const testnetPrefix = TESTNET_XPUB_VERSIONS.get(version);
  if (testnetPrefix !== undefined) {
    throw new ChainError(
      `${testnetPrefix} is a testnet key; use a mainnet watch-only xpub or zpub`,
      "bad_xpub",
    );
  }
  if (version === YPUB_VERSION) {
    throw new ChainError(
      "ypub keys derive P2SH-wrapped SegWit addresses; use a native SegWit xpub or zpub",
      "bad_xpub",
    );
  }
  if (version !== XPUB_VERSION && version !== ZPUB_VERSION) {
    throw new ChainError(
      `unsupported watch-only xpub version 0x${version.toString(16).padStart(8, "0")}`,
      "bad_xpub",
    );
  }

  const chainCode = Uint8Array.from(payload.subarray(13, 45));
  const publicKey = Uint8Array.from(payload.subarray(45, 78));
  if (publicKey.length !== 33 || (publicKey[0] !== 0x02 && publicKey[0] !== 0x03)) {
    throw new ChainError(
      "watch-only xpub does not contain a compressed public key",
      "bad_xpub",
    );
  }
  try {
    secp256k1.ProjectivePoint.fromHex(publicKey);
  } catch {
    throw new ChainError(
      "watch-only xpub contains an invalid secp256k1 public key",
      "bad_xpub",
    );
  }

  return { xpub, node: { chainCode, publicKey } };
}

function deriveChild(parent: PublicNode, index: number): PublicNode {
  if (!Number.isSafeInteger(index) || index < 0 || index >= HARDENED_OFFSET) {
    throw new ChainError(
      `BIP32 public derivation needs a non-hardened index, got ${String(index)}`,
      "bad_xpub",
    );
  }

  const digest = new Uint8Array(
    createHmac("sha512", parent.chainCode)
      .update(concatBytes(parent.publicKey, uint32BE(index)))
      .digest(),
  );
  const scalar = bytesToBigInt(digest.subarray(0, 32));
  if (scalar === 0n || scalar >= CURVE_ORDER) {
    throw new ChainError("watch-only xpub derived an invalid child key", "bad_xpub");
  }

  let childPoint;
  try {
    childPoint = secp256k1.ProjectivePoint.BASE.multiply(scalar).add(
      secp256k1.ProjectivePoint.fromHex(parent.publicKey),
    );
  } catch {
    throw new ChainError("watch-only xpub could not derive a child key", "bad_xpub");
  }

  return {
    chainCode: Uint8Array.from(digest.subarray(32, 64)),
    publicKey: childPoint.toRawBytes(true),
  };
}

function hash160(bytes: Uint8Array): Uint8Array {
  const sha = createHash("sha256").update(bytes).digest();
  return new Uint8Array(createHash("ripemd160").update(sha).digest());
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24) |
      (bytes[offset + 1]! << 16) |
      (bytes[offset + 2]! << 8) |
      bytes[offset + 3]!) >>>
    0
  );
}

function uint32BE(value: number): Uint8Array {
  return Uint8Array.from([
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  ]);
}

function bytesToBigInt(bytes: Uint8Array): bigint {
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  return value;
}
