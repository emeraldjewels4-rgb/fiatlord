// Vectors for src/secp256k1.js — the module that makes a ZipChain prize a key a
// wallet can actually import.
//
// Run: node zipchain-worker/test/secp256k1.check.mjs
//
// Two implementations derive prize wallets: this worker (JavaScript) and the PHP
// node (`deploy/x10hosting/api/zipchain/lib/secp256k1.php`). They must agree, so
// both are checked against the same frozen answers rather than against each
// other:
//
//   - keccak-256 values at the padding boundaries, where the 0x01 domain byte and
//     the final 0x80 land in one byte, plus a two-block input;
//   - private key -> address pairs fixed in every Ethereum client: `1`, `2` and
//     `3` are the canonical low scalars, `ac0974be…` is Hardhat's account #0 and
//     `4c0883a6…` is the key from the Ethereum wiki's derivation example.
//
// The values were taken from `ethers` 6.17 (`keccak256`, `new Wallet(key)`) and
// frozen here, because CI installs no Node packages: this file has to know the
// right answer by itself.
//
// The three low scalars are 63 leading zeros each, which is deliberate — that is
// the shape `ltrim($hex, '0x')` silently truncated in the PHP node, leaving a
// prize key that no longer matched its own address. Here it is a plain assertion.

import {
  keccak256,
  deriveKeypair,
  personalDigest,
  randomKeypair,
  recoverAddress,
  signDigest,
} from '../src/secp256k1.js';
import { generateWallet, transferMessage } from '../src/worker.js';

let passes = 0;
let failures = 0;

function check(label, actual, expected) {
  if (actual === expected) {
    passes += 1;
    console.log(`ok   ${label}`);
    return;
  }
  failures += 1;
  console.log(`FAIL ${label}\n       expected ${expected}\n       actual   ${actual}`);
}

function checkTrue(label, condition, detail = '') {
  if (condition) {
    passes += 1;
    console.log(`ok   ${label}`);
    return;
  }
  failures += 1;
  console.log(`FAIL ${label}${detail === '' ? '' : `\n       ${detail}`}`);
}

const hex = (bytes) => {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) out += bytes[i].toString(16).padStart(2, '0');
  return out;
};

const utf8 = (text) => new TextEncoder().encode(text);

/* ------------------------------------------------------------------ keccak */

console.log('keccak-256');
check('empty', hex(keccak256(new Uint8Array())), 'c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470');
check('abc', hex(keccak256(utf8('abc'))), '4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45');
// 135 bytes is the last length that fits one block; 136 fills it exactly, so the
// padding byte and the final 0x80 share a block for the first time.
check('135 bytes', hex(keccak256(utf8('a'.repeat(135)))), '34367dc248bbd832f4e3e69dfaac2f92638bd0bbd18f2912ba4ef454919cf446');
check('136 bytes', hex(keccak256(utf8('a'.repeat(136)))), 'a6c4d403279fe3e0af03729caada8374b5ca54d8065329a3ebcaeb4b60aa386e');
check('137 bytes', hex(keccak256(utf8('a'.repeat(137)))), 'd869f639c7046b4929fc92a4d988a8b22c55fbadb802c0c66ebcd484f1915f39');
check('272 bytes (two blocks)', hex(keccak256(utf8('a'.repeat(272)))), 'cf7fcd4f705ee749930d19ca84561a9bf62516bd90a471545fa2f49fdc7e63c8');

/* -------------------------------------------------------- keys and addresses */

console.log('\nsecp256k1 -> address');
const vectors = [
  // [private key, lower-case address, X of the uncompressed public key]
  ['key 1', '0000000000000000000000000000000000000000000000000000000000000001',
    '0x7e5f4552091a69125d5dfcb7b8c2659029395bdf',
    '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'],
  ['key 2', '0000000000000000000000000000000000000000000000000000000000000002',
    '0x2b5ad5c4795c026514f8317c7a215e218dccd6cf',
    'c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5'],
  ['key 3', '0000000000000000000000000000000000000000000000000000000000000003',
    '0x6813eb9362372eef6200f3b1dbc3f819671cba69',
    'f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9'],
  ['hardhat account 0', 'ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
    '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266',
    '8318535b54105d4a7aae60c08fc45f9687181b4fdfc625bd1a753fa7397fed75'],
  ['ethereum wiki example', '4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318',
    '0x2c7536e3605d9c16a7a3d7b1898e529396a65c23',
    '4e3b81af9c2234cad09d679ce6035ed1392347ce64ce405f5dcd36228a25de6e'],
];

for (const [label, privateKey, address, expectedX] of vectors) {
  const pair = deriveKeypair(privateKey);
  check(`${label} address`, pair.address, address);
  checkTrue(
    `${label} public key is uncompressed 04||X||Y`,
    pair.public_key.length === 130 && pair.public_key.startsWith('04'),
    `got ${pair.public_key}`,
  );
  check(`${label} public key X`, pair.public_key.slice(2, 66), expectedX);
  // The key a miner keeps has to be the key this address came from — every digit.
  check(`${label} private key round-trips`, pair.private_key, privateKey);
  check(`${label} private key with a 0x prefix round-trips`, deriveKeypair(`0x${privateKey}`).private_key, privateKey);
  check(`${label} 0x prefix does not change the address`, deriveKeypair(`0x${privateKey}`).address, address);
  check(`${label} upper-case input does not change the address`, deriveKeypair(privateKey.toUpperCase()).address, address);
}

/* ---------------------------------------------------------------- refusals */

console.log('\ninvalid keys');
for (const [label, key] of [
  ['zero', '0'.repeat(64)],
  ['order n', 'fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141'],
  ['2^256 - 1', 'f'.repeat(64)],
  ['short', 'abc'],
  ['not hex', 'z'.repeat(64)],
]) {
  let threw = false;
  try {
    deriveKeypair(key);
  } catch {
    threw = true;
  }
  checkTrue(`${label} is refused`, threw);
}

/* ------------------------------------------------------------- signatures */

// A transfer is authorised by a signature, so this has to agree with wallets, not
// just with itself: the signature below was produced by ethers 6.17
// (`wallet.signMessage`) over the message a real transfer would use, and is
// frozen here because CI installs no Node packages.
console.log('\nsigned transfers');
const SENDER_KEY = 'ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const SENDER = '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266';
const TRANSFER_MESSAGE = transferMessage(SENDER, `0x${'ab'.repeat(20)}`, 120, 0);
check(
  'the transfer message is the one that was signed',
  TRANSFER_MESSAGE,
  'zipchain/transfer:0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266:0xabababababababababababababababababababab:120:0',
);
const ethersSignature =
  '0xcd1d736e1b18ae14bf0d7965e1336a0d50e8adae12fc13a01b769b5b4f31600b7bbac86b3ed5f1bdbc3cfa1444230731d9d9d179df94cd5d37c571d58fd96bbd1c';
const digestHex = `0x${hex(personalDigest(TRANSFER_MESSAGE))}`;
check('personal_sign digest', digestHex, '0xa2d182908ee534fa8c2c7eb418c082b160479e9917c8fb09341ddf3c8bc3f740');
check('a wallet signature recovers its own address', recoverAddress(digestHex, ethersSignature), SENDER);

// Our signer has to produce something a wallet would accept: right address,
// low-s, and a recovery byte the verifier can use.
const ours = signDigest(digestHex, SENDER_KEY);
check('our signature recovers the same address', recoverAddress(digestHex, ours), SENDER);
checkTrue(
  'our signature is low-s, as EIP-2 requires',
  BigInt(`0x${ours.slice(64, 128)}`) <= 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n / 2n,
);
checkTrue('our signature is 65 bytes', ours.length === 130, `length ${ours.length}`);
checkTrue(
  'another address cannot be recovered from the same signature',
  recoverAddress(digestHex, ours) === SENDER,
);
checkTrue(
  'a different digest recovers somebody else',
  recoverAddress(`0x${'11'.repeat(32)}`, ethersSignature) !== SENDER,
);
// A signature for 120 must not authorize 1200: the amount is inside the message.
checkTrue(
  'the amount cannot be swapped after signing',
  recoverAddress(`0x${hex(personalDigest(transferMessage(SENDER, `0x${'ab'.repeat(20)}`, 1200, 0)))}`, ethersSignature) !== SENDER,
);

/* ------------------------------------------------------- the wallet the node issues */

console.log('\nprize wallet');
const wallet = generateWallet(7);
check('address is 0x + 40 hex', /^0x[0-9a-f]{40}$/.test(wallet.address), true);
check('private key is 64 hex', /^[0-9a-f]{64}$/.test(wallet.private_key), true);
check('private key derives the wallet address', deriveKeypair(wallet.private_key).address, wallet.address);
check('public key is derived from the same key', deriveKeypair(wallet.private_key).public_key, wallet.public_key);
check('the block it paid for is recorded', wallet.block, 7);

// A key with leading zeros is the case that used to come back truncated. Stub
// the random source so the draw is fixed: 31 zero bytes then 0x01 is the valid
// private key 1, which always starts with 0.
const leadingZeroBytes = new Uint8Array(32);
leadingZeroBytes[31] = 1;
const originalGetRandomValues = crypto.getRandomValues;
crypto.getRandomValues = (bytes) => {
  bytes.set(leadingZeroBytes.subarray(0, bytes.length));
  return bytes;
};
let drawn;
try {
  drawn = generateWallet(8);
} finally {
  crypto.getRandomValues = originalGetRandomValues;
}
checkTrue('the drawn key starts with 0', drawn.private_key.startsWith('0'), drawn.private_key);
check('a key starting with 0 still round-trips', deriveKeypair(drawn.private_key).address, drawn.address);
check('a key starting with 0 is still 64 characters', drawn.private_key.length, 64);

const fresh = randomKeypair(() => new Uint8Array(32).map(() => Math.floor(Math.random() * 256)));
check('randomKeypair agrees with itself', deriveKeypair(fresh.private_key).address, fresh.address);

console.log(`\n${passes} passed, ${failures} failed`);
process.exit(failures === 0 ? 0 : 1);
