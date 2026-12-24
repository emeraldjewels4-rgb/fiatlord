#!/usr/bin/env node
// Wallet seed-phrase recovery for Loveriver chain wallets.
//
// Chain wallets are ed25519 keys (fl… addresses). This script derives the first
// chain wallet from a BIP39 mnemonic in a fixed, documented way:
//
//   seed        = BIP39 seed of the mnemonic (empty passphrase, 2048 rounds)
//   ed25519 key = the first 32 bytes of that seed, as a PKCS#8 key
//   fl address  = chain address of that ed25519 public key
//   0x address  = the same 20-byte body as the fl address (wallet display form)
//
// A mnemonic created here recovers exactly the key printed here. A mnemonic
// does NOT recover an arbitrary existing key that was not derived from a
// mnemonic: export that key's wallet file and keep it safe instead.
//
// Run from the chain/ directory:
//   node scripts/wallet-recovery.mjs new [--words 12|24] [--out wallet.json] [--label NAME]
//   node scripts/wallet-recovery.mjs import "<mnemonic words>" [--out wallet.json] [--label NAME]
//   node scripts/wallet-recovery.mjs encrypt "<mnemonic words>" --out wallet.keystore.json [--password-env NAME]
//   node scripts/wallet-recovery.mjs decrypt wallet.keystore.json [--out wallet.json] [--password-env NAME]
//   node scripts/wallet-recovery.mjs --help

import { createCipheriv, createDecipheriv, randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { Mnemonic, keccak256 } from "ethers";
import {
  addressFromPublicKey,
  encodePrivateKey,
  publicKeyFromPrivate,
} from "../src/crypto.ts";
import { ethAddressOfChainAddress } from "../src/evm-address.ts";

const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const SCRYPT_N = 32768;
const SCRYPT_R = 8;
const SCRYPT_P = 1;

const HELP = `Wallet seed-phrase recovery (Loveriver chain wallets, ed25519)

Usage:
  node scripts/wallet-recovery.mjs new [--words 12|24] [--out FILE] [--label NAME]
  node scripts/wallet-recovery.mjs import "<mnemonic words>" [--out FILE] [--label NAME]
  node scripts/wallet-recovery.mjs encrypt "<mnemonic words>" --out FILE [--password-env NAME]
  node scripts/wallet-recovery.mjs decrypt FILE [--out FILE] [--password-env NAME]
  node scripts/wallet-recovery.mjs --help

Commands:
  new       Make a new random BIP39 mnemonic (default 24 words) and its chain wallet.
  import    Derive the chain wallet from an existing BIP39 mnemonic.
  encrypt   Write a password-protected keystore that holds the mnemonic.
  decrypt   Read a keystore and print the recovered mnemonic and wallet.

Options:
  --words 12|24        Mnemonic length for "new" (default 24).
  --out FILE           Write a chain wallet JSON (mode 0600) or the keystore file.
  --label NAME         Optional wallet label (1-64 characters, as in the chain CLI).
  --password-env NAME  Environment variable holding the keystore password
                       (default WALLET_PASSWORD). The password is never an argument.

Derivation (chain-key-v1):
  seed        = BIP39 seed of the mnemonic, empty passphrase
  ed25519 key = first 32 bytes of the seed, encoded as PKCS#8
  fl address  = fl… address of the ed25519 public key
  0x address  = the same 20-byte body as the fl address

A mnemonic recovers only keys derived from a mnemonic. It cannot recover an
arbitrary existing private key: back up wallet files for those keys separately.
`;

function fail(message) {
  console.error(`error: ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const options = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--words" || arg === "--out" || arg === "--label" || arg === "--password-env") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) fail(`${arg} needs a value`);
      options[arg.slice(2)] = value;
      i += 1;
    } else if (arg.startsWith("--")) {
      fail(`unknown option ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  return { command: positional.shift() ?? "", positional, options };
}

function normalizePhrase(text) {
  const phrase = text.trim().toLowerCase().replace(/\s+/g, " ");
  if (!phrase) fail("mnemonic is empty");
  try {
    // Validates the word list, word count and checksum.
    return Mnemonic.fromPhrase(phrase).phrase;
  } catch (error) {
    fail(`invalid BIP39 mnemonic: ${error?.message ?? error}`);
  }
}

function validateLabel(label) {
  if (label === undefined) return undefined;
  if (!/^[A-Za-z0-9][A-Za-z0-9 .'-]{0,63}$/.test(label) || label.trim() !== label) {
    fail("--label must be 1-64 printable letters, numbers, spaces, periods, apostrophes or hyphens");
  }
  return label;
}

async function deriveWallet(mnemonic, label) {
  const m = Mnemonic.fromPhrase(mnemonic);
  const seedHex = await m.computeSeed();
  const seed = Buffer.from(seedHex.replace(/^0x/, ""), "hex");
  if (seed.length !== 64) fail("unexpected BIP39 seed length");
  const pkcs8 = Buffer.concat([ED25519_PKCS8_PREFIX, seed.subarray(0, 32)]);
  const privateKey = encodePrivateKey(new Uint8Array(pkcs8));
  const publicKey = publicKeyFromPrivate(privateKey);
  const address = addressFromPublicKey(publicKey);
  const evmAddress = ethAddressOfChainAddress(address);
  return {
    wallet: {
      ...(label === undefined ? {} : { label }),
      version: 1,
      address,
      evmAddress,
      publicKey,
      privateKey,
      createdAt: new Date().toISOString(),
    },
    mnemonic: m.phrase,
  };
}

function writePrivate(path, text, mode) {
  const target = resolve(path);
  writeFileSync(target, text, { encoding: "utf8", mode });
  try {
    chmodSync(target, mode);
  } catch {
    /* best effort on filesystems without POSIX modes */
  }
}

function passwordFromEnv(options) {
  const name = options["password-env"] ?? "WALLET_PASSWORD";
  const password = process.env[name];
  if (!password) fail(`set the keystore password in the ${name} environment variable`);
  return password;
}

function encryptKeystore(record, password) {
  const salt = randomBytes(32);
  const iv = randomBytes(16);
  const key = scryptSync(password, salt, 32, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: 256 * 1024 * 1024 });
  const cipher = createCipheriv("aes-128-ctr", key.subarray(0, 16), iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(record), "utf8"), cipher.final()]);
  const mac = keccak256(Buffer.concat([key.subarray(16, 32), ciphertext]));
  return {
    version: 3,
    id: randomUUID(),
    createdAt: new Date().toISOString(),
    note: "Loveriver chain-key-v1 mnemonic keystore",
    crypto: {
      cipher: "aes-128-ctr",
      cipherparams: { iv: iv.toString("hex") },
      ciphertext: ciphertext.toString("hex"),
      kdf: "scrypt",
      kdfparams: { dklen: 32, n: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, salt: salt.toString("hex") },
      mac,
    },
  };
}

function decryptKeystore(keystore, password) {
  const c = keystore?.crypto;
  if (!c || c.cipher !== "aes-128-ctr" || c.kdf !== "scrypt") fail("unsupported keystore format");
  const p = c.kdfparams ?? {};
  const n = Number(p.n), r = Number(p.r), pp = Number(p.p), dklen = Number(p.dklen);
  if (!Number.isInteger(n) || !Number.isInteger(r) || !Number.isInteger(pp) || dklen < 32) {
    fail("invalid scrypt parameters in keystore");
  }
  // Bound the work factor so a hostile keystore cannot exhaust memory or CPU.
  if (n < 1024 || n > 1 << 20 || r < 1 || r > 32 || pp < 1 || pp > 16) fail("scrypt parameters out of range");
  const salt = Buffer.from(String(p.salt ?? ""), "hex");
  const iv = Buffer.from(String(c.cipherparams?.iv ?? ""), "hex");
  const ciphertext = Buffer.from(String(c.ciphertext ?? ""), "hex");
  if (salt.length === 0 || iv.length !== 16 || ciphertext.length === 0) fail("keystore is truncated");
  const key = scryptSync(password, salt, dklen, { N: n, r, p: pp, maxmem: 1024 * 1024 * 1024 });
  const expected = Buffer.from(String(c.mac ?? "").replace(/^0x/, ""), "hex");
  const actual = Buffer.from(keccak256(Buffer.concat([key.subarray(16, 32), ciphertext])).replace(/^0x/, ""), "hex");
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) fail("wrong password or corrupt keystore");
  const decipher = createDecipheriv("aes-128-ctr", key.subarray(0, 16), iv);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  let record;
  try {
    record = JSON.parse(plaintext);
  } catch {
    fail("keystore plaintext is not JSON");
  }
  if (typeof record?.mnemonic !== "string") fail("keystore does not hold a mnemonic");
  return record;
}

function printResult({ mnemonic, wallet }, options, header) {
  console.log(header);
  console.log(`mnemonic    ${mnemonic}`);
  console.log(`fl address  ${wallet.address}`);
  console.log(`0x address  ${wallet.evmAddress}`);
  console.log(`private key ${wallet.privateKey}`);
  if (options.out) console.log(`wallet file ${resolve(options.out)} (mode 0600)`);
  console.log("");
  console.log("Write the mnemonic down offline. Anyone with it or the private key controls the wallet.");
}

const { command, positional, options } = parseArgs(process.argv.slice(2));
const label = validateLabel(options.label);

if (options.help || command === "" || command === "help") {
  console.log(HELP);
  process.exit(command === "" && !options.help ? 1 : 0);
}

if (command === "new") {
  const words = options.words === undefined ? 24 : Number(options.words);
  if (words !== 12 && words !== 24) fail("--words must be 12 or 24");
  const entropy = randomBytes(words === 12 ? 16 : 32);
  const mnemonic = Mnemonic.fromEntropy(entropy).phrase;
  const result = await deriveWallet(mnemonic, label);
  if (options.out) writePrivate(options.out, `${JSON.stringify(result.wallet, null, 2)}\n`, 0o600);
  printResult(result, options, "New mnemonic wallet:");
} else if (command === "import") {
  if (positional.length === 0) fail("import needs a mnemonic phrase");
  const mnemonic = normalizePhrase(positional.join(" "));
  const result = await deriveWallet(mnemonic, label);
  if (options.out) writePrivate(options.out, `${JSON.stringify(result.wallet, null, 2)}\n`, 0o600);
  printResult(result, options, "Recovered wallet:");
} else if (command === "encrypt") {
  if (positional.length === 0) fail("encrypt needs a mnemonic phrase");
  if (!options.out) fail("encrypt needs --out FILE");
  const mnemonic = normalizePhrase(positional.join(" "));
  const result = await deriveWallet(mnemonic, label);
  const keystore = encryptKeystore({ mnemonic, wallet: result.wallet }, passwordFromEnv(options));
  writePrivate(options.out, `${JSON.stringify(keystore, null, 2)}\n`, 0o600);
  console.log(`Wrote ${resolve(options.out)} (mode 0600).`);
  console.log(`fl address ${result.wallet.address}`);
  console.log(`0x address ${result.wallet.evmAddress}`);
} else if (command === "decrypt") {
  const file = positional[0];
  if (!file) fail("decrypt needs a keystore file");
  let keystore;
  try {
    keystore = JSON.parse(readFileSync(resolve(file), "utf8"));
  } catch (error) {
    fail(`cannot read keystore: ${error?.message ?? error}`);
  }
  const record = decryptKeystore(keystore, passwordFromEnv(options));
  const mnemonic = normalizePhrase(record.mnemonic);
  const result = await deriveWallet(mnemonic, label ?? record.wallet?.label);
  if (options.out) writePrivate(options.out, `${JSON.stringify(result.wallet, null, 2)}\n`, 0o600);
  printResult(result, options, "Decrypted wallet:");
} else {
  fail(`unknown command ${JSON.stringify(command)}; try --help`);
}
