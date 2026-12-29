import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createWatchOnlyAddressProvider,
  WatchOnlyAddressGenerator,
} from "../src/bitcoin-watch-only.ts";
import {
  base58Decode,
  base58Encode,
  concatBytes,
  sha256,
} from "../src/crypto.ts";
import { ChainError } from "../src/errors.ts";

// BIP84 test vector: account m/84'/0'/0' for the "abandon ... about" mnemonic.
const ZPUB =
  "zpub6rFR7y4Q2AijBEqTUquhVz398htDFrtymD9xYYfG1m4wAcvPhXNfE3EfH1r1ADqtfSdVCToUG868RvUUkgDKf31mGDtKsAYz2oz2AGutZYs";
const ADDRESS_0 = "bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu";
const ADDRESS_1 = "bc1qnjg0jd8228aq7egyzacy8cys3knf9xvrerkf9g";

function reencodeVersion(source: string, version: number): string {
  const raw = base58Decode(source);
  const payload = raw.subarray(0, 78);
  const body = concatBytes(
    Uint8Array.from([
      (version >>> 24) & 0xff,
      (version >>> 16) & 0xff,
      (version >>> 8) & 0xff,
      version & 0xff,
    ]),
    payload.subarray(4),
  );
  const checksum = sha256(sha256(body)).subarray(0, 4);
  return base58Encode(concatBytes(body, checksum));
}

function expectBadXpub(check: () => unknown, message: RegExp): void {
  assert.throws(check, (error: unknown) => {
    assert.ok(error instanceof ChainError);
    assert.equal(error.code, "bad_xpub");
    assert.match(error.message, message);
    return true;
  });
}

test("derives BIP84 native SegWit addresses from a watch-only zpub or xpub", () => {
  const zpubGenerator = new WatchOnlyAddressGenerator(ZPUB);
  assert.equal(zpubGenerator.addressAt(0), ADDRESS_0);
  assert.equal(zpubGenerator.addressAt(1), ADDRESS_1);

  const xpub = reencodeVersion(ZPUB, 0x0488b21e);
  const xpubGenerator = new WatchOnlyAddressGenerator(xpub);
  assert.equal(xpubGenerator.xpub, xpub);
  assert.equal(xpubGenerator.addressAt(0), ADDRESS_0);
  assert.equal(xpubGenerator.addressAt(1), ADDRESS_1);
});

test("skips already used addresses, including after a restart", () => {
  const fresh = new WatchOnlyAddressGenerator(ZPUB);
  assert.equal(fresh.next(new Set()), ADDRESS_0);
  assert.equal(fresh.next(new Set()), ADDRESS_1);

  const third = new WatchOnlyAddressGenerator(ZPUB).addressAt(2);
  assert.notEqual(third, ADDRESS_0);
  assert.notEqual(third, ADDRESS_1);

  const restarted = new WatchOnlyAddressGenerator(ZPUB);
  assert.equal(restarted.next(new Set([ADDRESS_0, ADDRESS_1])), third);

  const provider = createWatchOnlyAddressProvider(ZPUB);
  assert.equal(provider(new Set([ADDRESS_0])), ADDRESS_1);
  assert.equal(provider(new Set([ADDRESS_0])), third);
});

test("rejects private, testnet, ypub, malformed and tampered watch-only keys", () => {
  expectBadXpub(
    () => new WatchOnlyAddressGenerator(reencodeVersion(ZPUB, 0x0488ade4)),
    /private key/,
  );
  expectBadXpub(
    () => new WatchOnlyAddressGenerator(reencodeVersion(ZPUB, 0x043587cf)),
    /testnet key/,
  );
  expectBadXpub(
    () => new WatchOnlyAddressGenerator(reencodeVersion(ZPUB, 0x049d7cb2)),
    /ypub/,
  );
  expectBadXpub(
    () => new WatchOnlyAddressGenerator(reencodeVersion(ZPUB, 0x01020304)),
    /unsupported watch-only xpub version/,
  );
  expectBadXpub(() => new WatchOnlyAddressGenerator("  "), /watch-only xpub or zpub is required/);
  expectBadXpub(() => new WatchOnlyAddressGenerator("not-an-xpub"), /invalid watch-only xpub/);

  const last = ZPUB.at(-1)!;
  const replacement = last === "s" ? "r" : "s";
  const tampered = `${ZPUB.slice(0, -1)}${replacement}`;
  expectBadXpub(() => new WatchOnlyAddressGenerator(tampered), /watch-only xpub/);
});
