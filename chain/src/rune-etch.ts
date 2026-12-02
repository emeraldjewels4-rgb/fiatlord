/**
 * A compact ord Rune etch path: name -> commitment -> Runestone -> taproot
 * commit -> signed reveal.
 *
 * This follows the path in docs/ord-etch-path.md. It intentionally does not
 * talk to bitcoind: the caller supplies a funding outpoint and a P2WPKH signer,
 * and receives the signed commit/reveal transactions plus the taproot control
 * data to inspect. The commit input is signed with BIP143; the reveal signature
 * is a BIP340 script-path signature, so the module can prove the tapscript
 * contains the rune commitment without a wallet.
 */

import { createHash } from "node:crypto";
import { schnorr, secp256k1 } from "@noble/curves/secp256k1";
import {
  bytesToHex,
  concatBytes,
  hexToBytes,
  sha256,
} from "./crypto.ts";
import { ChainError } from "./errors.ts";

const MAX_U128 = (1n << 128n) - 1n;
/** Names at or above this value are reserved by the Runes protocol. */
export const RESERVED_RUNE = 6402364363415443603228541259936211926n;
const SUBSIDY_HALVING_INTERVAL = 210_000;
const UNLOCK_INTERVAL = SUBSIDY_HALVING_INTERVAL / 12;
const UNLOCKED = 12;
/** First value at each unlocked name length, copied from ord's Rune::STEPS. */
const RUNE_STEPS: readonly bigint[] = [
  0n,
  26n,
  702n,
  18_278n,
  475_254n,
  12_356_630n,
  321_272_406n,
  8_353_082_582n,
  217_180_147_158n,
  5_646_683_826_134n,
  146_813_779_479_510n,
  3_817_158_266_467_286n,
  99_246_114_928_149_462n,
  2_580_398_988_131_886_038n,
  67_090_373_691_429_037_014n,
  1_744_349_715_977_154_962_390n,
  45_353_092_615_406_029_022_166n,
  1_179_180_408_000_556_754_576_342n,
  30_658_690_608_014_475_618_984_918n,
  797_125_955_808_376_366_093_607_894n,
  20_725_274_851_017_785_518_433_805_270n,
  538_857_146_126_462_423_479_278_937_046n,
  14_010_285_799_288_023_010_461_252_363_222n,
  364_267_430_781_488_598_271_992_561_443_798n,
  9_470_953_200_318_703_555_071_806_597_538_774n,
  246_244_783_208_286_292_431_866_971_536_008_150n,
  6_402_364_363_415_443_603_228_541_259_936_211_926n,
  166_461_473_448_801_533_683_942_072_758_341_510_102n,
];

export type RuneNetwork = "mainnet" | "testnet" | "signet" | "regtest";
const MAX_OP_RETURN_SCRIPT = 83;
const SECP_P = 2n ** 256n - 2n ** 32n - 977n;
const SECP_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const COMMIT_CONFIRMATIONS = 6;
const SIGHASH_ALL = 0x01;
const SIGHASH_NONE = 0x02;
const SIGHASH_SINGLE = 0x03;
const SIGHASH_ANYONECANPAY = 0x80;
const SIGHASH_DEFAULT = 0x00;
const VALID_SIGHASH_TYPES = [
  SIGHASH_DEFAULT,
  SIGHASH_ALL,
  SIGHASH_NONE,
  SIGHASH_SINGLE,
  SIGHASH_ALL | SIGHASH_ANYONECANPAY,
  SIGHASH_NONE | SIGHASH_ANYONECANPAY,
  SIGHASH_SINGLE | SIGHASH_ANYONECANPAY,
];
const OP_RETURN = 0x6a;
const OP_13 = 0x5d;
const OP_FALSE = 0x00;
const OP_IF = 0x63;
const OP_ENDIF = 0x68;
const OP_CHECKSIG = 0xac;
const TAPROOT_LEAF_VERSION = 0xc0;
const BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const BECH32M_CONST = 0x2bc830a3;

/** Tags from ord's Runestone specification. */
const TAG = {
  divisibility: 1,
  flags: 2,
  spacers: 3,
  rune: 4,
  symbol: 5,
  premine: 6,
  cap: 8,
  amount: 10,
  heightStart: 12,
  heightEnd: 14,
  offsetStart: 16,
  offsetEnd: 18,
  pointer: 22,
} as const;

export interface RuneEtchTerms {
  amount?: bigint;
  cap?: bigint;
  heightStart?: number;
  heightEnd?: number;
  offsetStart?: number;
  offsetEnd?: number;
}

export interface RuneEtchSpec {
  /** Rune name, with optional `•` spacers, e.g. BUFF•RUNE */
  rune: string;
  /** 0..38 */
  divisibility?: number;
  /** One Unicode scalar, e.g. `₹` */
  symbol?: string;
  premine?: bigint;
  terms?: RuneEtchTerms;
  turbo?: boolean;
}

export interface RuneName {
  /** Unspaced uppercase name */
  name: string;
  value: bigint;
  spacers: number;
  display: string;
}

export interface RuneEtchingEncoding {
  name: RuneName;
  commitment: Uint8Array;
  /** LEB128 tag/value payload inside the OP_RETURN push */
  payload: Uint8Array;
  /** OP_RETURN OP_PUSHNUM_13 <payload> */
  script: Uint8Array;
  pointer: number | null;
}

export interface TaprootCommitment {
  internalPubKey: Uint8Array;
  outputKey: Uint8Array;
  scriptPubKey: Uint8Array;
  address: string;
  leafHash: Uint8Array;
  merkleRoot: Uint8Array;
  controlBlock: Uint8Array;
}

/** P2WPKH funding material: a local key or an external DER signer. */
export interface RuneEtchFunding {
  txid: string;
  vout: number;
  amount: bigint;
  /** 32-byte secp256k1 key for the funding input. */
  privateKey?: string | Uint8Array;
  /** Compressed public key; required with `sign`, optional with `privateKey`. */
  publicKey?: string | Uint8Array;
  /** Optional P2WPKH scriptPubKey; checked against the public key when set. */
  scriptPubKey?: string | Uint8Array;
  /** External signer: BIP143 sighash -> DER signature without the sighash byte. */
  sign?: (sighash: Uint8Array) => Uint8Array;
}

export interface RuneEtchPlanOptions {
  spec: RuneEtchSpec;
  /** 32-byte secp256k1 key used for the tapscript checksig and reveal. */
  internalPrivateKey: string | Uint8Array;
  funding: RuneEtchFunding;
  /** Where the premine and change go. */
  changeScript: Uint8Array;
  postage?: bigint;
  feeRate?: number;
  revealFee?: bigint;
  /** BIP341 sighash for the reveal; defaults to SIGHASH_DEFAULT (0x00). */
  sighashType?: number;
  network?: "mainnet" | "testnet";
}

export interface RuneEtchPlan {
  encoding: RuneEtchingEncoding;
  taproot: TaprootCommitment;
  commit: {
    txid: string;
    hex: string;
    amount: bigint;
    fee: bigint;
    change: bigint;
    vout: number;
    /** Virtual size of the signed commit transaction. */
    vsize: number;
    /** The signed P2WPKH stack: signature+hashtype, compressed public key. */
    witness: string[];
    /** The funding signature verified against the final BIP143 sighash. */
    signatureValid: boolean;
  };
  reveal: {
    txid: string;
    hex: string;
    fee: bigint;
    vsize: number;
    witness: string[];
  };
  revealScript: Uint8Array;
  /** The tapscript contains the required rune commitment. */
  committed: boolean;
  /** The script-path signature verifies against the reveal sighash. */
  signatureValid: boolean;
}

function fail(message: string): never {
  throw new ChainError(message, "bad_request");
}

function checkUint(value: number, max: number, field: string): number {
  if (!Number.isInteger(value) || value < 0 || value > max) {
    fail(`${field} must be an integer from 0 to ${max}`);
  }
  return value;
}

function checkSighashType(value: number): number {
  if (!Number.isInteger(value) || !VALID_SIGHASH_TYPES.includes(value)) {
    fail("unsupported sighash type");
  }
  return value;
}

function checkU128(value: bigint, field: string): bigint {
  if (typeof value !== "bigint" || value < 0n || value > MAX_U128) {
    fail(`${field} must be a uint128`);
  }
  return value;
}

export function varint(value: number | bigint): Uint8Array {
  let n = typeof value === "bigint" ? value : BigInt(value);
  if (n < 0n) fail("varint cannot be negative");
  const out: number[] = [];
  do {
    let byte = Number(n & 0x7fn);
    n >>= 7n;
    if (n > 0n) byte |= 0x80;
    out.push(byte);
  } while (n > 0n);
  return Uint8Array.from(out);
}

export function compactSize(value: number | bigint): Uint8Array {
  const n = typeof value === "bigint" ? value : BigInt(value);
  if (n < 0n) fail("compact size cannot be negative");
  if (n < 0xfdn) return Uint8Array.of(Number(n));
  if (n <= 0xffffn) return concatBytes(Uint8Array.of(0xfd), u16(Number(n)));
  if (n <= 0xffffffffn) return concatBytes(Uint8Array.of(0xfe), u32(Number(n)));
  return concatBytes(Uint8Array.of(0xff), u64(n));
}

function pushData(data: Uint8Array): Uint8Array {
  if (data.length <= 75) return concatBytes(Uint8Array.of(data.length), data);
  if (data.length <= 0xff) return concatBytes(Uint8Array.of(0x4c, data.length), data);
  if (data.length <= 0xffff) return concatBytes(Uint8Array.of(0x4d), u16(data.length), data);
  return concatBytes(Uint8Array.of(0x4e), u32(data.length), data);
}

function u16(value: number): Uint8Array {
  return Uint8Array.of(value & 0xff, (value >>> 8) & 0xff);
}

function u32(value: number): Uint8Array {
  return Uint8Array.of(value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff);
}

function u64(value: bigint): Uint8Array {
  const out = new Uint8Array(8);
  let n = value;
  for (let i = 0; i < 8; i += 1) {
    out[i] = Number(n & 0xffn);
    n >>= 8n;
  }
  return out;
}

function taggedHash(tag: string, message: Uint8Array): Uint8Array {
  const tagHash = sha256(tag);
  return sha256(concatBytes(tagHash, tagHash, message));
}

function mod(value: bigint, modulus: bigint): bigint {
  const result = value % modulus;
  return result < 0n ? result + modulus : result;
}

function modPow(base: bigint, exponent: bigint, modulus: bigint): bigint {
  let result = 1n;
  let factor = mod(base, modulus);
  let power = exponent;
  while (power > 0n) {
    if ((power & 1n) === 1n) result = (result * factor) % modulus;
    factor = (factor * factor) % modulus;
    power >>= 1n;
  }
  return result;
}

type Point = InstanceType<typeof secp256k1.ProjectivePoint>;

function liftX(x: Uint8Array): Point {
  if (x.length !== 32) fail("taproot internal key must be 32 bytes");
  const xValue = BigInt(`0x${bytesToHex(x)}`);
  if (xValue >= SECP_P) fail("taproot internal key is outside secp256k1");
  const ySquared = mod(xValue * xValue * xValue + 7n, SECP_P);
  let y = modPow(ySquared, (SECP_P + 1n) / 4n, SECP_P);
  if (mod(y * y, SECP_P) !== ySquared) fail("taproot internal key has no curve point");
  if ((y & 1n) === 1n) y = SECP_P - y;
  return secp256k1.ProjectivePoint.fromAffine({ x: xValue, y });
}

function pointBytes(point: Point): Uint8Array {
  return hexToBytes(point.toAffine().x.toString(16).padStart(64, "0"));
}

/** Parse a Rune name with ord's modified base-26 encoding (A=0, AA=26). */
export function parseRuneName(input: string): RuneName {
  const raw = input.trim().toUpperCase();
  if (raw.length === 0) fail("rune name is required");
  let value = 0n;
  let spacers = 0;
  let letters = 0;
  let previousWasLetter = false;
  for (const character of raw) {
    if (character === "•") {
      if (!previousWasLetter) fail("rune spacers cannot be adjacent or leading");
      spacers |= 1 << (letters - 1);
      previousWasLetter = false;
      continue;
    }
    if (character < "A" || character > "Z") {
      fail(`rune names may contain only A-Z and •, got ${JSON.stringify(character)}`);
    }
    if (letters > 0) value += 1n;
    value = value * 26n + BigInt(character.charCodeAt(0) - 65);
    if (value > MAX_U128) fail("rune name is outside uint128");
    letters += 1;
    previousWasLetter = true;
  }
  if (!previousWasLetter) fail("rune name cannot end with a spacer");
  const name = raw.replaceAll("•", "");
  const display = [...name]
    .map((character, index) =>
      index > 0 && (spacers & (1 << (index - 1))) !== 0
        ? `•${character}`
        : character,
    )
    .join("");
  return { name, value, spacers, display };
}

function firstRuneHeight(network: RuneNetwork): number {
  switch (network) {
    case "mainnet":
      return SUBSIDY_HALVING_INTERVAL * 4;
    case "testnet":
      return SUBSIDY_HALVING_INTERVAL * 12;
    case "signet":
    case "regtest":
      return 0;
    default:
      return fail(`unknown Rune network ${JSON.stringify(network)}`);
  }
}

/** The name for a u128 value, matching ord's Rune Display. */
export function formatRuneName(value: bigint): string {
  const n = checkU128(value, "rune");
  if (n === MAX_U128) return "BCGDENLQRQWDSLRUGSNLBTMFIJAV";
  let current = n + 1n;
  let name = "";
  while (current > 0n) {
    const letter = Number((current - 1n) % 26n);
    name = String.fromCharCode(65 + letter) + name;
    current = (current - 1n) / 26n;
  }
  return name;
}

/** ord's sliding minimum rune value at a block height. */
export function minimumRuneAtHeight(network: RuneNetwork, height: number): bigint {
  if (!Number.isInteger(height) || height < 0 || height > 0xffffffff) {
    fail("height must be a uint32");
  }
  const offset = height + 1;
  const start = firstRuneHeight(network);
  const end = start + SUBSIDY_HALVING_INTERVAL;
  if (offset < start) return RUNE_STEPS[UNLOCKED]!;
  if (offset >= end) return 0n;

  const progress = offset - start;
  const length = UNLOCKED - Math.floor(progress / UNLOCK_INTERVAL);
  const next = RUNE_STEPS[length]!;
  const previous = RUNE_STEPS[length - 1]!;
  const remainder = progress % UNLOCK_INTERVAL;
  return next - ((next - previous) * BigInt(remainder)) / BigInt(UNLOCK_INTERVAL);
}

/** The first block at which a rune value is unlocked; null for reserved names. */
export function runeUnlockHeight(value: bigint, network: RuneNetwork): number | null {
  const n = checkU128(value, "rune");
  if (n >= RESERVED_RUNE) return null;
  if (n >= RUNE_STEPS[UNLOCKED]!) return 0;
  const index = RUNE_STEPS.findIndex((step) => n < step);
  if (index < 1) return null;
  const next = RUNE_STEPS[index]!;
  const previous = RUNE_STEPS[index - 1]!;
  const progress = next - n;
  const height =
    firstRuneHeight(network) +
    (UNLOCKED - index) * UNLOCK_INTERVAL +
    Number((progress * BigInt(UNLOCK_INTERVAL) - 1n) / (next - previous));
  return height;
}

/** The little-endian commitment, with trailing zero bytes removed. */
export function runeCommitment(value: bigint | RuneName): Uint8Array {
  const n = typeof value === "bigint" ? checkU128(value, "rune") : value.value;
  const bytes = new Uint8Array(16);
  let rest = n;
  for (let i = 0; i < 16; i += 1) {
    bytes[i] = Number(rest & 0xffn);
    rest >>= 8n;
  }
  let end = bytes.length;
  while (end > 0 && bytes[end - 1] === 0) end -= 1;
  return bytes.slice(0, end);
}

function addTag(tags: Uint8Array[], tag: number, value: bigint): void {
  tags.push(varint(tag), varint(value));
}

/** Encode an etching exactly as Runestone::encipher writes it. */
export function encodeEtching(spec: RuneEtchSpec): RuneEtchingEncoding {
  const name = parseRuneName(spec.rune);
  if (name.value >= RESERVED_RUNE) fail("rune name is reserved");
  const divisibility = spec.divisibility === undefined
    ? undefined
    : checkUint(spec.divisibility, 38, "divisibility");
  const premine = spec.premine === undefined ? 0n : checkU128(spec.premine, "premine");
  if (spec.symbol !== undefined) {
    const symbols = [...spec.symbol];
    if (symbols.length !== 1) fail("symbol must be exactly one Unicode scalar");
  }
  const terms = spec.terms;
  if (terms) {
    for (const [label, value] of [
      ["terms.amount", terms.amount],
      ["terms.cap", terms.cap],
    ] as const) {
      if (value !== undefined) checkU128(value, label);
    }
    for (const [label, value] of [
      ["terms.heightStart", terms.heightStart],
      ["terms.heightEnd", terms.heightEnd],
      ["terms.offsetStart", terms.offsetStart],
      ["terms.offsetEnd", terms.offsetEnd],
    ] as const) {
      if (value !== undefined) checkUint(value, Number.MAX_SAFE_INTEGER, label);
    }
  }

  const tags: Uint8Array[] = [];
  let flags = 1; // Etching
  if (terms) flags |= 2; // Terms
  if (spec.turbo) flags |= 4; // Turbo
  addTag(tags, TAG.flags, BigInt(flags));
  addTag(tags, TAG.rune, name.value);
  if (divisibility !== undefined) addTag(tags, TAG.divisibility, BigInt(divisibility));
  if (name.spacers !== 0) addTag(tags, TAG.spacers, BigInt(name.spacers));
  if (spec.symbol !== undefined) addTag(tags, TAG.symbol, BigInt(spec.symbol.codePointAt(0)!));
  if (premine > 0n) addTag(tags, TAG.premine, premine);
  if (terms) {
    if (terms.amount !== undefined) addTag(tags, TAG.amount, terms.amount);
    if (terms.cap !== undefined) addTag(tags, TAG.cap, terms.cap);
    if (terms.heightStart !== undefined) addTag(tags, TAG.heightStart, BigInt(terms.heightStart));
    if (terms.heightEnd !== undefined) addTag(tags, TAG.heightEnd, BigInt(terms.heightEnd));
    if (terms.offsetStart !== undefined) addTag(tags, TAG.offsetStart, BigInt(terms.offsetStart));
    if (terms.offsetEnd !== undefined) addTag(tags, TAG.offsetEnd, BigInt(terms.offsetEnd));
  }

  const pointer = premine > 0n ? 1 : null;
  if (pointer !== null) addTag(tags, TAG.pointer, BigInt(pointer));
  const payload = concatBytes(...tags);
  const script = concatBytes(Uint8Array.of(OP_RETURN, OP_13), pushData(payload));
  return { name, commitment: runeCommitment(name), payload, script, pointer };
}

export interface RuneEtchPreflightOptions {
  spec: RuneEtchSpec;
  /** Network whose unlock schedule applies. */
  network?: RuneNetwork;
  /** Block height at which the reveal is expected to confirm. */
  height: number;
}

export interface RuneEtchPreflight {
  ok: boolean;
  network: RuneNetwork;
  height: number;
  rune: {
    name: string;
    display: string;
    value: string;
    spacers: number;
  };
  minimum: {
    name: string;
    value: string;
  };
  unlockHeight: number | null;
  supply: {
    premine: string;
    cap: string;
    amount: string;
    total: string;
    overflow: boolean;
  };
  checks: {
    minimum: boolean;
    unlocked: boolean;
    supply: boolean;
  };
  errors: string[];
}

/**
 * Offline protocol checks for an etch. This deliberately does not build or
 * sign a commit/reveal: it answers whether the name is unlocked at the planned
 * reveal height, meets the sliding minimum, and has a valid, non-overflowing
 * supply.
 */
export function preflightRuneEtch(options: RuneEtchPreflightOptions): RuneEtchPreflight {
  const network = options.network ?? "mainnet";
  const rune = parseRuneName(options.spec.rune);
  // A reserved name is reported by the unlock check below, so only run the
  // remaining etch-format checks for names that can actually be etched.
  if (rune.value < RESERVED_RUNE) encodeEtching(options.spec);
  const minimumValue = minimumRuneAtHeight(network, options.height);
  const minimumMet = rune.value >= minimumValue;
  const unlockHeight = runeUnlockHeight(rune.value, network);
  const unlocked = unlockHeight !== null && unlockHeight <= options.height;

  const premine = options.spec.premine ?? 0n;
  const cap = options.spec.terms?.cap ?? 0n;
  const amount = options.spec.terms?.amount ?? 0n;
  const total = premine + cap * amount;
  const overflow = total > MAX_U128;
  const positive = total > 0n;
  const supplyValid = positive && !overflow;

  const errors: string[] = [];
  const minimumName = formatRuneName(minimumValue);
  if (!minimumMet) {
    errors.push(
      `rune ${rune.display} is below the minimum ${minimumName} for block ${options.height}`,
    );
  }
  if (unlockHeight === null) {
    errors.push(`rune ${rune.display} is reserved and cannot be etched`);
  } else if (!unlocked) {
    errors.push(`rune ${rune.display} unlocks at block ${unlockHeight}, after ${options.height}`);
  }
  if (overflow) {
    errors.push(`supply ${total} overflows uint128`);
  } else if (!positive) {
    errors.push("supply must be greater than zero");
  }

  return {
    ok: errors.length === 0,
    network,
    height: options.height,
    rune: {
      name: rune.name,
      display: rune.display,
      value: rune.value.toString(),
      spacers: rune.spacers,
    },
    minimum: { name: minimumName, value: minimumValue.toString() },
    unlockHeight,
    supply: {
      premine: premine.toString(),
      cap: cap.toString(),
      amount: amount.toString(),
      total: total.toString(),
      overflow,
    },
    checks: {
      minimum: minimumMet,
      unlocked,
      supply: supplyValid,
    },
    errors,
  };
}

/** BIP341 tapleaf hash for a script and leaf version. */
export function tapLeafHash(script: Uint8Array, leafVersion = TAPROOT_LEAF_VERSION): Uint8Array {
  return taggedHash(
    "TapLeaf",
    concatBytes(Uint8Array.of(leafVersion), compactSize(script.length), script),
  );
}

/** Taproot script `<internal-key> OP_CHECKSIG` plus the ord rune envelope. */
export function buildRevealScript(internalPubKey: Uint8Array, commitment: Uint8Array): Uint8Array {
  const envelope = concatBytes(
    Uint8Array.of(OP_FALSE, OP_IF),
    pushData(new TextEncoder().encode("ord")),
    pushData(Uint8Array.of(13)),
    pushData(commitment),
    Uint8Array.of(OP_ENDIF),
  );
  return concatBytes(pushData(internalPubKey), Uint8Array.of(OP_CHECKSIG), envelope);
}

function taprootCommitment(internalPubKey: Uint8Array, revealScript: Uint8Array): TaprootCommitment {
  const leafHash = tapLeafHash(revealScript);
  const tweak = taggedHash("TapTweak", concatBytes(internalPubKey, leafHash));
  const tweakValue = BigInt(`0x${bytesToHex(tweak)}`);
  if (tweakValue >= SECP_N) fail("taproot tweak is outside secp256k1");
  const internal = liftX(internalPubKey);
  const output = internal.add(secp256k1.ProjectivePoint.BASE.multiply(tweakValue));
  const outputKey = pointBytes(output);
  const parity = Number(output.toAffine().y & 1n);
  const controlBlock = concatBytes(Uint8Array.of(TAPROOT_LEAF_VERSION | parity), internalPubKey);
  const scriptPubKey = concatBytes(Uint8Array.of(0x51, 0x20), outputKey);
  return {
    internalPubKey,
    outputKey,
    scriptPubKey,
    address: segwitAddress(outputKey, 1, "bc"),
    leafHash,
    merkleRoot: leafHash,
    controlBlock,
  };
}

function convertBits(values: number[], from: number, to: number, pad: boolean): number[] {
  let accumulator = 0;
  let bits = 0;
  const output: number[] = [];
  const max = (1 << to) - 1;
  for (const value of values) {
    accumulator = (accumulator << from) | value;
    bits += from;
    while (bits >= to) {
      bits -= to;
      output.push((accumulator >> bits) & max);
    }
  }
  if (pad && bits > 0) output.push((accumulator << (to - bits)) & max);
  else if (!pad && (bits >= from || ((accumulator << (to - bits)) & max) !== 0)) {
    fail("invalid bech32 padding");
  }
  return output;
}

function hrpExpand(hrp: string): number[] {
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

function segwitAddress(program: Uint8Array, version: number, hrp: string): string {
  const words = [version, ...convertBits([...program], 8, 5, true)];
  const values = [...hrpExpand(hrp), ...words, 0, 0, 0, 0, 0, 0];
  const polymod = bech32Polymod(values) ^ BECH32M_CONST;
  const checksum = Array.from({ length: 6 }, (_, index) =>
    BECH32_CHARSET[(polymod >> (5 * (5 - index))) & 31]!,
  );
  return `${hrp}1${words.map((value) => BECH32_CHARSET[value]!).join("")}${checksum.join("")}`;
}

function privateKeyBytes(value: string | Uint8Array, field = "internalPrivateKey"): Uint8Array {
  const bytes = typeof value === "string" ? hexToBytes(value) : value;
  if (bytes.length !== 32) fail(`${field} must be 32 bytes`);
  const n = BigInt(`0x${bytesToHex(bytes)}`);
  if (n <= 0n || n >= SECP_N) fail(`${field} is outside secp256k1`);
  return bytes;
}

interface TxInput {
  txid: string;
  vout: number;
  sequence: number;
}

interface TxOutput {
  value: bigint;
  script: Uint8Array;
}

function serializeInputs(inputs: TxInput[]): Uint8Array {
  return concatBytes(
    compactSize(inputs.length),
    ...inputs.map((input) =>
      concatBytes(
        hexToBytes(input.txid).reverse(),
        u32(input.vout),
        compactSize(0),
        u32(input.sequence),
      ),
    ),
  );
}

function serializeOutputs(outputs: TxOutput[]): Uint8Array {
  return concatBytes(
    compactSize(outputs.length),
    ...outputs.map((output) => concatBytes(u64(output.value), compactSize(output.script.length), output.script)),
  );
}

function unsignedTx(inputs: TxInput[], outputs: TxOutput[]): Uint8Array {
  return concatBytes(
    u32(2),
    serializeInputs(inputs),
    serializeOutputs(outputs),
    u32(0),
  );
}

function witnessTx(
  inputs: TxInput[],
  outputs: TxOutput[],
  witnesses: readonly (readonly Uint8Array[])[],
): Uint8Array {
  if (witnesses.length !== inputs.length) fail("every input needs a witness stack");
  return concatBytes(
    u32(2),
    Uint8Array.of(0x00, 0x01),
    serializeInputs(inputs),
    serializeOutputs(outputs),
    ...witnesses.map((witness) =>
      concatBytes(
        compactSize(witness.length),
        ...witness.map((item) => concatBytes(compactSize(item.length), item)),
      ),
    ),
    u32(0),
  );
}

function txid(transaction: Uint8Array): string {
  return bytesToHex(sha256(sha256(transaction)).reverse());
}

/** Hash160 = RIPEMD160(SHA256(value)), as P2WPKH uses. */
function hash160(value: Uint8Array): Uint8Array {
  const digest = sha256(value);
  return new Uint8Array(createHash("ripemd160").update(digest).digest());
}

/** Native P2WPKH scriptPubKey: OP_0 <20-byte pubkey hash>. */
function p2wpkhScript(pubkeyHash: Uint8Array): Uint8Array {
  if (pubkeyHash.length !== 20) fail("P2WPKH pubkey hash must be 20 bytes");
  return concatBytes(Uint8Array.of(0x00, 0x14), pubkeyHash);
}

function parsePublicKey(value: string | Uint8Array): Uint8Array {
  const bytes = typeof value === "string" ? hexToBytes(value) : value;
  if (bytes.length !== 33 || (bytes[0] !== 0x02 && bytes[0] !== 0x03)) {
    fail("funding publicKey must be a compressed 33-byte secp256k1 key");
  }
  return bytes;
}

function fundingSigner(funding: RuneEtchFunding): {
  publicKey: Uint8Array;
  scriptPubKey: Uint8Array;
  sign: (sighash: Uint8Array) => Uint8Array;
} {
  let publicKey: Uint8Array;
  let sign: (sighash: Uint8Array) => Uint8Array;

  if (funding.privateKey !== undefined) {
    const key = privateKeyBytes(funding.privateKey, "funding.privateKey");
    publicKey = secp256k1.getPublicKey(key, true);
    if (funding.publicKey !== undefined && bytesToHex(parsePublicKey(funding.publicKey)) !== bytesToHex(publicKey)) {
      fail("funding publicKey does not match privateKey");
    }
    sign = (sighash) => secp256k1.sign(sighash, key).normalizeS().toDERRawBytes();
  } else if (funding.sign !== undefined && funding.publicKey !== undefined) {
    publicKey = parsePublicKey(funding.publicKey);
    sign = funding.sign;
  } else {
    fail("funding needs privateKey or both sign and publicKey for a P2WPKH input");
  }

  const expected = p2wpkhScript(hash160(publicKey));
  if (funding.scriptPubKey !== undefined) {
    const script = typeof funding.scriptPubKey === "string"
      ? hexToBytes(funding.scriptPubKey)
      : funding.scriptPubKey;
    if (!equalBytes(script, expected)) {
      fail("funding scriptPubKey is not the P2WPKH script for publicKey");
    }
  }
  return { publicKey, scriptPubKey: expected, sign };
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

function doubleSha256(value: Uint8Array): Uint8Array {
  return sha256(sha256(value));
}

/** BIP143 P2WPKH sighash for one input of a transaction. */
function p2wpkhSighash(
  inputs: TxInput[],
  outputs: TxOutput[],
  prevout: { txid: string; vout: number; amount: bigint },
  pubkeyHash: Uint8Array,
  inputIndex: number,
): Uint8Array {
  const hashPrevouts = doubleSha256(
    concatBytes(...inputs.map((input) => concatBytes(hexToBytes(input.txid).reverse(), u32(input.vout)))),
  );
  const hashSequence = doubleSha256(
    concatBytes(...inputs.map((input) => u32(input.sequence))),
  );
  const hashOutputs = doubleSha256(
    concatBytes(...outputs.map((output) => concatBytes(u64(output.value), compactSize(output.script.length), output.script))),
  );
  const scriptCode = concatBytes(
    Uint8Array.of(0x19, 0x76, 0xa9, 0x14),
    pubkeyHash,
    Uint8Array.of(0x88, 0xac),
  );
  const input = inputs[inputIndex];
  if (!input) fail("missing funding input for sighash");
  const preimage = concatBytes(
    u32(2),
    hashPrevouts,
    hashSequence,
    hexToBytes(prevout.txid).reverse(),
    u32(prevout.vout),
    scriptCode,
    u64(prevout.amount),
    u32(input.sequence),
    hashOutputs,
    u32(0),
    u32(SIGHASH_ALL),
  );
  return doubleSha256(preimage);
}

/** BIP341 sighash for a taproot script-path input. */
export function taprootScriptPathSighash(
  inputs: TxInput[],
  outputs: TxOutput[],
  prevouts: { txid: string; vout: number; amount: bigint; script: Uint8Array }[],
  inputIndex: number,
  leafHash: Uint8Array,
  options: { version?: number; lockTime?: number; sighashType?: number } = {},
): Uint8Array {
  const previous = prevouts[inputIndex];
  const input = inputs[inputIndex];
  if (!previous || !input) fail("missing prevout for reveal input");
  const version = options.version ?? 2;
  const lockTime = options.lockTime ?? 0;
  const sighashType = checkSighashType(options.sighashType ?? SIGHASH_DEFAULT);
  if (!Number.isInteger(version) || version < 0 || version > 0xffffffff) fail("version must be a uint32");
  if (!Number.isInteger(lockTime) || lockTime < 0 || lockTime > 0xffffffff) fail("lockTime must be a uint32");
  const anyoneCanPay = (sighashType & SIGHASH_ANYONECANPAY) !== 0;
  const outputType = sighashType & 0x03;
  const singleOutput = outputType === SIGHASH_SINGLE ? outputs[inputIndex] : undefined;
  if (outputType === SIGHASH_SINGLE && !singleOutput) {
    fail("SIGHASH_SINGLE has no corresponding output");
  }

  // BIP341 uses single SHA256 for the transaction sub-hashes. Only TapLeaf,
  // TapBranch, TapTweak and TapSighash use tagged hashes.
  const parts: Uint8Array[] = [Uint8Array.of(sighashType), u32(version), u32(lockTime)];
  if (!anyoneCanPay) {
    parts.push(
      sha256(
        concatBytes(...prevouts.map((prevout) => concatBytes(hexToBytes(prevout.txid).reverse(), u32(prevout.vout)))),
      ),
      sha256(concatBytes(...prevouts.map((prevout) => u64(prevout.amount)))),
      sha256(
        concatBytes(...prevouts.map((prevout) => concatBytes(compactSize(prevout.script.length), prevout.script))),
      ),
      sha256(concatBytes(...inputs.map((input) => u32(input.sequence)))),
    );
  }
  if (outputType !== SIGHASH_NONE && outputType !== SIGHASH_SINGLE) {
    parts.push(
      sha256(
        concatBytes(...outputs.map((output) => concatBytes(u64(output.value), compactSize(output.script.length), output.script))),
      ),
    );
  }
  parts.push(Uint8Array.of(0x02)); // script path, ext_flag = 1, no annex
  if (anyoneCanPay) {
    parts.push(
      hexToBytes(previous.txid).reverse(),
      u32(previous.vout),
      u64(previous.amount),
      compactSize(previous.script.length),
      previous.script,
      u32(input.sequence),
    );
  } else {
    parts.push(u32(inputIndex));
  }
  if (singleOutput) {
    parts.push(
      sha256(concatBytes(u64(singleOutput.value), compactSize(singleOutput.script.length), singleOutput.script)),
    );
  }
  parts.push(leafHash, Uint8Array.of(0x00), u32(0xffffffff)); // key version, codeseparator
  return taggedHash("TapSighash", concatBytes(Uint8Array.of(0x00), ...parts));
}

/** True when a tapscript contains a data push equal to the rune commitment. */
export function tapscriptCommitsToRune(script: Uint8Array, commitment: Uint8Array): boolean {
  for (let index = 0; index < script.length;) {
    const opcode = script[index]!;
    index += 1;
    let length: number | null = null;
    if (opcode <= 75) length = opcode;
    else if (opcode === 0x4c && index < script.length) {
      length = script[index]!;
      index += 1;
    } else if (opcode === 0x4d && index + 1 < script.length) {
      length = script[index]! | (script[index + 1]! << 8);
      index += 2;
    } else if (opcode === 0x4e && index + 3 < script.length) {
      length = script[index]! | (script[index + 1]! << 8) | (script[index + 2]! << 16) | (script[index + 3]! << 24);
      index += 4;
    }
    if (length === null) continue;
    if (index + length > script.length) return false;
    const push = script.slice(index, index + length);
    index += length;
    if (push.length === commitment.length && push.every((byte, i) => byte === commitment[i])) return true;
  }
  return false;
}

/** Check a reveal witness; the spent output must be taproot and mature. */
export function witnessCommitsToRune(
  witness: Uint8Array[],
  commitment: Uint8Array,
  options: { isTaproot: boolean; confirmations: number },
): boolean {
  if (!options.isTaproot || options.confirmations < COMMIT_CONFIRMATIONS) return false;
  if (witness.length < 2) return false;
  return tapscriptCommitsToRune(witness[witness.length - 2]!, commitment);
}

/** Decode the Runestone tag/value stream for inspection. */
export function decodeRunestone(payload: Uint8Array): {
  flags: number;
  etching: {
    rune?: bigint;
    divisibility?: number;
    spacers?: number;
    symbol?: number;
    premine?: bigint;
    terms?: RuneEtchTerms;
  } | null;
  pointer: number | null;
} {
  const values: bigint[] = [];
  for (let index = 0; index < payload.length;) {
    let value = 0n;
    let shift = 0n;
    while (true) {
      if (index >= payload.length) fail("truncated runestone varint");
      const byte = payload[index]!;
      index += 1;
      value |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) break;
      shift += 7n;
    }
    values.push(value);
  }
  let flags = 0;
  let etching: {
    rune?: bigint;
    divisibility?: number;
    spacers?: number;
    symbol?: number;
    premine?: bigint;
    terms?: RuneEtchTerms;
  } | null = null;
  let pointer: number | null = null;
  for (let index = 0; index + 1 < values.length; index += 2) {
    const tag = Number(values[index]!);
    const value = values[index + 1]!;
    if (tag === TAG.flags) {
      flags = Number(value);
      etching ??= {};
      continue;
    }
    if (etching === null) continue;
    switch (tag) {
      case TAG.rune: etching.rune = value; break;
      case TAG.divisibility: etching.divisibility = Number(value); break;
      case TAG.spacers: etching.spacers = Number(value); break;
      case TAG.symbol: etching.symbol = Number(value); break;
      case TAG.premine: etching.premine = value; break;
      case TAG.amount:
      case TAG.cap:
      case TAG.heightStart:
      case TAG.heightEnd:
      case TAG.offsetStart:
      case TAG.offsetEnd: {
        etching.terms ??= {};
        const key = tag === TAG.amount ? "amount"
          : tag === TAG.cap ? "cap"
            : tag === TAG.heightStart ? "heightStart"
              : tag === TAG.heightEnd ? "heightEnd"
                : tag === TAG.offsetStart ? "offsetStart"
                  : "offsetEnd";
        (etching.terms as Record<string, bigint | number>)[key] = key === "amount" || key === "cap" ? value : Number(value);
        break;
      }
      case TAG.pointer: pointer = Number(value); break;
      default: break;
    }
  }
  return { flags, etching, pointer };
}

function estimateRevealVsize(
  script: Uint8Array,
  controlBlock: Uint8Array,
  outputs: readonly TxOutput[],
  signatureBytes: number,
): number {
  // One input plus the runestone output and any premine output. The estimate
  // only prices the reveal; the caller can override revealFee explicitly.
  const outputBytes = outputs.reduce(
    (total, output) =>
      total + 8 + compactSize(output.script.length).length + output.script.length,
    0,
  );
  const base = 4 + 1 + 41 + 1 + outputBytes + 4;
  const witness = 1 + (1 + signatureBytes) + (1 + script.length) + (1 + controlBlock.length) + 2;
  return Math.ceil((base * 4 + witness) / 4);
}

/** Build a complete, signed commit/reveal plan for one etching. */
export function planRuneEtch(options: RuneEtchPlanOptions): RuneEtchPlan {
  const key = privateKeyBytes(options.internalPrivateKey);
  const internalPubKey = schnorr.getPublicKey(key);
  const encoding = encodeEtching(options.spec);
  const revealScript = buildRevealScript(internalPubKey, encoding.commitment);
  const taproot = taprootCommitment(internalPubKey, revealScript);
  const network = options.network === "testnet" ? "tb" : "bc";
  const address = segwitAddress(taproot.outputKey, 1, network);
  taproot.address = address;

  const postage = options.postage ?? 10_000n;
  if (postage <= 0n) fail("postage must be positive");
  const premine = options.spec.premine ?? 0n;
  const revealOutputs: TxOutput[] = [{ value: 0n, script: encoding.script }];
  if (premine > 0n) {
    revealOutputs.push({ value: postage, script: options.changeScript });
  }
  if (revealOutputs[0]!.script.length > MAX_OP_RETURN_SCRIPT) {
    fail("runestone output exceeds the standard OP_RETURN size");
  }

  const feeRate = options.feeRate ?? 1;
  if (!Number.isFinite(feeRate) || feeRate <= 0) fail("feeRate must be positive");
  const sighashType = checkSighashType(options.sighashType ?? SIGHASH_DEFAULT);
  const signatureBytes = sighashType === SIGHASH_DEFAULT ? 64 : 65;
  const estimatedVsize = estimateRevealVsize(
    revealScript,
    taproot.controlBlock,
    revealOutputs,
    signatureBytes,
  );
  const revealFee = options.revealFee ?? BigInt(Math.ceil(estimatedVsize * feeRate));
  if (revealFee <= 0n) fail("revealFee must be positive");

  // Keep the commit output above Bitcoin's dust floor even when the reveal
  // has no premine output. Any excess in the commit becomes miner fee on the
  // reveal, so reveal.fee reports the amount actually left after outputs.
  const commitValue = (premine > 0n ? postage : 0n) + revealFee;
  const commitAmount = commitValue < 330n ? 330n : commitValue;
  const actualRevealFee = commitAmount - (premine > 0n ? postage : 0n);

  const funding = options.funding;
  if (typeof funding.txid !== "string" || !/^[0-9a-f]{64}$/i.test(funding.txid)) {
    fail("funding txid must be 32 bytes of hex");
  }
  if (!Number.isInteger(funding.vout) || funding.vout < 0 || funding.vout > 0xffffffff) {
    fail("funding vout must be a uint32");
  }
  if (funding.amount <= 0n) fail("funding amount must be positive");
  const signer = fundingSigner(funding);
  const fundingInput: TxInput = {
    txid: funding.txid,
    vout: funding.vout,
    sequence: 0xfffffffd,
  };
  const pubkeyHash = hash160(signer.publicKey);

  const buildCommit = (fee: bigint): {
    outputs: TxOutput[];
    hex: string;
    txid: string;
    change: bigint;
    vsize: number;
    witness: Uint8Array[];
    signatureValid: boolean;
  } => {
    const change = funding.amount - commitAmount - fee;
    if (change < 0n) fail("funding amount cannot cover the commit value and fee");
    const outputs: TxOutput[] = [{ value: commitAmount, script: taproot.scriptPubKey }];
    if (change > 0n) outputs.push({ value: change, script: options.changeScript });

    const sighash = p2wpkhSighash(
      [fundingInput],
      outputs,
      { txid: funding.txid, vout: funding.vout, amount: funding.amount },
      pubkeyHash,
      0,
    );
    const signature = signer.sign(sighash);
    let signatureValid = false;
    try {
      const parsed = secp256k1.Signature.fromDER(signature);
      signatureValid = !parsed.hasHighS() && secp256k1.verify(parsed, sighash, signer.publicKey);
    } catch {
      signatureValid = false;
    }
    if (!signatureValid) fail("funding signature does not verify for the commit input");

    const witness = [concatBytes(signature, Uint8Array.of(SIGHASH_ALL)), signer.publicKey];
    const signed = witnessTx([fundingInput], outputs, [witness]);
    // A segwit txid hashes the stripped transaction, which is exactly the
    // unsigned form for a P2WPKH input with an empty scriptSig.
    const stripped = unsignedTx([fundingInput], outputs);
    const vsize = Math.ceil((stripped.length * 3 + signed.length) / 4);
    return {
      outputs,
      hex: bytesToHex(signed),
      txid: txid(stripped),
      change,
      vsize,
      witness,
      signatureValid,
    };
  };

  // The signature length can shift the fee by a byte, so converge on the fee
  // that produces a transaction of exactly that vsize at the requested rate.
  let commitFee = BigInt(Math.max(1, Math.ceil(140 * feeRate)));
  let commit: ReturnType<typeof buildCommit> | null = null;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    commit = buildCommit(commitFee);
    const target = BigInt(Math.ceil(commit.vsize * feeRate));
    if (target === commitFee) break;
    commitFee = target;
    if (attempt === 7) fail("commit fee did not converge for the signed transaction");
  }
  if (!commit) fail("commit transaction could not be built");

  const commitTxid = commit.txid;
  const revealInput: TxInput = { txid: commitTxid, vout: 0, sequence: 5 };
  const revealUnsigned = unsignedTx([revealInput], revealOutputs);
  const sighash = taprootScriptPathSighash(
    [revealInput],
    revealOutputs,
    [{ txid: commitTxid, vout: 0, amount: commitAmount, script: taproot.scriptPubKey }],
    0,
    taproot.leafHash,
    { sighashType },
  );
  const signature = schnorr.sign(sighash, key);
  const signatureValid = schnorr.verify(signature, sighash, internalPubKey);
  const witnessSignature =
    sighashType === SIGHASH_DEFAULT
      ? signature
      : concatBytes(signature, Uint8Array.of(sighashType));
  const witness = [witnessSignature, revealScript, taproot.controlBlock];
  const revealTx = witnessTx([revealInput], revealOutputs, [witness]);

  return {
    encoding,
    taproot,
    commit: {
      txid: commitTxid,
      hex: commit.hex,
      amount: commitAmount,
      fee: commitFee,
      change: commit.change,
      vout: 0,
      vsize: commit.vsize,
      witness: commit.witness.map(bytesToHex),
      signatureValid: commit.signatureValid,
    },
    reveal: {
      txid: txid(revealUnsigned),
      hex: bytesToHex(revealTx),
      fee: actualRevealFee,
      vsize: estimatedVsize,
      witness: witness.map(bytesToHex),
    },
    revealScript,
    committed: tapscriptCommitsToRune(revealScript, encoding.commitment),
    signatureValid,
  };
}

export const RUNE_ETCH_COMMIT_CONFIRMATIONS = COMMIT_CONFIRMATIONS;
