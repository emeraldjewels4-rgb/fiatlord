import assert from "node:assert/strict";
import { test } from "node:test";
import {
  addressFromPublicKey,
  base58Decode,
  base58Encode,
  decodePrivateKey,
  doubleSha256Hex,
  EMPTY_MERKLE_ROOT,
  encodePrivateKey,
  generateKeyPair,
  isValidAddress,
  merkleRoot,
  parsePrivateKeyObject,
  publicKeyFromPrivate,
  sha256,
  sha256Hex,
  sign,
  verify,
} from "../src/crypto.ts";

test("a generated key pair yields a valid, self-certifying address", () => {
  const pair = generateKeyPair();
  assert.equal(pair.publicKey, publicKeyFromPrivate(pair.privateKey));
  assert.equal(addressFromPublicKey(pair.publicKey), pair.address);
  assert.equal(isValidAddress(pair.address), true);
  assert.match(pair.address, /^fl/);
});

test("addresses reject a flipped checksum character", () => {
  const { address } = generateKeyPair();
  const last = address.slice(-1);
  const swapped = last === "2" ? "3" : "2";
  assert.equal(isValidAddress(address.slice(0, -1) + swapped), false);
});

test("signatures verify only for the signed message", () => {
  const pair = generateKeyPair();
  const message = "transfer 10 LVR to someone";
  const signature = sign(message, pair.privateKey);

  assert.equal(verify(pair.publicKey, message, signature), true);
  assert.equal(verify(pair.publicKey, `${message} `, signature), false);
  // Flip the first hex digit to a different one: replacing it with a fixed
  // character made this test pass by accident whenever it already matched.
  const flipped = `${signature[0] === "0" ? "1" : "0"}${signature.slice(1)}`;
  assert.equal(verify(pair.publicKey, message, flipped), false);

  const other = generateKeyPair();
  assert.equal(verify(other.publicKey, message, signature), false);
});

test("private keys round trip through the exported codec", () => {
  const pair = generateKeyPair();
  const pkcs8 = decodePrivateKey(pair.privateKey);

  assert.equal(encodePrivateKey(pkcs8), pair.privateKey);
  assert.equal(parsePrivateKeyObject(pair.privateKey).asymmetricKeyType, "ed25519");
  assert.throws(() => decodePrivateKey(`${pair.privateKey.slice(0, -2)}11`), /checksum/);
});

test("double sha256 is sha256 applied twice", () => {
  assert.equal(doubleSha256Hex("loveriver-entangle"), sha256Hex(sha256("loveriver-entangle")));
  assert.notEqual(doubleSha256Hex("loveriver-entangle"), sha256Hex("loveriver-entangle"));
});

test("base58 round trips including leading zero bytes", () => {
  const bytes = new Uint8Array([0, 0, 1, 2, 3, 255, 0, 42]);
  assert.deepEqual(base58Decode(base58Encode(bytes)), bytes);
  assert.equal(base58Encode(new Uint8Array()), "");
});

test("merkle roots cover every transaction", () => {
  const hashes = [sha256Hex("a"), sha256Hex("b"), sha256Hex("c")];
  const root = merkleRoot(hashes);
  assert.match(root, /^[0-9a-f]{64}$/);
  assert.notEqual(root, merkleRoot([...hashes].reverse()));
  assert.equal(merkleRoot([]), EMPTY_MERKLE_ROOT);
  assert.equal(merkleRoot([hashes[0]!]), hashes[0]);
});
