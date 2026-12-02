import assert from "node:assert/strict";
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
