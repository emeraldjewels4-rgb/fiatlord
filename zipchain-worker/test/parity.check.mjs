// Parity + rule checks for the ZipChain Worker port.
//
// The point of these checks: the Worker must be a faithful port of the Python
// node. Every expectation below is taken from the Python reference output, so a
// drift in canonical JSON, the zip digest, the PoW or the pricing shows up here
// instead of on the live chain.
//
// Run: node zipchain-worker/test/parity.check.mjs

import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { deriveKeypair } from '../src/secp256k1.js';
import {
  archiveDigest,
  blockHasValidPow,
  canonical,
  headerFor,
  generateWallet,
  mine,
  powHash,
  sha256Hex,
  tokenPriceAud,
  normalizeBlock,
} from '../src/worker.js';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

let failures = 0;
let passes = 0;

async function check(name, fn) {
  try {
    await fn();
    passes += 1;
    console.log(`ok   ${name}`);
  } catch (err) {
    failures += 1;
    console.log(`FAIL ${name}\n     ${err.message}`);
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function equal(actual, expected, label) {
  if (actual !== expected) {
    throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

// digests produced by the Python node for the same archive bytes
const PY_DIGESTS = {
  lib1: '01b0746b3a7f9c418ae2f6c7b98bbc1558ef6a806b15f3b94fe9426fd9878f0f',
  lib2: '100f8cb788aa5fe8a9579bfa12402ee164dd8448b0310476e56e1667abc8b5e6',
  lib3: '4c5001c29658a127ff015985893b8d7a1f53e058639d97a7e006d3693c80dc61',
};

// token_price_aud() from zipchain/blockchain.py for the same heights
const PY_PRICES = { 0: 1.0, 4: 1.0, 5: 1.1, 9: 1.1, 10: 1.21, 50: 2.5937 };

const archivePath = (name) => join(root, 'public', 'archives', `${name}.zip`);

async function main() {
  console.log('ZipChain worker parity\n');

  await check('canonical JSON matches json.dumps(sort_keys, no spaces)', async () => {
    equal(canonical({ b: 1, a: 'x' }), '{"a":"x","b":1}', 'canonical');
    equal(canonical({ z: [1, 2], a: { y: 'q', b: 2 } }), '{"a":{"b":2,"y":"q"},"z":[1,2]}', 'nested canonical');
  });

  await check('the synchronous SHA-256 agrees with crypto.subtle', async () => {
    const lengths = [0, 1, 3, 31, 32, 55, 56, 57, 63, 64, 65, 119, 120, 127, 128, 1000, 4097];
    for (const n of lengths) {
      const bytes = new Uint8Array(n);
      for (let i = 0; i < n; i++) bytes[i] = (i * 37 + 11) & 0xff;
      const reference = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
      equal(sha256Hex(bytes), reference, `sha256 of ${n} bytes`);
    }
  });

  await check('deflate-raw decompression is available in this runtime', async () => {
    assert(typeof DecompressionStream === 'function', 'DecompressionStream is missing');
    const ds = new DecompressionStream('deflate-raw');
    assert(ds && typeof ds.readable === 'object', 'deflate-raw is not supported');
  });

  for (const [name, expected] of Object.entries(PY_DIGESTS)) {
    await check(`archive digest for ${name} matches the Python node`, async () => {
      const bytes = new Uint8Array(await readFile(archivePath(name)));
      equal(await archiveDigest(bytes), expected, `${name} digest`);
    });
  }

  const fixture = JSON.parse(await readFile(join(root, 'fixtures', 'sample-block.json'), 'utf8'));

  await check('header bytes are byte-identical to the Python header', async () => {
    equal(headerFor(normalizeBlock(fixture.block)), fixture.header_canonical, 'header');
  });

  await check('a block mined by the Python node validates here', async () => {
    assert(await blockHasValidPow(normalizeBlock(fixture.block)), 'python-mined block rejected');
  });

  await check('a tampered Python block is rejected', async () => {
    const mutated = normalizeBlock(fixture.block);
    mutated.miner_address = '0xthief';
    assert(!(await blockHasValidPow(mutated)), 'tampered miner accepted');
  });

  await check('hash must equal sha256(header||nonce)', async () => {
    const block = normalizeBlock(fixture.block);
    equal(await powHash(headerFor(block), block.nonce), block.hash, 'pow hash');
  });

  for (const [height, expected] of Object.entries(PY_PRICES)) {
    await check(`token price at height ${height} is ${expected} A$`, async () => {
      equal(tokenPriceAud(Number(height), 0), expected, `price@${height}`);
    });
  }

  await check('token price doubles past the rebate threshold', async () => {
    // 25% minted crosses rebound_threshold_pct (24) at height 5
    equal(tokenPriceAud(5, 250_000), 2.2, 'rebound price');
  });

  await check('a prize wallet is a real secp256k1 keypair', async () => {
    const wallet = generateWallet(7);
    assert(/^0x[0-9a-f]{40}$/.test(wallet.address), `address shape: ${wallet.address}`);
    assert(/^[0-9a-f]{64}$/.test(wallet.private_key), 'private key is 32 bytes of hex');
    assert(
      wallet.public_key.startsWith('04') && wallet.public_key.length === 130,
      `uncompressed public key: ${wallet.public_key}`,
    );
    // This used to assert a SHA-256 chain of the key, which produced an
    // address-shaped string that no wallet could import. The rule now is the one
    // every EVM client applies: the address is the last 20 bytes of
    // keccak-256(X||Y) of the public key the key derives.
    const derived = deriveKeypair(wallet.private_key);
    equal(derived.address, wallet.address, 'address derives from the key');
    equal(derived.public_key, wallet.public_key, 'public key derives from the key');
    equal(wallet.block, 7, 'block');
    // The reward is the halving schedule's, not the historical 50: what a wallet
    // is owed follows from the block it was minted for.
    equal(wallet.paid, 1, 'paid');
  });

  await check('prize wallets never repeat', async () => {
    const seen = new Set();
    for (let i = 0; i < 200; i++) {
      const wallet = generateWallet(i);
      assert(!seen.has(wallet.address), `duplicate address at ${i}`);
      assert(!seen.has(wallet.private_key), `duplicate key at ${i}`);
      seen.add(wallet.address);
      seen.add(wallet.private_key);
    }
  });

  await check('a freshly mined block at 8 bits satisfies its target', async () => {
    const block = {
      index: 1,
      timestamp: 1_700_000_000,
      prev_hash: '0'.repeat(64),
      archive_id: 'lib1',
      archive_digest: PY_DIGESTS.lib1,
      miner_address: '0xminer',
      target_bits: 8,
      nonce: 0,
      hash: '',
    };
    const found = await mine(headerFor(block), 8, { maxIters: 200_000 });
    assert(found, 'miner gave up at 8 bits');
    block.nonce = found.nonce;
    block.hash = found.hash;
    assert(await blockHasValidPow(block), 'mined block failed validation');
  });

  console.log(`\n${passes} passed, ${failures} failed`);
  if (failures) process.exitCode = 1;
}

await main();
