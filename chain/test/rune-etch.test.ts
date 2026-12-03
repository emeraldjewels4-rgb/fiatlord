import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { schnorr, secp256k1 } from "@noble/curves/secp256k1";
import { bytesToHex, hexToBytes, sha256 } from "../src/crypto.ts";
import {
  decodeRunestone,
  encodeEtching,
  formatRuneName,
  minimumRuneAtHeight,
  parseRuneName,
  planRuneEtch,
  preflightRuneEtch,
  runeCommitment,
  runeUnlockHeight,
  tapLeafHash,
  taprootScriptPathSighash,
  witnessCommitsToRune,
} from "../src/rune-etch.ts";

const KEY = "11".repeat(32);
const FUNDING_KEY = "33".repeat(32);
const CHANGE_SCRIPT = new Uint8Array([0x00, 0x14, ...new Uint8Array(20).fill(1)]);

interface ParsedTransaction {
  version: number;
  locktime: number;
  inputs: { txid: string; vout: number; script: Uint8Array; sequence: number }[];
  outputs: { value: bigint; script: Uint8Array }[];
  witnesses: Uint8Array[][];
  stripped: Uint8Array;
  raw: Uint8Array;
}

function readU32(bytes: Uint8Array, offset: number): number {
  return (
    bytes[offset]! |
    (bytes[offset + 1]! << 8) |
    (bytes[offset + 2]! << 16) |
    (bytes[offset + 3]! << 24)
  ) >>> 0;
}

function readVarInt(bytes: Uint8Array, offset: number): { value: number; next: number } {
  const first = bytes[offset]!;
  if (first < 0xfd) return { value: first, next: offset + 1 };
  if (first === 0xfd) return { value: bytes[offset + 1]! | (bytes[offset + 2]! << 8), next: offset + 3 };
  if (first === 0xfe) return { value: readU32(bytes, offset + 1), next: offset + 5 };
  const low = readU32(bytes, offset + 1);
  const high = readU32(bytes, offset + 5);
  return { value: low + high * 2 ** 32, next: offset + 9 };
}

function readU64(bytes: Uint8Array, offset: number): bigint {
  let value = 0n;
  for (let index = 7; index >= 0; index -= 1) value = (value << 8n) | BigInt(bytes[offset + index]!);
  return value;
}

function parsePrevout(hex: string): { amount: bigint; script: Uint8Array } {
  const bytes = hexToBytes(hex);
  const amount = readU64(bytes, 0);
  const scriptLength = readVarInt(bytes, 8);
  const scriptEnd = scriptLength.next + scriptLength.value;
  if (scriptEnd !== bytes.length) throw new Error("malformed prevout fixture");
  return { amount, script: bytes.subarray(scriptLength.next, scriptEnd) };
}

function parseTransaction(hex: string): ParsedTransaction {
  const raw = hexToBytes(hex);
  let offset = 0;
  const version = readU32(raw, offset);
  const versionBytes = raw.subarray(offset, offset + 4);
  offset += 4;
  const segwit = raw[offset] === 0x00 && raw[offset + 1] === 0x01;
  if (segwit) offset += 2;

  const inputStart = offset;
  const inputCount = readVarInt(raw, offset);
  offset = inputCount.next;
  const inputs: ParsedTransaction["inputs"] = [];
  for (let index = 0; index < inputCount.value; index += 1) {
    const txid = bytesToHex(raw.subarray(offset, offset + 32).reverse());
    offset += 32;
    const vout = readU32(raw, offset);
    offset += 4;
    const scriptLength = readVarInt(raw, offset);
    offset = scriptLength.next;
    const script = raw.subarray(offset, offset + scriptLength.value);
    offset += scriptLength.value;
    const sequence = readU32(raw, offset);
    offset += 4;
    inputs.push({ txid, vout, script, sequence });
  }

  const outputStart = offset;
  const outputCount = readVarInt(raw, offset);
  offset = outputCount.next;
  const outputs: ParsedTransaction["outputs"] = [];
  for (let index = 0; index < outputCount.value; index += 1) {
    const valueBytes = raw.subarray(offset, offset + 8);
    let value = 0n;
    for (let byte = 7; byte >= 0; byte -= 1) value = (value << 8n) | BigInt(valueBytes[byte]!);
    offset += 8;
    const scriptLength = readVarInt(raw, offset);
    offset = scriptLength.next;
    const script = raw.subarray(offset, offset + scriptLength.value);
    offset += scriptLength.value;
    outputs.push({ value, script });
  }
  const outputEnd = offset;

  const witnesses: Uint8Array[][] = [];
  if (segwit) {
    for (let index = 0; index < inputs.length; index += 1) {
      const itemCount = readVarInt(raw, offset);
      offset = itemCount.next;
      const items: Uint8Array[] = [];
      for (let item = 0; item < itemCount.value; item += 1) {
        const length = readVarInt(raw, offset);
        offset = length.next;
        items.push(raw.subarray(offset, offset + length.value));
        offset += length.value;
      }
      witnesses.push(items);
    }
  }

  const locktimeBytes = raw.subarray(offset, offset + 4);
  const locktime = readU32(raw, offset);
  offset += 4;
  if (offset !== raw.length) throw new Error(`trailing bytes in transaction: ${raw.length - offset}`);

  // Segwit txid hashes version, inputs, outputs and locktime, without marker,
  // flag or witness data.
  const stripped = concatTest(versionBytes, raw.subarray(inputStart, outputStart), raw.subarray(outputStart, outputEnd), locktimeBytes);
  return { version, locktime, inputs, outputs, witnesses, stripped, raw };
}

function concatTest(...parts: Uint8Array[]): Uint8Array {
  const length = parts.reduce((total, part) => total + part.length, 0);
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function txidOf(stripped: Uint8Array): string {
  return bytesToHex(sha256(sha256(stripped)).reverse());
}

function writeU32(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  bytes[0] = value & 0xff;
  bytes[1] = (value >>> 8) & 0xff;
  bytes[2] = (value >>> 16) & 0xff;
  bytes[3] = (value >>> 24) & 0xff;
  return bytes;
}

function writeU64(value: bigint): Uint8Array {
  const bytes = new Uint8Array(8);
  let rest = value;
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number(rest & 0xffn);
    rest >>= 8n;
  }
  if (rest !== 0n) throw new Error("value does not fit in uint64");
  return bytes;
}

function writeCompactSize(value: number): Uint8Array {
  if (value < 0xfd) return Uint8Array.of(value);
  if (value <= 0xffff) return Uint8Array.of(0xfd, value & 0xff, value >>> 8);
  if (value <= 0xffffffff) return concatTest(Uint8Array.of(0xfe), writeU32(value));
  throw new Error("compact size is too large for this test helper");
}

function hash160Test(value: Uint8Array): Uint8Array {
  return new Uint8Array(createHash("ripemd160").update(sha256(value)).digest());
}

/** Rebuild the P2WPKH BIP143 digest from the parsed transaction itself. */
function bip143P2wpkhSighash(
  transaction: ParsedTransaction,
  prevout: { txid: string; vout: number; amount: bigint },
  publicKey: Uint8Array,
): Uint8Array {
  const input = transaction.inputs[0];
  if (!input) throw new Error("missing commit input");
  const doubleSha256 = (value: Uint8Array) => sha256(sha256(value));
  const hashPrevouts = doubleSha256(
    concatTest(
      ...transaction.inputs.map((item) =>
        concatTest(hexToBytes(item.txid).reverse(), writeU32(item.vout)),
      ),
    ),
  );
  const hashSequence = doubleSha256(
    concatTest(...transaction.inputs.map((item) => writeU32(item.sequence))),
  );
  const hashOutputs = doubleSha256(
    concatTest(
      ...transaction.outputs.map((output) =>
        concatTest(writeU64(output.value), writeCompactSize(output.script.length), output.script),
      ),
    ),
  );
  const scriptCode = concatTest(
    Uint8Array.of(0x19, 0x76, 0xa9, 0x14),
    hash160Test(publicKey),
    Uint8Array.of(0x88, 0xac),
  );
  const preimage = concatTest(
    writeU32(transaction.version),
    hashPrevouts,
    hashSequence,
    hexToBytes(prevout.txid).reverse(),
    writeU32(prevout.vout),
    scriptCode,
    writeU64(prevout.amount),
    writeU32(input.sequence),
    hashOutputs,
    writeU32(transaction.locktime),
    writeU32(0x01), // SIGHASH_ALL
  );
  return doubleSha256(preimage);
}

test("rune names use ord's modified base-26 encoding", () => {
  assert.equal(parseRuneName("A").value, 0n);
  assert.equal(parseRuneName("B").value, 1n);
  assert.equal(parseRuneName("AA").value, 26n);
  assert.equal(parseRuneName("AB").value, 27n);
  assert.equal(parseRuneName("BUFFRUNE").value, 22_625_212_692n);
  assert.equal(bytesToHex(runeCommitment(parseRuneName("BUFFRUNE"))), "1459914405");
  assert.equal(bytesToHex(runeCommitment(parseRuneName("BUFFTEST"))), "b5b8914405");
});

test("minimum rune names match ord's unlock schedule", () => {
  assert.equal(formatRuneName(minimumRuneAtHeight("mainnet", 0)), "AAAAAAAAAAAAA");
  assert.equal(formatRuneName(minimumRuneAtHeight("mainnet", 840_000)), "ZZYZXBRKWXVA");
  assert.equal(formatRuneName(minimumRuneAtHeight("mainnet", 840_001)), "ZZXZUDIVTVQA");
  assert.equal(formatRuneName(minimumRuneAtHeight("mainnet", 1_049_999)), "A");
  assert.equal(formatRuneName(minimumRuneAtHeight("mainnet", 1_050_000)), "A");
  assert.equal(formatRuneName(minimumRuneAtHeight("testnet", 0)), "AAAAAAAAAAAAA");
  assert.equal(formatRuneName(minimumRuneAtHeight("testnet", 2_520_000)), "ZZYZXBRKWXVA");
  assert.equal(formatRuneName(minimumRuneAtHeight("signet", 0)), "ZZYZXBRKWXVA");
  assert.equal(formatRuneName(minimumRuneAtHeight("regtest", 1)), "ZZXZUDIVTVQA");
});

test("unlock heights match ord's inverse schedule", () => {
  const unlock = (name: string, network: "mainnet" | "testnet" | "signet" | "regtest" = "mainnet") =>
    runeUnlockHeight(parseRuneName(name).value, network);

  assert.equal(unlock("A"), 1_049_999);
  assert.equal(unlock("B"), 1_049_326);
  assert.equal(unlock("Z"), 1_033_173);
  assert.equal(unlock("ZZZ"), 997_500);
  assert.equal(unlock("NNNN"), 988_400);
  assert.equal(unlock("ZZZZZZZZZZZZ"), 840_000);
  assert.equal(unlock("ZZYZXBRKWXVA"), 840_000);
  assert.equal(unlock("AAAAAAAAAAAAA"), 0);
  assert.equal(unlock("A", "signet"), 209_999);
  assert.equal(unlock("AAAAAAAAAAAAAAAAAAAAAAAAAAA"), null);
});

test("preflight checks the minimum, unlock height and supply", () => {
  const ok = preflightRuneEtch({
    spec: { rune: "BUFFRUNE", premine: 1_000n, terms: { amount: 1n, cap: 100n } },
    network: "mainnet",
    height: 1_050_000,
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.minimum.name, "A");
  assert.equal(ok.unlockHeight, 926_303);
  assert.equal(ok.supply.total, "1100");
  assert.deepEqual(ok.checks, { minimum: true, unlocked: true, supply: true });
  assert.deepEqual(ok.errors, []);

  const locked = preflightRuneEtch({
    spec: { rune: "A", premine: 1n },
    network: "mainnet",
    height: 840_000,
  });
  assert.equal(locked.ok, false);
  assert.equal(locked.checks.minimum, false);
  assert.equal(locked.checks.unlocked, false);
  assert.ok(locked.errors.some((error) => error.includes("below the minimum")));
  assert.ok(locked.errors.some((error) => error.includes("unlocks at block 1049999")));

  const overflow = preflightRuneEtch({
    spec: { rune: "BUFFRUNE", terms: { amount: (1n << 128n) - 1n, cap: 2n } },
    network: "mainnet",
    height: 1_050_000,
  });
  assert.equal(overflow.ok, false);
  assert.equal(overflow.checks.supply, false);
  assert.equal(overflow.supply.overflow, true);
  assert.ok(overflow.errors.some((error) => error.includes("overflows uint128")));

  const empty = preflightRuneEtch({
    spec: { rune: "BUFFRUNE" },
    network: "mainnet",
    height: 1_050_000,
  });
  assert.equal(empty.ok, false);
  assert.equal(empty.checks.supply, false);
  assert.ok(empty.errors.some((error) => error.includes("greater than zero")));

  const reserved = preflightRuneEtch({
    spec: { rune: "AAAAAAAAAAAAAAAAAAAAAAAAAAA", premine: 1n },
    network: "mainnet",
    height: 1_050_000,
  });
  assert.equal(reserved.ok, false);
  assert.equal(reserved.unlockHeight, null);
  assert.ok(reserved.errors.some((error) => error.includes("reserved")));
});

test("rune spacers round-trip through the name and display form", () => {
  const rune = parseRuneName("BUFF•RUNE");
  assert.equal(rune.name, "BUFFRUNE");
  assert.equal(rune.spacers, 8);
  assert.equal(rune.display, "BUFF•RUNE");
});

test("an etching encodes flags, terms, premine and pointer", () => {
  const etching = encodeEtching({
    rune: "BUFF•RUNE",
    divisibility: 0,
    symbol: "₹",
    premine: 1_000n,
    terms: { amount: 1n, cap: 100n },
    turbo: true,
  });
  assert.equal(etching.script[0], 0x6a);
  assert.equal(etching.script[1], 0x5d);
  assert.equal(etching.pointer, 1);
  const decoded = decodeRunestone(etching.payload);
  assert.equal(decoded.flags, 7); // etching + terms + turbo
  assert.equal(decoded.etching?.rune, 22_625_212_692n);
  assert.equal(decoded.etching?.divisibility, 0);
  assert.equal(decoded.etching?.premine, 1_000n);
  assert.deepEqual(decoded.etching?.terms, { amount: 1n, cap: 100n });
  assert.equal(decoded.pointer, 1);
});

test("the plan combines a taproot commit, Runestone reveal and valid witness", () => {
  const plan = planRuneEtch({
    spec: {
      rune: "BUFF•RUNE",
      divisibility: 0,
      symbol: "₹",
      premine: 1_000n,
      terms: { amount: 1n, cap: 100n },
      turbo: true,
    },
    internalPrivateKey: KEY,
    funding: { txid: "22".repeat(32), vout: 0, amount: 100_000n, privateKey: FUNDING_KEY },
    changeScript: CHANGE_SCRIPT,
    feeRate: 2,
  });

  assert.match(plan.taproot.address, /^bc1p/);
  assert.equal(plan.taproot.scriptPubKey.length, 34);
  assert.equal(plan.commit.txid.length, 64);
  assert.equal(plan.reveal.txid.length, 64);
  assert.equal(plan.commit.hex.slice(8, 12), "0001"); // segwit marker and flag
  assert.equal(plan.commit.hex.slice(12, 14), "01"); // one input
  assert.equal(plan.commit.signatureValid, true);
  assert.equal(plan.commit.witness.length, 2);
  assert.equal(plan.committed, true);
  assert.equal(plan.signatureValid, true);
  assert.equal(plan.reveal.witness.length, 3);
  assert.equal(hexToBytes(plan.reveal.witness[0]!).length, 64);
  assert.equal(hexToBytes(plan.reveal.witness[2]!).length, 33);
  assert.equal(
    witnessCommitsToRune(
      plan.reveal.witness.map((item) => hexToBytes(item)),
      plan.encoding.commitment,
      { isTaproot: true, confirmations: 6 },
    ),
    true,
  );
  assert.equal(
    witnessCommitsToRune(
      plan.reveal.witness.map((item) => hexToBytes(item)),
      plan.encoding.commitment,
      { isTaproot: true, confirmations: 5 },
    ),
    false,
  );
});

test("the plan encodes a non-default sighash in a 65-byte witness and prices it", () => {
  const options = {
    spec: { rune: "BUFFRUNE", premine: 1_000n, terms: { amount: 1n, cap: 10n } },
    internalPrivateKey: KEY,
    funding: {
      txid: "22".repeat(32),
      vout: 0,
      amount: 100_000n,
      privateKey: FUNDING_KEY,
    },
    changeScript: CHANGE_SCRIPT,
    feeRate: 2,
  } as const;
  const base = planRuneEtch(options);
  const plan = planRuneEtch({ ...options, sighashType: 0x03 });
  const signature = hexToBytes(plan.reveal.witness[0]!);

  assert.equal(signature.length, 65);
  assert.equal(signature[64], 0x03);
  assert.equal(plan.signatureValid, true);
  assert.equal(plan.reveal.witness.length, 3);
  assert.equal(hexToBytes(plan.reveal.witness[2]!).length, 33);
  assert.equal(
    witnessCommitsToRune(
      plan.reveal.witness.map((item) => hexToBytes(item)),
      plan.encoding.commitment,
      { isTaproot: true, confirmations: 6 },
    ),
    true,
  );

  const reveal = parseTransaction(plan.reveal.hex);
  const actualVsize = Math.ceil((reveal.stripped.length * 3 + reveal.raw.length) / 4);
  assert.equal(plan.reveal.vsize, actualVsize);
  assert.equal(plan.reveal.fee, BigInt(Math.ceil(actualVsize * 2)));
  assert.equal(plan.reveal.vsize >= base.reveal.vsize, true);
  assert.throws(
    () => planRuneEtch({ ...options, sighashType: 0x04 }),
    /unsupported sighash type/,
  );
});

test("a tampered witness or wrong commitment fails the commit gate", () => {
  const plan = planRuneEtch({
    spec: { rune: "BUFFRUNE" },
    internalPrivateKey: KEY,
    funding: { txid: "22".repeat(32), vout: 0, amount: 50_000n, privateKey: FUNDING_KEY },
    changeScript: CHANGE_SCRIPT,
  });
  const witness = plan.reveal.witness.map((item) => hexToBytes(item));
  assert.equal(
    witnessCommitsToRune(witness, runeCommitment(parseRuneName("BUFFTEST")), {
      isTaproot: true,
      confirmations: 6,
    }),
    false,
  );
  witness[1] = hexToBytes("51");
  assert.equal(
    witnessCommitsToRune(witness, plan.encoding.commitment, {
      isTaproot: true,
      confirmations: 6,
    }),
    false,
  );
});

test("the signed commit's txid is the outpoint the reveal spends", () => {
  const fundingAmount = 100_000n;
  const feeRate = 2;
  const plan = planRuneEtch({
    spec: { rune: "BUFFRUNE", premine: 1_000n, terms: { amount: 1n, cap: 10n } },
    internalPrivateKey: KEY,
    funding: {
      txid: "22".repeat(32),
      vout: 3,
      amount: fundingAmount,
      privateKey: FUNDING_KEY,
    },
    changeScript: CHANGE_SCRIPT,
    feeRate,
  });

  const commit = parseTransaction(plan.commit.hex);
  assert.equal(commit.inputs.length, 1);
  assert.equal(commit.inputs[0]!.txid, "22".repeat(32));
  assert.equal(commit.inputs[0]!.vout, 3);
  assert.equal(commit.inputs[0]!.script.length, 0);
  assert.equal(commit.witnesses.length, 1);
  assert.equal(commit.witnesses[0]!.length, 2);
  assert.equal(commit.witnesses[0]![0]!.length > 68, true);
  assert.equal(commit.witnesses[0]![1]!.length, 33);

  // The parsed commit, not the unsigned template, owns the final txid.
  assert.equal(txidOf(commit.stripped), plan.commit.txid);
  assert.equal(commit.outputs[0]!.value, plan.commit.amount);
  assert.equal(bytesToHex(commit.outputs[0]!.script), bytesToHex(plan.taproot.scriptPubKey));

  const actualVsize = Math.ceil((commit.stripped.length * 3 + commit.raw.length) / 4);
  const actualFee = fundingAmount - commit.outputs.reduce((total, output) => total + output.value, 0n);
  assert.equal(actualVsize, plan.commit.vsize);
  assert.equal(actualFee, plan.commit.fee);
  assert.equal(plan.commit.fee, BigInt(Math.ceil(actualVsize * feeRate)));
  assert.equal(plan.commit.change, fundingAmount - plan.commit.amount - plan.commit.fee);

  // Recompute the commit's BIP143 digest from the parsed transaction and
  // witness, then verify the funding signature independently of the planner's
  // signatureValid flag.
  const fundingPublicKey = secp256k1.getPublicKey(hexToBytes(FUNDING_KEY), true);
  const commitWitness = commit.witnesses[0]!;
  assert.equal(bytesToHex(commitWitness[1]!), bytesToHex(fundingPublicKey));
  const signatureWithType = commitWitness[0]!;
  assert.equal(signatureWithType[signatureWithType.length - 1], 0x01); // SIGHASH_ALL
  const fundingSighash = bip143P2wpkhSighash(
    commit,
    { txid: "22".repeat(32), vout: 3, amount: fundingAmount },
    commitWitness[1]!,
  );
  const fundingSignature = secp256k1.Signature.fromDER(signatureWithType.subarray(0, -1));
  assert.equal(fundingSignature.hasHighS(), false);
  assert.equal(secp256k1.verify(fundingSignature, fundingSighash, commitWitness[1]!), true);
  const wrongAmountSighash = bip143P2wpkhSighash(
    commit,
    { txid: "22".repeat(32), vout: 3, amount: fundingAmount + 1n },
    commitWitness[1]!,
  );
  assert.equal(secp256k1.verify(fundingSignature, wrongAmountSighash, commitWitness[1]!), false);

  const reveal = parseTransaction(plan.reveal.hex);
  assert.equal(reveal.inputs.length, 1);
  assert.equal(reveal.inputs[0]!.txid, plan.commit.txid);
  assert.equal(reveal.inputs[0]!.vout, plan.commit.vout);
  assert.equal(reveal.witnesses[0]!.length, 3);
  assert.equal(
    witnessCommitsToRune(reveal.witnesses[0]!, plan.encoding.commitment, {
      isTaproot: true,
      confirmations: 6,
    }),
    true,
  );
});

test("an external signer can produce the funding witness", () => {
  const fundingKey = hexToBytes(FUNDING_KEY);
  const plan = planRuneEtch({
    spec: { rune: "BUFFRUNE" },
    internalPrivateKey: KEY,
    funding: {
      txid: "44".repeat(32),
      vout: 1,
      amount: 50_000n,
      publicKey: secp256k1.getPublicKey(fundingKey, true),
      sign: (sighash) => secp256k1.sign(sighash, fundingKey).toDERRawBytes(),
    },
    changeScript: CHANGE_SCRIPT,
  });

  assert.equal(plan.commit.signatureValid, true);
  assert.equal(parseTransaction(plan.commit.hex).witnesses[0]!.length, 2);
});

test("the reveal sighash verifies a published BIP341 script-path signature", () => {
  // Bitcoin Core qa-assets/unit_test_data/script_assets_test.json, row
  // "sighash/scriptpath_hashtype_0": unsigned transaction, spent output,
  // signature, tapscript leaf and control block.
  const tx = parseTransaction(
    "0100000001ddb2d1de17f84bb3312c77e5e74a859e98747a5c2b4f50e6647c7a8807bcae70850000000057f30da7019a51c600000000001600140e8e3fbf119e09a5fc3f68e7b55bdfc60c826e0706020000",
  );
  const prevout = hexToBytes("7a0f67010000000022512016fc48af8fffaf17dd21d4db6786ace85d6ce29e1782411bf675e522aab4dcce");
  const amount = readU64(prevout, 0);
  const scriptPubKey = prevout.subarray(9);
  assert.equal(prevout[8], scriptPubKey.length);
  const witness = [
    "b8e59e357c2346aef8739cd1e484db442ba1fd6fdde5f90bfea507673d0595e45c79871c307dc2de988ab4830dd87fe2f1731a07bfb84a913b3209c8995d740a",
    "20e6454fcf98cd3d7a537d3703a89786aa0b8f93cb25cd246a035259bd81963ca1ac",
    "c18c158543cfcd71fa4e0f70f3b3cd15f0a564736002a36d9d3eb2d1831e23ea11",
  ].map(hexToBytes);
  const [signature, leafScript, controlBlock] = witness;
  assert.ok(signature && leafScript && controlBlock);
  assert.equal(signature.length, 64);
  assert.equal(controlBlock[0]! & 0xfe, 0xc0);
  assert.equal(controlBlock.length, 33);

  const leafHash = tapLeafHash(leafScript, controlBlock[0]! & 0xfe);
  const sighash = taprootScriptPathSighash(
    [tx.inputs[0]!],
    tx.outputs,
    [{ txid: tx.inputs[0]!.txid, vout: tx.inputs[0]!.vout, amount, script: scriptPubKey }],
    0,
    leafHash,
    { version: tx.version, lockTime: tx.locktime },
  );

  // The leaf is `<32-byte x-only key> OP_CHECKSIG`; the signature is a
  // 64-byte BIP340 SIGHASH_DEFAULT signature from the published vector.
  assert.equal(leafScript[0], 0x20);
  assert.equal(leafScript[33], 0xac);
  assert.equal(bytesToHex(sighash), "30370cb0c9c17b9241e4124d80e3f1d1de6fe9fdd04fbc58f386a33cd7696a8a");
  assert.equal(schnorr.verify(signature, sighash, leafScript.subarray(1, 33)), true);

  const tampered = signature.slice();
  tampered[0] = tampered[0]! ^ 1;
  assert.equal(schnorr.verify(tampered, sighash, leafScript.subarray(1, 33)), false);
});

test("BIP341 SIGHASH_SINGLE omits unrelated outputs and commits the matching output", () => {
  // Bitcoin Core qa-assets/unit_test_data/script_assets_test.json, row
  // "sighash/scriptpath_hashtype_3": the signature commits to output 0 only.
  const tx = parseTransaction(
    "0100000001ef3d424333772f3a6faf02ee3a3e1549528c323f2d14561fa8a7428994f8c330f000000000eba6094b023f95b10100000000160014e6b66ae0a3ef58ff8fddb11ccd4b38476fb54b8158020000000000001600142518e01f07e65cb73c1c0295f6dcae64b0e3e7d24b000000",
  );
  const spent = parsePrevout(
    "8b67b3010000000022512061756be82e4de96ebc062776069f8156e9e70fa8b1f9c580457a74071381b70f",
  );
  const witness = [
    "cc52327650e36a2eca83ea59b9009405c56c095310618c9e02abad412d7c2960c13caa9d5bb121222984ccb981b5d925e68088d168599e84e37b5f9ab546462b03",
    "2058846598e47111c091fd8bde79c5078b074ce2ec0aa2d1c25e19d22dcc203a1dac",
    "c157dd4844118fa3ab442fda06b7fa7dda5130474186b2bcee7c7fb4bfd9bb3c43",
  ].map(hexToBytes);
  const [signature, leafScript, controlBlock] = witness;
  assert.ok(signature && leafScript && controlBlock);
  assert.equal(tx.inputs.length, 1);
  assert.equal(tx.outputs.length, 2);
  assert.equal(signature.length, 65);
  assert.equal(signature[64], 0x03);
  const rawSignature = signature.subarray(0, 64);

  const input = tx.inputs[0]!;
  const prevouts = [{ txid: input.txid, vout: input.vout, ...spent }];
  const leafHash = tapLeafHash(leafScript, controlBlock[0]! & 0xfe);
  const sighash = taprootScriptPathSighash(tx.inputs, tx.outputs, prevouts, 0, leafHash, {
    version: tx.version,
    lockTime: tx.locktime,
    sighashType: 0x03,
  });
  const publicKey = leafScript.subarray(1, 33);

  assert.equal(schnorr.verify(rawSignature, sighash, publicKey), true);

  const otherOutputChanged = tx.outputs.map((output, index) =>
    index === 1 ? { ...output, value: output.value + 1n } : output,
  );
  const signedOutputChanged = tx.outputs.map((output, index) =>
    index === 0 ? { ...output, value: output.value + 1n } : output,
  );
  assert.equal(
    bytesToHex(
      taprootScriptPathSighash(tx.inputs, otherOutputChanged, prevouts, 0, leafHash, {
        version: tx.version,
        lockTime: tx.locktime,
        sighashType: 0x03,
      }),
    ),
    bytesToHex(sighash),
  );
  assert.notEqual(
    bytesToHex(
      taprootScriptPathSighash(tx.inputs, signedOutputChanged, prevouts, 0, leafHash, {
        version: tx.version,
        lockTime: tx.locktime,
        sighashType: 0x03,
      }),
    ),
    bytesToHex(sighash),
  );
});

test("BIP341 ANYONECANPAY omits other inputs and commits this input's prevout", () => {
  // Bitcoin Core qa-assets/unit_test_data/script_assets_test.json, row
  // "sighash/scriptpath_hashtype_81": input 0 is signed without the other
  // input's prevout, amount, scriptPubKey or sequence.
  const tx = parseTransaction(
    "7adf833502a92dfe4b65a7bee4183a9853bcd600e582fb0ef4d568fcd55776497a9acbc28ceb01000000bf9e609287447e56572b7bf9514ce0399f9569ae114ce38e74e3ffc3fe384adf020b57aeef00000000d62ff98802cce2a2000000000017a9141dfd93168508ec47fa61c3ef08339f580beefe7e875802000000000000160014443290f2a242ecc85ccc736cdd189d591c79e3beffd6f43c",
  );
  const spent = [
    "8d6c3e00000000002251201d76fccd4e33c686530ec7c775a22b12955fa496bfb92a22e12fc9cba8460409",
    "cfb9660000000000225120f40c5394393ae3524546d8a858e2856de82209b3ea6313f73bbd398966d76773",
  ].map(parsePrevout);
  const witness = [
    "2d21b1b7b61b529e4513f603f56fb327112b203e9b68ecef4ecd2fc11aa12571daa6b2ffe022650fa145c2462a1f587869cdf4006aa0b49e603cc439e1e1013e81",
    "20391dcc7e2924162e93a41859b03033bbe72280c7853adbd9255f530af886baedad51",
    "c044bcda7003071b87a57cedb7ee51fffb03e9ded4ea604314a45076a903f1e651",
  ].map(hexToBytes);
  const [signature, leafScript, controlBlock] = witness;
  assert.ok(signature && leafScript && controlBlock);
  assert.equal(tx.inputs.length, 2);
  assert.equal(tx.outputs.length, 2);
  assert.equal(signature.length, 65);
  assert.equal(signature[64], 0x81);
  const rawSignature = signature.subarray(0, 64);

  const prevouts = tx.inputs.map((input, index) => ({
    txid: input.txid,
    vout: input.vout,
    ...spent[index]!,
  }));
  const leafHash = tapLeafHash(leafScript, controlBlock[0]! & 0xfe);
  const sighashFor = (inputs = tx.inputs, outputs = tx.outputs, spentOutputs = prevouts): Uint8Array =>
    taprootScriptPathSighash(inputs, outputs, spentOutputs, 0, leafHash, {
      version: tx.version,
      lockTime: tx.locktime,
      sighashType: 0x81,
    });
  const sighash = sighashFor();
  const publicKey = leafScript.subarray(1, 33);

  assert.equal(schnorr.verify(rawSignature, sighash, publicKey), true);

  const changedOtherInput = prevouts.map((prevout, index) =>
    index === 1 ? { ...prevout, txid: "00".repeat(32) } : prevout,
  );
  const changedSignedInput = prevouts.map((prevout, index) =>
    index === 0 ? { ...prevout, txid: "00".repeat(32) } : prevout,
  );
  const changedOutput = tx.outputs.map((output, index) =>
    index === 0 ? { ...output, value: output.value + 1n } : output,
  );
  assert.equal(bytesToHex(sighashFor(tx.inputs, tx.outputs, changedOtherInput)), bytesToHex(sighash));
  assert.notEqual(bytesToHex(sighashFor(tx.inputs, tx.outputs, changedSignedInput)), bytesToHex(sighash));
  assert.notEqual(bytesToHex(sighashFor(tx.inputs, changedOutput, prevouts)), bytesToHex(sighash));
});

test("BIP341 SIGHASH_NONE ignores every output and commits the signed input", () => {
  // Reuse the valid SIGHASH_SINGLE transaction; this test checks the NONE
  // commitment rules rather than verifying that vector's signature.
  const tx = parseTransaction(
    "0100000001ef3d424333772f3a6faf02ee3a3e1549528c323f2d14561fa8a7428994f8c330f000000000eba6094b023f95b10100000000160014e6b66ae0a3ef58ff8fddb11ccd4b38476fb54b8158020000000000001600142518e01f07e65cb73c1c0295f6dcae64b0e3e7d24b000000",
  );
  const spent = parsePrevout(
    "8b67b3010000000022512061756be82e4de96ebc062776069f8156e9e70fa8b1f9c580457a74071381b70f",
  );
  const witness = [
    "cc52327650e36a2eca83ea59b9009405c56c095310618c9e02abad412d7c2960c13caa9d5bb121222984ccb981b5d925e68088d168599e84e37b5f9ab546462b03",
    "2058846598e47111c091fd8bde79c5078b074ce2ec0aa2d1c25e19d22dcc203a1dac",
    "c157dd4844118fa3ab442fda06b7fa7dda5130474186b2bcee7c7fb4bfd9bb3c43",
  ].map(hexToBytes);
  const [, leafScript, controlBlock] = witness;
  assert.ok(leafScript && controlBlock);
  assert.equal(tx.inputs.length, 1);
  assert.equal(tx.outputs.length, 2);

  const input = tx.inputs[0]!;
  const prevouts = [{ txid: input.txid, vout: input.vout, ...spent }];
  const leafHash = tapLeafHash(leafScript, controlBlock[0]! & 0xfe);
  const sighashFor = (outputs = tx.outputs, spentOutputs = prevouts): Uint8Array =>
    taprootScriptPathSighash(tx.inputs, outputs, spentOutputs, 0, leafHash, {
      version: tx.version,
      lockTime: tx.locktime,
      sighashType: 0x02,
    });
  const sighash = bytesToHex(sighashFor());

  for (const index of [0, 1]) {
    const changed = tx.outputs.map((output, outputIndex) =>
      outputIndex === index ? { ...output, value: output.value + 1n } : output,
    );
    assert.equal(bytesToHex(sighashFor(changed)), sighash);
  }

  const changedInput = prevouts.map((prevout) => ({ ...prevout, txid: "00".repeat(32) }));
  assert.notEqual(bytesToHex(sighashFor(tx.outputs, changedInput)), sighash);
});

test("BIP341 SINGLE|ANYONECANPAY commits only the signed input and matching output", () => {
  // Reuse the valid SIGHASH_ALL|ANYONECANPAY transaction; this test checks the
  // SINGLE|ANYONECANPAY commitment rules rather than verifying that signature.
  const tx = parseTransaction(
    "7adf833502a92dfe4b65a7bee4183a9853bcd600e582fb0ef4d568fcd55776497a9acbc28ceb01000000bf9e609287447e56572b7bf9514ce0399f9569ae114ce38e74e3ffc3fe384adf020b57aeef00000000d62ff98802cce2a2000000000017a9141dfd93168508ec47fa61c3ef08339f580beefe7e875802000000000000160014443290f2a242ecc85ccc736cdd189d591c79e3beffd6f43c",
  );
  const spent = [
    "8d6c3e00000000002251201d76fccd4e33c686530ec7c775a22b12955fa496bfb92a22e12fc9cba8460409",
    "cfb9660000000000225120f40c5394393ae3524546d8a858e2856de82209b3ea6313f73bbd398966d76773",
  ].map(parsePrevout);
  const witness = [
    "2d21b1b7b61b529e4513f603f56fb327112b203e9b68ecef4ecd2fc11aa12571daa6b2ffe022650fa145c2462a1f587869cdf4006aa0b49e603cc439e1e1013e81",
    "20391dcc7e2924162e93a41859b03033bbe72280c7853adbd9255f530af886baedad51",
    "c044bcda7003071b87a57cedb7ee51fffb03e9ded4ea604314a45076a903f1e651",
  ].map(hexToBytes);
  const [, leafScript, controlBlock] = witness;
  assert.ok(leafScript && controlBlock);
  assert.equal(tx.inputs.length, 2);
  assert.equal(tx.outputs.length, 2);

  const prevouts = tx.inputs.map((input, index) => ({
    txid: input.txid,
    vout: input.vout,
    ...spent[index]!,
  }));
  const leafHash = tapLeafHash(leafScript, controlBlock[0]! & 0xfe);
  const sighashFor = (outputs = tx.outputs, spentOutputs = prevouts): Uint8Array =>
    taprootScriptPathSighash(tx.inputs, outputs, spentOutputs, 0, leafHash, {
      version: tx.version,
      lockTime: tx.locktime,
      sighashType: 0x83,
    });
  const sighash = bytesToHex(sighashFor());

  const changedOtherInput = prevouts.map((prevout, index) =>
    index === 1 ? { ...prevout, txid: "00".repeat(32) } : prevout,
  );
  const changedSignedInput = prevouts.map((prevout, index) =>
    index === 0 ? { ...prevout, txid: "00".repeat(32) } : prevout,
  );
  assert.equal(bytesToHex(sighashFor(tx.outputs, changedOtherInput)), sighash);
  assert.notEqual(bytesToHex(sighashFor(tx.outputs, changedSignedInput)), sighash);

  const changedOtherOutput = tx.outputs.map((output, index) =>
    index === 1 ? { ...output, value: output.value + 1n } : output,
  );
  const changedSignedOutput = tx.outputs.map((output, index) =>
    index === 0 ? { ...output, value: output.value + 1n } : output,
  );
  assert.equal(bytesToHex(sighashFor(changedOtherOutput)), sighash);
  assert.notEqual(bytesToHex(sighashFor(changedSignedOutput)), sighash);
});

test("the BIP341 script-path sighash commits to every input and output", () => {
  // Bitcoin Core qa-assets/unit_test_data/script_assets_test.json, row
  // "applic/scriptpath" (`final: true`, input index 1). Unlike the single-input
  // vector above, this transaction has two inputs with different prevout
  // scripts, amounts and sequences, so every BIP341 commitment is populated.
  const tx = parseTransaction(
    "1b2000c4029ee319c82ad45d01ab90620462738ad8304675876a9c8126fec553c9e7e4279a7500000000c363d6829ee319c82ad45d01ab90620462738ad8304675876a9c8126fec553c9e7e4279a0e0100000000b6e6db0263b3a8020000000017a9141329a3b01356aed05bf8a52565f72707ec7008588758020000000000001600146d06f7da680e74be6f76765b98675b1b015e001898000000",
  );
  const spent = [
    "cd872e0100000000434104e13a530d38dbb6ab2fe41e8e3d872084cab6c83b943da9952af473f823bf6d87b115ab115b2944e0839eb11b6fb497f075966696e3d29d56401e5eab1afac6a2ac",
    "b6377d01000000002251208db2c6791772b1854275c750331e7e3df2ebee62e172b1108fa87e5903b9b536",
  ].map(parsePrevout);
  const witness = [
    "07cb3f938fa55a60d6b1635dfe02a7e91315b32d43ebc9f6cab6ed6cddd9c878347bbd11c45c45e48e8b30530930a9cb294f99aa77346f900cc7d40d2c7fd6c0",
    "2050087d5167a4477a4db4864e5c21423ba6e760cacec419cbbfa4fe4588edf6f1ac",
    "c076dbd6b779f60b5205ff15973a8a65d1f778d57d5dae04364a2a309258a4a20146c7eccffefd2d573ec014130e508f0c9963ccebd7830409f7b1b1301725e9fa",
  ].map(hexToBytes);
  const [signature, leafScript, controlBlock] = witness;
  assert.ok(signature && leafScript && controlBlock);
  assert.equal(tx.inputs.length, 2);
  assert.equal(spent.length, 2);
  assert.equal(signature.length, 64);
  assert.equal(leafScript.length, 34);
  assert.equal(leafScript[0], 0x20);
  assert.equal(leafScript[33], 0xac);
  assert.equal(controlBlock[0]! & 0xfe, 0xc0);
  assert.equal(controlBlock.length, 65);

  // The two inputs must actually differ, or this would not exercise the
  // per-input commitments it claims to cover.
  assert.notEqual(spent[0]!.amount, spent[1]!.amount);
  assert.notEqual(bytesToHex(spent[0]!.script), bytesToHex(spent[1]!.script));
  assert.notEqual(tx.inputs[0]!.sequence, tx.inputs[1]!.sequence);
  assert.ok(tx.outputs.length >= 2);

  const prevouts = tx.inputs.map((input, index) => ({
    txid: input.txid,
    vout: input.vout,
    ...spent[index]!,
  }));
  const leafHash = tapLeafHash(leafScript, controlBlock[0]! & 0xfe);
  const sighashFor = (
    inputs = tx.inputs,
    outputs = tx.outputs,
    spentOutputs = prevouts,
  ): Uint8Array =>
    taprootScriptPathSighash(inputs, outputs, spentOutputs, 1, leafHash, {
      version: tx.version,
      lockTime: tx.locktime,
    });
  const sighash = sighashFor();
  const publicKey = leafScript.subarray(1, 33);

  assert.equal(schnorr.verify(signature, sighash, publicKey), true);

  const changedSequence = tx.inputs.map((input, index) =>
    index === 0 ? { ...input, sequence: input.sequence ^ 1 } : input,
  );
  const changedPrevout = prevouts.map((prevout, index) =>
    index === 0 ? { ...prevout, txid: "00".repeat(32) } : prevout,
  );
  const changedAmount = prevouts.map((prevout, index) =>
    index === 0 ? { ...prevout, amount: prevout.amount + 1n } : prevout,
  );
  const changedScript = prevouts.map((prevout, index) => {
    if (index !== 0) return prevout;
    const script = prevout.script.slice();
    script[script.length - 1] = script[script.length - 1]! ^ 1;
    return { ...prevout, script };
  });
  const changedOutputValue = tx.outputs.map((output, index) =>
    index === 0 ? { ...output, value: output.value + 1n } : output,
  );
  const changedOutputScript = tx.outputs.map((output, index) => {
    if (index !== 0) return output;
    const script = output.script.slice();
    script[script.length - 1] = script[script.length - 1]! ^ 1;
    return { ...output, script };
  });

  const tampered = [
    ["prevout", sighashFor(tx.inputs, tx.outputs, changedPrevout)],
    ["amount", sighashFor(tx.inputs, tx.outputs, changedAmount)],
    ["scriptPubKey", sighashFor(tx.inputs, tx.outputs, changedScript)],
    ["sequence", sighashFor(changedSequence)],
    ["output value", sighashFor(tx.inputs, changedOutputValue)],
    ["output script", sighashFor(tx.inputs, changedOutputScript)],
  ] as const;
  for (const [field, changed] of tampered) {
    assert.notEqual(bytesToHex(changed), bytesToHex(sighash), `${field} must change the sighash`);
    assert.equal(schnorr.verify(signature, changed, publicKey), false, `${field} must break the signature`);
  }
});

test("invalid etch parameters fail closed", () => {
  assert.throws(() => parseRuneName("BUFF•"), /cannot end with a spacer/);
  assert.throws(() => parseRuneName("BUFF--RUNE"), /only A-Z/);
  assert.throws(
    () => encodeEtching({ rune: "A", divisibility: 39 }),
    /divisibility must be an integer from 0 to 38/,
  );
  assert.throws(
    () => encodeEtching({ rune: "A".repeat(27) }),
    /rune name is reserved/,
  );
  assert.throws(
    () =>
      planRuneEtch({
        spec: { rune: "A" },
        internalPrivateKey: KEY,
        funding: { txid: "22".repeat(32), vout: 0, amount: 100n, privateKey: FUNDING_KEY },
        changeScript: CHANGE_SCRIPT,
      }),
    /funding amount cannot cover/,
  );
});
