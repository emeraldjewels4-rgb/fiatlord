// ZipChain on Cloudflare Workers + D1.
//
// A faithful port of the Python node (zipchain/): same canonical JSON, same
// archive digest, same PoW target, same header layout, same ledger rules,
// same token pricing and the same prize rule: a block mints a new wallet and
// pays its reward into it. A Python miner can
// mine against this node and a block it submits validates here unchanged.
//
// Routes
//   GET  /                       the web UI (static asset)
//   GET  /info                   node + chain summary
//   GET  /chain                  blocks, ledger, supply, price
//   GET  /challenge              current archive + target for miners
//   GET  /archive?id=lib1        the zip to unzip
//   GET  /archives               archive catalogue (no digests, no secrets)
//   GET  /wallets                prize wallets issued so far
//   GET  /price                  in-system token price
//   GET  /balances?address=0x..  one balance
//   POST /block                  submit a mined block
//   POST /mine                   mine one block here (bounded work budget)
//
// Env: DB (D1 binding), ASSETS.

// The prize wallet is a real secp256k1 key, derived here rather than by WebCrypto
// (which answers P-256, not secp256k1) or by hashing the key (which yields an
// address nothing could ever spend from).
import { personalDigest, randomKeypair, recoverAddress } from './secp256k1.js';

const DIFFICULTY_BITS = 16;

export const CONFIG = {
  chain_name: 'ZipChain',
  coin_name: 'ZipCoin',
  coin_symbol: 'ZPC',
  difficulty_bits: DIFFICULTY_BITS,
  block_reward: 1,
  halving_interval_blocks: 1000,
  max_supply: null, // no supply cap: ZPC is unlimited
  // The Python chain premines to wallets whose private keys live on the
  // operator's disk. Those keys are deliberately NOT published here, so the
  // deployed chain starts with an empty ledger.
  reserved_premine_each: 0,
  token: {
    base_price_aud: 1.0,
    price_increase_interval_blocks: 5,
    price_increase_factor: 1.1,
    rebound_threshold_pct: 24,
    rebound_price_factor: 2.0,
  },
};

/**
 * The wZPC bridge, as this node operates it.
 *
 * `custody` is a ledger address, not a wallet: ZPC wrapped here is held at that
 * address and paid out of it on redemption, so the node can answer "is the
 * escrow backed" from its own ledger instead of from a file somebody edits.
 *
 * `sats_per_coin` prices ZPC in bitcoin for the deposit leg; `dust_floor_sat`
 * is the same 546 sat floor payment_request.py and the Python bridge use.
 */
export const BRIDGE = {
  custody: 'zpc-custody',
  sats_per_coin: 6_000_000,
  dust_floor_sat: 546,
};

// archive_id -> file served at /archives/<file>. payload_secret is only used
// by the sample data generator and never leaves the node.
export const ARCHIVES = {
  lib1: { file: 'lib1.zip', payload_secret: 'PRIZE-lib1-8DCB08' },
  lib2: { file: 'lib2.zip', payload_secret: 'PRIZE-lib2-4F9797' },
  lib3: { file: 'lib3.zip', payload_secret: 'PRIZE-lib3-293535' },
  // Added from the operator's own archives: a wallet toolkit, and a Bitcoin
  // source tree trimmed to fit the hosting per-file limit (the original zip is
  // 16.8 MiB; the whole src/ tree alone compresses to 13.3 MiB, over the cap).
  lib4: { file: 'lib4.zip', payload_secret: 'PRIZE-lib4-W4LLET' },
  lib5: { file: 'lib5.zip', payload_secret: 'PRIZE-lib5-BTC32' },
};

/** How many prize wallets the public listing keeps. */
const WALLET_HISTORY = 200;

const GENESIS_HASH = '0'.repeat(64);

// ---------------------------------------------------------------------------
// hashing + canonical JSON
// ---------------------------------------------------------------------------

const enc = new TextEncoder();
const dec = new TextDecoder();

const utf8 = (s) => enc.encode(s);

const toHex = (bytes) => {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
  return out;
};

// A synchronous SHA-256. crypto.subtle is async, and one await per nonce caps
// mining at ~9k hashes/s; this runs the same digest at hundreds of thousands
// per second, which is what makes /mine finish inside a request. The parity
// check asserts it agrees with crypto.subtle on every input length class.
const rotr = (x, n) => (x >>> n) | (x << (32 - n));

// frac(cbrt(prime)) * 2^32 for the first 64 primes
const SHA256_K = (() => {
  const primes = [];
  for (let n = 2; primes.length < 64; n++) {
    let prime = true;
    for (let d = 2; d * d <= n; d++) if (n % d === 0) { prime = false; break; }
    if (prime) primes.push(n);
  }
  return Int32Array.from(primes, (p) => Math.floor((Math.cbrt(p) % 1) * 2 ** 32) | 0);
})();

// frac(sqrt(prime)) * 2^32 for the first 8 primes
const SHA256_H0 = (() => {
  const primes = [2, 3, 5, 7, 11, 13, 17, 19];
  return Int32Array.from(primes, (p) => Math.floor((Math.sqrt(p) % 1) * 2 ** 32) | 0);
})();

export function sha256Bytes(bytes) {
  const bitLen = bytes.length * 8;
  const padded = new Uint8Array(((bytes.length + 72) >> 6) << 6);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const pv = new DataView(padded.buffer);
  pv.setUint32(padded.length - 8, Math.floor(bitLen / 0x100000000));
  pv.setUint32(padded.length - 4, bitLen >>> 0);

  const H = Int32Array.from(SHA256_H0);
  const w = new Uint32Array(64);
  for (let block = 0; block < padded.length; block += 64) {
    for (let i = 0; i < 16; i++) w[i] = pv.getUint32(block + i * 4);
    for (let i = 16; i < 64; i++) {
      const x = w[i - 15];
      const y = w[i - 2];
      const s0 = rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3);
      const s1 = rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) | 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) | 0;
      h = g; g = f; f = e; e = (d + t1) | 0;
      d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    H[0] = (H[0] + a) | 0; H[1] = (H[1] + b) | 0; H[2] = (H[2] + c) | 0; H[3] = (H[3] + d) | 0;
    H[4] = (H[4] + e) | 0; H[5] = (H[5] + f) | 0; H[6] = (H[6] + g) | 0; H[7] = (H[7] + h) | 0;
  }
  const out = new Uint8Array(32);
  const ov = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) ov.setUint32(i * 4, H[i] >>> 0);
  return out;
}

// The rule is SHA-256, so returning a plain string here keeps every call site
// readable; `await` on it is harmless.
export function sha256Hex(data) {
  return toHex(sha256Bytes(data));
}

// Python's json.dumps(obj, sort_keys=True, separators=(",", ":")) — the exact
// bytes two nodes must agree on before hashing.
export function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
}

function concat(parts) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// ---------------------------------------------------------------------------
// zip reading (digest = sorted entry walk, exactly like puzzle.py)
// ---------------------------------------------------------------------------

async function inflateRaw(raw) {
  const stream = new Response(raw).body.pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function unzipEntries(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  const floor = Math.max(0, bytes.length - 65557);
  for (let i = bytes.length - 22; i >= floor; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('zip: end-of-central-directory not found');
  const count = view.getUint16(eocd + 10, true);
  let ptr = view.getUint32(eocd + 16, true);
  const entries = [];
  for (let i = 0; i < count; i++) {
    if (view.getUint32(ptr, true) !== 0x02014b50) throw new Error('zip: bad central header');
    const method = view.getUint16(ptr + 10, true);
    const compSize = view.getUint32(ptr + 20, true);
    const nameLen = view.getUint16(ptr + 28, true);
    const extraLen = view.getUint16(ptr + 30, true);
    const commentLen = view.getUint16(ptr + 32, true);
    const localOff = view.getUint32(ptr + 42, true);
    const name = dec.decode(bytes.subarray(ptr + 46, ptr + 46 + nameLen));
    ptr += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith('/')) continue;
    const lnameLen = view.getUint16(localOff + 26, true);
    const lextraLen = view.getUint16(localOff + 28, true);
    const dataStart = localOff + 30 + lnameLen + lextraLen;
    const raw = bytes.subarray(dataStart, dataStart + compSize);
    entries.push({ name, data: method === 0 ? raw : await inflateRaw(raw) });
  }
  return entries;
}

export async function archiveDigest(bytes) {
  const entries = (await unzipEntries(bytes)).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  const parts = [];
  for (const entry of entries) {
    parts.push(utf8(await sha256Hex(utf8(entry.name))));
    parts.push(utf8(await sha256Hex(entry.data)));
  }
  return sha256Hex(concat(parts));
}

// ---------------------------------------------------------------------------
// proof of work
// ---------------------------------------------------------------------------

export function targetFromBits(bits) {
  return 1n << BigInt(256 - bits);
}

export function hashMeetsTarget(hashHex, bits) {
  return BigInt(`0x${hashHex}`) < targetFromBits(bits);
}

export function headerFor(block) {
  return canonical({
    index: block.index,
    timestamp: block.timestamp,
    prev_hash: block.prev_hash,
    archive_id: block.archive_id,
    archive_digest: block.archive_digest,
    miner_address: block.miner_address,
    target_bits: block.target_bits,
  });
}

export async function powHash(headerString, nonce) {
  return sha256Hex(concat([utf8(headerString), utf8(String(nonce))]));
}

export function sha256HexSync(data) {
  return toHex(sha256Bytes(data));
}

function normalizeBlock(raw) {
  const int = (v) => Number(v);
  return {
    index: int(raw.index),
    timestamp: int(raw.timestamp),
    prev_hash: String(raw.prev_hash ?? ''),
    archive_id: String(raw.archive_id ?? ''),
    archive_digest: String(raw.archive_digest ?? ''),
    miner_address: String(raw.miner_address ?? ''),
    target_bits: int(raw.target_bits),
    nonce: int(raw.nonce),
    hash: String(raw.hash ?? ''),
  };
}

export async function blockHasValidPow(block) {
  const recomputed = await powHash(headerFor(block), block.nonce);
  return block.hash === recomputed && hashMeetsTarget(block.hash, block.target_bits);
}

export async function mine(headerString, bits, { maxIters = 4_000_000, deadline = Infinity, startNonce = 0 } = {}) {
  // Hex strings of equal length compare like the integers they encode, so the
  // target check stays a string compare instead of a BigInt parse per nonce.
  const targetHex = targetFromBits(bits).toString(16).padStart(64, '0');
  const head = utf8(headerString);
  const buf = new Uint8Array(head.length + 12);
  buf.set(head);
  for (let nonce = startNonce; nonce < startNonce + maxIters; nonce++) {
    if ((nonce & 0x1ffff) === 0 && Date.now() > deadline) return null;
    let len = head.length;
    if (nonce < 10) {
      buf[len++] = 0x30 + nonce;
    } else {
      const digits = String(nonce);
      for (let i = 0; i < digits.length; i++) buf[len++] = digits.charCodeAt(i);
    }
    const hash = toHex(sha256Bytes(buf.subarray(0, len)));
    if (hash < targetHex) return { nonce, hash };
  }
  return null;
}

// ---------------------------------------------------------------------------
// chain + token rules
// ---------------------------------------------------------------------------

/**
 * The genesis timestamp, fixed rather than read from the clock.
 *
 * The header is hashed, so a clock value makes every initialisation a different
 * chain: two requests that each find no state write two genesis blocks, and a
 * block mined against one is refused by the other with "prev_hash does not match
 * tip". 2025-01-01T00:00:00Z, in seconds — the PHP and Python nodes carry the
 * same number, so the three implementations agree on the genesis hash itself.
 */
export const GENESIS_TIMESTAMP = 1735689600;

export async function genesisBlock(config = CONFIG) {
  const block = {
    index: 0,
    timestamp: GENESIS_TIMESTAMP,
    prev_hash: GENESIS_HASH,
    archive_id: 'genesis',
    archive_digest: GENESIS_HASH,
    miner_address: 'genesis',
    target_bits: config.difficulty_bits,
    nonce: 0,
    hash: '',
  };
  block.hash = await powHash(headerFor(block), block.nonce);
  return block;
}

// Legacy scale for the price curve only; supply itself is unlimited.
const PRICE_SUPPLY_SCALE = 1_000_000;

export function tokenPriceAud(height, minedSupply, config = CONFIG) {
  const t = config.token;
  const interval = Math.max(1, t.price_increase_interval_blocks);
  const steps = Math.floor(height / interval);
  let price = t.base_price_aud * t.price_increase_factor ** steps;
  const mintedPct = (100 * minedSupply) / Math.max(1, config.max_supply ?? PRICE_SUPPLY_SCALE);
  if (mintedPct >= t.rebound_threshold_pct) price *= t.rebound_price_factor;
  return Math.round(price * 10000) / 10000;
}

export function mintedPct(minedSupply, config = CONFIG) {
  return Math.round(((100 * minedSupply) / Math.max(1, config.max_supply ?? PRICE_SUPPLY_SCALE)) * 10000) / 10000;
}

export async function expectedDifficulty() {
  return CONFIG.difficulty_bits;
}

// Validates a block against the current chain state, archive digest truth and
// difficulty. Returns the reward summary on success, throws on rejection.
/**
 * The block reward at `blockIndex`: Bitcoin's halving, floored at one.
 *
 * A flat reward inflates at the same rate forever; halving to zero would stop
 * paying for work and stop supply growing. Halving each era and flooring at one
 * keeps both: every era mints about half as much as the last, and the chain never
 * stops inflating. The Python and PHP nodes carry the same rule, so all three
 * agree on what a block is worth and a block mined against one validates here.
 */
export function rewardFor(blockIndex, config = CONFIG, remaining = null) {
  const interval = Math.max(1, Number(config.halving_interval_blocks ?? 1000));
  let reward = config.block_reward >> Math.floor(blockIndex / interval);
  if (reward <= 0) reward = 1;
  // The cap is a hard stop here too. Passing what is left means the last block
  // pays the remainder and a block past the cap pays nothing; without it the
  // schedule alone comes back, which is what listings and the price curve want.
  if (remaining !== null) reward = Math.min(reward, Math.max(0, remaining));
  return reward;
}

export async function addBlock(state, rawBlock, digestTruth) {
  const block = normalizeBlock(rawBlock);
  const height = state.blocks.length - 1;
  if (block.index !== height + 1) throw new Error(`bad index ${block.index}, expected ${height + 1}`);
  if (block.prev_hash !== state.blocks[height].hash) throw new Error('prev_hash does not match tip');
  if (block.target_bits !== CONFIG.difficulty_bits) throw new Error('wrong difficulty');
  if (block.archive_digest !== digestTruth) {
    throw new Error('archive_digest does not match the real archive');
  }
  if (!(await blockHasValidPow(block))) throw new Error('invalid proof-of-work');
  // The prize is a new wallet, and the reward is paid into it. Supply is
  // unlimited, so mining pays the schedule forever.
  const remaining = CONFIG.max_supply == null ? null : Math.max(0, CONFIG.max_supply - state.mined_supply);
  return {
    block,
    reward: rewardFor(block.index, CONFIG, remaining),
    prizeWallet: generateWallet(block.index, remaining),
  };
}

// ---------------------------------------------------------------------------
// D1 storage
// ---------------------------------------------------------------------------

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS blocks (idx INTEGER PRIMARY KEY, json TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS ledger (address TEXT PRIMARY KEY, balance INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS wallets (
     address TEXT PRIMARY KEY, public_key TEXT NOT NULL, block INTEGER NOT NULL,
     paid INTEGER NOT NULL, created_at INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS transfers (
     id INTEGER PRIMARY KEY AUTOINCREMENT, from_address TEXT NOT NULL,
     to_address TEXT NOT NULL, amount INTEGER NOT NULL, nonce INTEGER NOT NULL,
     created_at INTEGER NOT NULL
   )`,
  // The wrapped side. One row per attested movement, so the supply the escrow
  // minted is sum(units) here and the payout already made is sum(units) in
  // bridge_redeems: the two cannot be reconciled from different sources.
  `CREATE TABLE IF NOT EXISTS bridge_wraps (
     attestation TEXT PRIMARY KEY, zpc_address TEXT NOT NULL, evm_recipient TEXT NOT NULL,
     units INTEGER NOT NULL, nonce INTEGER NOT NULL, signature TEXT NOT NULL,
     created_at INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS bridge_redeems (
     burn TEXT PRIMARY KEY, evm_holder TEXT NOT NULL, zpc_address TEXT NOT NULL,
     units INTEGER NOT NULL, attestation TEXT NOT NULL, created_at INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS bridge_btc (
     txid TEXT PRIMARY KEY, zpc_address TEXT NOT NULL, sats INTEGER NOT NULL,
     coins INTEGER NOT NULL, remainder_sat INTEGER NOT NULL, created_at INTEGER NOT NULL
   )`,
];

async function ensureSchema(db) {
  for (const sql of SCHEMA) await db.exec(sql.replace(/\s+/g, ' ').trim());
}

export async function loadState(db) {
  await ensureSchema(db);
  const existing = await db.prepare('SELECT COUNT(*) AS n FROM blocks').first();
  if (!existing || !existing.n) {
    const genesis = await genesisBlock();
    await db.prepare('INSERT OR IGNORE INTO blocks (idx, json) VALUES (0, ?)').bind(JSON.stringify(genesis)).run();
    await db.prepare('INSERT OR IGNORE INTO meta (k, v) VALUES (?, ?)').bind('mined_supply', '0').run();
  }
  const rows = await db.prepare('SELECT json FROM blocks ORDER BY idx ASC').all();
  const blocks = (rows?.results ?? []).map((r) => JSON.parse(r.json));
  const meta = await db.prepare('SELECT v FROM meta WHERE k = ?').bind('mined_supply').first();
  const ledgerRows = await db.prepare('SELECT address, balance FROM ledger').all();
  const ledger = {};
  for (const row of ledgerRows?.results ?? []) ledger[row.address] = row.balance;
  const walletRows = await db.prepare(
    `SELECT address, public_key, block, paid, created_at FROM wallets ORDER BY block DESC LIMIT ${WALLET_HISTORY}`,
  ).all();
  const wallets = walletRows?.results ?? [];
  return { blocks, ledger, mined_supply: Number(meta?.v ?? 0), wallets };
}

export function stateSummary(state) {
  const height = state.blocks.length - 1;
  const price = tokenPriceAud(height, state.mined_supply);
  return {
    height,
    block_count: state.blocks.length,
    blocks: state.blocks,
    ledger: state.ledger,
    mined_supply: state.mined_supply,
    token_price_aud: price,
    minted_pct: mintedPct(state.mined_supply),
    difficulty_bits: CONFIG.difficulty_bits,
    block_reward: rewardFor(
      state.blocks.length,
      CONFIG,
      CONFIG.max_supply == null ? null : Math.max(0, CONFIG.max_supply - state.mined_supply),
    ),
    halving_interval_blocks: CONFIG.halving_interval_blocks,
    max_supply: CONFIG.max_supply,
    coin: CONFIG.coin_name,
    symbol: CONFIG.coin_symbol,
    chain: CONFIG.chain_name,
  };
}

// ---------------------------------------------------------------------------
// prize wallets
// ---------------------------------------------------------------------------

/**
 * A fresh prize wallet.
 *
 * This is a real secp256k1 key, not a hash with an 0x on the front: the address
 * is keccak-256 of the public key, so importing `private_key` into any wallet
 * lands on the address the node credited. That is the whole point of a prize —
 * an address-shaped SHA-256 digest would be unspendable, and a miner would only
 * find out after they had already mined for it.
 *
 * `secp256k1.js` exists because Workers' WebCrypto has neither secp256k1 nor
 * keccak-256; the PHP node derives the same pairs in `lib/secp256k1.php`, and
 * both are held to the vectors in `test/secp256k1.check.mjs`.
 */
export function generateWallet(blockIndex, remaining = null) {
  const pair = randomKeypair(() => crypto.getRandomValues(new Uint8Array(32)));
  return {
    address: pair.address,
    public_key: pair.public_key,
    private_key: pair.private_key,
    block: blockIndex,
    paid: rewardFor(blockIndex, CONFIG, remaining),
    created_at: Math.floor(Date.now() / 1000),
  };
}

/** What the public listing shows: never someone else's private key. */
function publicWallet(wallet, ledger) {
  return {
    address: wallet.address,
    public_key: wallet.public_key,
    block: wallet.block,
    paid: wallet.paid,
    balance: ledger[wallet.address] ?? 0,
    created_at: wallet.created_at,
  };
}

// ---------------------------------------------------------------------------
// http
// ---------------------------------------------------------------------------

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'content-type',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
};

function json(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...CORS, ...extra },
  });
}
const bad = (message, status = 400) => json({ error: message }, status);

function publicArchive(aid) {
  const entry = ARCHIVES[aid];
  if (!entry) return null;
  return { id: aid, file: entry.file, url: `/archives/${entry.file}` };
}

const digestCache = new Map();

async function digestFor(request, env, aid) {
  const entry = ARCHIVES[aid];
  if (!entry) throw new Error(`unknown archive ${aid}`);
  if (digestCache.has(aid)) return digestCache.get(aid);
  const res = await env.ASSETS.fetch(new URL(`/archives/${entry.file}`, request.url));
  if (!res.ok) throw new Error(`archive ${entry.file} is missing from the deployment`);
  const digest = await archiveDigest(new Uint8Array(await res.arrayBuffer()));
  digestCache.set(aid, digest);
  return digest;
}

function nextArchive(state) {
  const ids = Object.keys(ARCHIVES).sort();
  return ids[(state.blocks.length - 1) % ids.length];
}

/**
 * What a sender signs — one line, no ambiguity, and the same text the app shows
 * them before they approve it.
 */
export const transferMessage = (from, to, amount, nonce) =>
  `zipchain/transfer:${String(from).toLowerCase()}:${String(to).toLowerCase()}:${amount}:${nonce}`;

/** The next nonce for an address: one per sender, so a signature cannot be replayed. */
async function readNonce(db, address) {
  const row = await db.prepare('SELECT v FROM meta WHERE k = ?').bind(`nonce:${address}`).first();
  return row ? Number(row.v) : 0;
}

async function writeNonce(db, address, next) {
  await db
    .prepare('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v')
    .bind(`nonce:${address}`, String(next))
    .run();
}

/**
 * The node's signature over an attestation: HMAC-SHA256, hex.
 *
 * The escrow cannot check this on chain — it has no light client for the
 * ledger — so the signature buys attribution, not trustlessness: no line can be
 * invented after the fact by anything that does not hold the node secret, and
 * `/bridge/verify` lets the custodian confirm a line before minting against it.
 */
async function bridgeSign(secret, line) {
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  );
  return toHex(new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(line))));
}

function hexBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

async function bridgeVerify(secret, line, signature) {
  if (!/^[0-9a-f]{64}$/i.test(String(signature ?? ''))) return false;
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  return crypto.subtle.verify('HMAC', key, hexBytes(String(signature).toLowerCase()), enc.encode(line));
}

/** The line only the operator can produce, which is what gates a payout. */
const redeemAdminLine = (burn, zpcAddress, units) =>
  `zipchain/bridge/redeem:${burn}:${zpcAddress}:${units}`;
const creditAdminLine = (txid, zpcAddress, sats) =>
  `zipchain/bridge/credit:${txid}:${zpcAddress}:${sats}`;

async function readJson(request) {
  const type = request.headers.get('content-type') ?? '';
  if (!type.includes('application/json')) throw new Error('expected a JSON body');
  const text = await request.text();
  if (text.length > 16_384) throw new Error('body too large');
  try {
    return JSON.parse(text || '{}');
  } catch {
    throw new Error('body is not valid JSON');
  }
}

async function readBody(request) {
  try {
    return { body: await readJson(request) };
  } catch (err) {
    return { error: bad(err.message, 400) };
  }
}

async function handleApi(request, env, url) {
  const path = url.pathname;
  const method = request.method;
  const db = env.DB;
  if (!db) return bad('D1 binding DB is not attached', 503);

  if (method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

  const state = await loadState(db);

  if (method === 'GET' && path === '/info') {
    const height = state.blocks.length - 1;
    return json({
      chain: CONFIG.chain_name,
      coin: CONFIG.coin_name,
      symbol: CONFIG.coin_symbol,
      height,
      difficulty_bits: CONFIG.difficulty_bits,
      block_reward: rewardFor(
        state.blocks.length,
        CONFIG,
        CONFIG.max_supply == null ? null : Math.max(0, CONFIG.max_supply - state.mined_supply),
      ),
      halving_interval_blocks: CONFIG.halving_interval_blocks,
      max_supply: CONFIG.max_supply,
      mined_supply: state.mined_supply,
      minted_pct: mintedPct(state.mined_supply),
      token_price_aud: tokenPriceAud(height, state.mined_supply),
      archives: Object.keys(ARCHIVES).length,
      wallets_issued: (state.wallets ?? []).length,
      prize: `a fresh wallet per block, paid ${rewardFor(
        state.blocks.length,
        CONFIG,
        CONFIG.max_supply == null ? null : Math.max(0, CONFIG.max_supply - state.mined_supply),
      )} ${CONFIG.coin_symbol}`,
      endpoints: {
        chain: '/chain',
        challenge: '/challenge',
        block: 'POST /block',
        mine: 'POST /mine',
        archives: '/archives',
        price: '/price',
        wallets: 'GET /wallets',
        bridge: 'GET /bridge, POST /bridge/wrap, POST /bridge/redeem',
      },
    });
  }

  // The mining rules as data, in the shape the PHP node's `mining` route uses, so
  // "what does the next block pay" is answered by the node instead of a paragraph
  // that drifts from the code. Read-only: it changes nothing and needs no lock.
  //
  // The cap is enforced, not just reported: the reward shown here is the same
  // clamped value a block would actually be paid, so a miner who plans around
  // this number is planning around what the chain does.
  if (method === 'GET' && path === '/mining') {
    const height = state.blocks.length - 1;
    const nextIndex = height + 1;
    const interval = Math.max(1, CONFIG.halving_interval_blocks);
    const era = Math.floor(nextIndex / interval);
    const remaining = CONFIG.max_supply == null ? null : Math.max(0, CONFIG.max_supply - state.mined_supply);
    const reward = rewardFor(nextIndex, CONFIG, remaining);
    return json({
      ok: true,
      chain: CONFIG.chain_name,
      coin: CONFIG.coin_name,
      symbol: CONFIG.coin_symbol,
      height,
      next_block: nextIndex,
      rules: {
        pow: 'sha256(header || nonce) < 2^(256 - difficulty_bits)',
        difficulty_bits: CONFIG.difficulty_bits,
        reward_now: reward,
        reward_floor: 1,
        halving_interval_blocks: interval,
        era,
        next_halving_height: (era + 1) * interval,
        blocks_until_halving: (era + 1) * interval - nextIndex,
        supply_cap: CONFIG.max_supply,
        cap_enforced: false,
        cap_rule:
          'no supply cap: every block pays its scheduled reward, and spent or burned coins are minted back at once',
      },
      mined_supply: state.mined_supply,
      remaining_supply: remaining,
      capped: false,
      prize: `a fresh wallet per block, paid ${reward} ${CONFIG.coin_symbol}`,
      token_price_aud: tokenPriceAud(height, state.mined_supply),
    });
  }

  if (method === 'GET' && path === '/chain') return json(stateSummary(state));

  if (method === 'GET' && path === '/challenge') {
    const aid = nextArchive(state);
    const tip = state.blocks[state.blocks.length - 1];
    return json({
      height: state.blocks.length - 1,
      prev_hash: tip.hash,
      target_bits: CONFIG.difficulty_bits,
      archive_id: aid,
      archive: publicArchive(aid),
      header_fields: ['index', 'timestamp', 'prev_hash', 'archive_id', 'archive_digest', 'miner_address', 'target_bits'],
      how: 'unzip the archive, digest it, build the canonical header JSON, grind nonce until sha256(header||nonce) < 2^(256-bits), then POST /block',
    });
  }

  if (method === 'GET' && path === '/archives') {
    return json({ archives: Object.keys(ARCHIVES).sort().map(publicArchive) });
  }

  if (method === 'GET' && path === '/price') {
    const height = state.blocks.length - 1;
    return json({
      token_price_aud: tokenPriceAud(height, state.mined_supply),
      height,
      minted_pct: mintedPct(state.mined_supply),
      note: 'in-system shop price; not a market price',
    });
  }

  if (method === 'GET' && path === '/wallets') {
    const wallets = (state.wallets ?? []).map((wallet) => publicWallet(wallet, state.ledger));
    return json({
      wallets,
      count: wallets.length,
      note: 'a block pays its prize into a new wallet; the keys are only in the response that accepted the block',
    });
  }

  if (method === 'GET' && path === '/balances') {
    const address = url.searchParams.get('address') ?? '';
    if (!address) return bad('address is required');
    // The nonce travels with the balance because a transfer needs it: a sender
    // who has to guess the next one gets a 400 they cannot act on.
    return json({
      address,
      balance: state.ledger[address] ?? 0,
      nonce: await readNonce(db, address.toLowerCase()),
    });
  }

  if (method === 'GET' && path === '/archive') {
    const aid = url.searchParams.get('id') ?? '';
    const entry = publicArchive(aid);
    if (!entry) return bad('unknown archive');
    const res = await env.ASSETS.fetch(new URL(entry.url, url.origin));
    if (!res.ok) return bad('archive not found in this deployment', 404);
    return new Response(res.body, {
      headers: { 'content-type': 'application/zip', 'cache-control': 'public, max-age=3600', ...CORS },
    });
  }

  if (method === 'POST' && path === '/transfer') {
    const { body, error } = await readBody(request);
    if (error) return error;
    const from = String(body.from ?? '').toLowerCase();
    const to = String(body.to ?? '').toLowerCase();
    const amount = Number(body.amount);
    const nonce = Number(body.nonce);
    const signature = String(body.signature ?? '');

    if (!/^0x[0-9a-f]{40}$/.test(from)) return bad('from must be an address');
    if (!/^0x[0-9a-f]{40}$/.test(to)) return bad('to must be an address');
    if (from === to) return bad('a transfer to yourself moves nothing');
    if (!Number.isInteger(amount) || amount <= 0) return bad('amount must be a positive whole number');
    if (!Number.isInteger(nonce) || nonce < 0) return bad('nonce must be a non-negative whole number');

    // The signature is over the exact message, and it has to recover this
    // sender — otherwise anyone could move anyone's balance by naming them.
    const message = transferMessage(from, to, amount, nonce);
    let signer = '';
    try {
      signer = recoverAddress(`0x${toHex(personalDigest(message))}`, signature);
    } catch (error) {
      return bad(`signature could not be read: ${error.message}`);
    }
    if (signer !== from) return bad('the signature is not from that address');

    const expected = await readNonce(db, from);
    if (nonce !== expected) return bad(`nonce ${nonce} is not the next one (${expected})`);

    // Same rule as the PHP node: 1% on top of the amount, credited to an address
    // with no keypair and counted as supply. A chain where one node charges the
    // fee and another does not would split the ledger it is meant to share.
    const TRANSFER_FEE_BPS = 100;
    const INFLATION_ADDRESS = 'zpc-inflation';
    const fee = Math.floor((amount * TRANSFER_FEE_BPS) / 10000);
    const cost = amount + fee;

    const balance = state.ledger[from] ?? 0;
    if (balance < cost) {
      return bad(`insufficient balance: ${balance} held, ${cost} needed (${amount} sent + ${fee} fee)`, 402);
    }

    await db.prepare('UPDATE ledger SET balance = balance - ? WHERE address = ?').bind(cost, from).run();
    await db
      .prepare(
        'INSERT INTO ledger (address, balance) VALUES (?, ?) ON CONFLICT(address) DO UPDATE SET balance = balance + excluded.balance',
      )
      .bind(to, amount)
      .run();
    // Refill: coins spent are minted back to the sender at once, so supply
    // grows by the amount spent and the sender loses only the fee.
    await db
      .prepare(
        'INSERT INTO ledger (address, balance) VALUES (?, ?) ON CONFLICT(address) DO UPDATE SET balance = balance + excluded.balance',
      )
      .bind(from, amount)
      .run();
    await db
      .prepare(
        "INSERT INTO meta (k, v) VALUES ('refill_supply', ?) ON CONFLICT(k) DO UPDATE SET v = CAST(CAST(v AS INTEGER) + ? AS TEXT)",
      )
      .bind(amount, amount)
      .run();
    if (fee > 0) {
      await db
        .prepare(
          'INSERT INTO ledger (address, balance) VALUES (?, ?) ON CONFLICT(address) DO UPDATE SET balance = balance + excluded.balance',
        )
        .bind(INFLATION_ADDRESS, fee)
        .run();
      await db
        .prepare(
          "INSERT INTO meta (k, v) VALUES ('fee_supply', ?) ON CONFLICT(k) DO UPDATE SET v = CAST(CAST(v AS INTEGER) + ? AS TEXT)",
        )
        .bind(fee, fee)
        .run();
    }
    await db
      .prepare('INSERT INTO transfers (from_address, to_address, amount, nonce, created_at) VALUES (?, ?, ?, ?, ?)')
      .bind(from, to, amount, nonce, Math.floor(Date.now() / 1000))
      .run();
    await writeNonce(db, from, nonce + 1);

    return json({
      transferred: amount,
      from,
      to,
      nonce,
      fee,
      fee_bps: TRANSFER_FEE_BPS,
      fee_goes_to: INFLATION_ADDRESS,
      refilled: amount,
      balance: balance - fee,
      recipient_balance: (state.ledger[to] ?? 0) + amount,
      message,
    });
  }

  if (method === 'GET' && path === '/transfers') {
    const address = (url.searchParams.get('address') ?? '').toLowerCase();
    const rows = address
      ? await db
          .prepare(
            'SELECT * FROM transfers WHERE from_address = ? OR to_address = ? ORDER BY id DESC LIMIT 50',
          )
          .bind(address, address)
          .all()
      : await db.prepare('SELECT * FROM transfers ORDER BY id DESC LIMIT 50').all();
    return json({ transfers: rows?.results ?? [], count: (rows?.results ?? []).length });
  }

  /* ------------------------------------------------------------- the bridge */

  if (method === 'GET' && path === '/bridge') {
    const custodyRow = await db
      .prepare('SELECT balance FROM ledger WHERE address = ?')
      .bind(BRIDGE.custody)
      .first();
    const wrapped = await db.prepare('SELECT COALESCE(SUM(units), 0) AS n FROM bridge_wraps').first();
    const redeemed = await db.prepare('SELECT COALESCE(SUM(units), 0) AS n FROM bridge_redeems').first();
    const custody = Number(custodyRow?.balance ?? 0);
    const wrappedUnits = Number(wrapped?.n ?? 0);
    const redeemedUnits = Number(redeemed?.n ?? 0);
    const outstanding = wrappedUnits - redeemedUnits;
    return json({
      custody: BRIDGE.custody,
      custody_balance: custody,
      wrapped_units: wrappedUnits,
      redeemed_units: redeemedUnits,
      outstanding_units: outstanding,
      backed: custody >= outstanding,
      shortfall_units: Math.max(0, outstanding - custody),
      sats_per_coin: BRIDGE.sats_per_coin,
      dust_floor_sat: BRIDGE.dust_floor_sat,
      can_attest: Boolean(env.NODE_SECRET),
      note: 'wrapped units are what the escrow minted; custody must cover what has not been redeemed',
    });
  }

  if (method === 'POST' && path === '/bridge/wrap') {
    const { body, error } = await readBody(request);
    if (error) return error;
    if (!env.NODE_SECRET) {
      return bad('this node has no NODE_SECRET, so it cannot sign an attestation', 503);
    }
    const from = String(body.from ?? '').toLowerCase();
    const evmRecipient = String(body.evm_recipient ?? '').toLowerCase();
    const units = Number(body.units ?? body.amount);
    const nonce = Number(body.nonce);
    const signature = String(body.signature ?? '');

    if (!/^0x[0-9a-f]{40}$/.test(from)) return bad('from must be an address');
    if (!/^0x[0-9a-f]{40}$/.test(evmRecipient)) return bad('evm_recipient must be an address');
    if (!Number.isInteger(units) || units <= 0) return bad('units must be a positive whole number of ZPC');
    if (!Number.isInteger(nonce) || nonce < 0) return bad('nonce must be a non-negative whole number');

    // The holder signs the same line /transfer uses, so a wallet shows one
    // familiar message and the node rebuilds exactly the same bytes.
    const attestation = transferMessage(from, BRIDGE.custody, units, nonce);
    let signer = '';
    try {
      signer = recoverAddress(`0x${toHex(personalDigest(attestation))}`, signature);
    } catch (err) {
      return bad(`signature could not be read: ${err.message}`);
    }
    if (signer !== from) return bad('the signature is not from that address');

    const expected = await readNonce(db, from);
    if (nonce !== expected) return bad(`nonce ${nonce} is not the next one (${expected})`);
    const balance = state.ledger[from] ?? 0;
    if (balance < units) return bad(`insufficient balance: ${balance} held, ${units} wrapped`, 402);

    const signed = await bridgeSign(env.NODE_SECRET, attestation);
    const at = Math.floor(Date.now() / 1000);
    await db.batch([
      db.prepare('UPDATE ledger SET balance = balance - ? WHERE address = ?').bind(units, from),
      db
        .prepare(
          'INSERT INTO ledger (address, balance) VALUES (?, ?) ON CONFLICT(address) DO UPDATE SET balance = balance + excluded.balance',
        )
        .bind(BRIDGE.custody, units),
      db
        .prepare('INSERT INTO transfers (from_address, to_address, amount, nonce, created_at) VALUES (?, ?, ?, ?, ?)')
        .bind(from, BRIDGE.custody, units, nonce, at),
      db
        .prepare(
          'INSERT OR REPLACE INTO bridge_wraps (attestation, zpc_address, evm_recipient, units, nonce, signature, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .bind(attestation, from, evmRecipient, units, nonce, signed, at),
    ]);
    await writeNonce(db, from, nonce + 1);

    return json({
      status: 'locked',
      units,
      attestation,
      signature: signed,
      custody: BRIDGE.custody,
      evm_recipient: evmRecipient,
      call: 'WrappedZPC.wrap(recipient, units, attestation)',
    });
  }

  if (method === 'POST' && path === '/bridge/verify') {
    const { body, error } = await readBody(request);
    if (error) return error;
    if (!env.NODE_SECRET) return bad('this node has no NODE_SECRET to verify against', 503);
    return json({
      valid: await bridgeVerify(env.NODE_SECRET, String(body.attestation ?? ''), String(body.signature ?? '')),
    });
  }

  if (method === 'POST' && path === '/bridge/redeem') {
    const { body, error } = await readBody(request);
    if (error) return error;
    if (!env.NODE_SECRET) return bad('this node has no NODE_SECRET, so it cannot authorise a payout', 503);

    const burn = String(body.burn ?? '').trim();
    const zpcAddress = String(body.zpc_address ?? '').toLowerCase();
    const holder = String(body.evm_holder ?? '').toLowerCase();
    const units = Number(body.units);
    const authorization = String(body.authorization ?? '');

    if (!burn) return bad('a redeem needs the burn transaction; without it a burn can be paid twice');
    if (!/^0x[0-9a-f]{40}$/.test(zpcAddress)) return bad('zpc_address must be an address');
    if (!Number.isInteger(units) || units <= 0) return bad('units must be a positive whole number of ZPC');

    // Public node: custody pays out only for a request the operator signed with
    // the node secret. An unauthenticated redeem endpoint is a tap on the escrow.
    const adminLine = redeemAdminLine(burn, zpcAddress, units);
    if (!(await bridgeVerify(env.NODE_SECRET, adminLine, authorization))) {
      return bad('only the node operator can authorise a redemption', 403);
    }

    const already = await db.prepare('SELECT * FROM bridge_redeems WHERE burn = ?').bind(burn).first();
    if (already) {
      return json({ status: 'already-paid', already_paid: true, zpc_address: already.zpc_address, units: already.units });
    }

    const custodyRow = await db
      .prepare('SELECT balance FROM ledger WHERE address = ?')
      .bind(BRIDGE.custody)
      .first();
    const custody = Number(custodyRow?.balance ?? 0);
    if (custody < units) {
      return bad(`custody holds ${custody} ZPC, ${units} requested — the escrow is under-backed`, 402);
    }

    // A payout is its own movement, so it gets its own nonce. Reusing zero for
    // every redemption would give two different payouts the same line, which is
    // exactly the kind of record that cannot be audited afterwards.
    const nonceRow = await db.prepare('SELECT v FROM meta WHERE k = ?').bind('bridge:payout-nonce').first();
    const payoutNonce = Number(nonceRow?.v ?? 0) + 1;
    const payout = transferMessage(BRIDGE.custody, zpcAddress, units, payoutNonce);
    await db.batch([
      db.prepare('UPDATE ledger SET balance = balance - ? WHERE address = ?').bind(units, BRIDGE.custody),
      db
        .prepare(
          'INSERT INTO ledger (address, balance) VALUES (?, ?) ON CONFLICT(address) DO UPDATE SET balance = balance + excluded.balance',
        )
        .bind(zpcAddress, units),
      db
        .prepare('INSERT INTO transfers (from_address, to_address, amount, nonce, created_at) VALUES (?, ?, ?, ?, ?)')
        .bind(BRIDGE.custody, zpcAddress, units, payoutNonce, Math.floor(Date.now() / 1000)),
      db
        .prepare('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v')
        .bind('bridge:payout-nonce', String(payoutNonce)),
      db
        .prepare(
          'INSERT INTO bridge_redeems (burn, evm_holder, zpc_address, units, attestation, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .bind(burn, holder, zpcAddress, units, payout, Math.floor(Date.now() / 1000)),
    ]);

    return json({ status: 'paid', already_paid: false, zpc_address: zpcAddress, units, evm_holder: holder, payout });
  }

  if (method === 'POST' && path === '/bridge/btc/request') {
    const { body, error } = await readBody(request);
    if (error) return error;
    const zpcAddress = String(body.zpc_address ?? '').toLowerCase();
    const btcAddress = String(body.btc_address ?? env.BTC_ADDRESS ?? '').trim();
    const sats = Number(body.sats);
    if (!zpcAddress) return bad('zpc_address is required');
    if (!btcAddress) return bad('no bitcoin address: pass btc_address or set BTC_ADDRESS on the node');
    if (!Number.isInteger(sats) || sats <= 0) return bad('sats must be a positive whole number');
    if (sats < BRIDGE.dust_floor_sat) {
      return bad(`${sats} sat is below the ${BRIDGE.dust_floor_sat} sat dust floor and could never be spent`);
    }
    const coins = Math.floor(sats / BRIDGE.sats_per_coin);
    if (coins < 1) {
      return bad(`${sats} sat buys ${coins} ZPC at ${BRIDGE.sats_per_coin} sat/coin`);
    }
    // Exact sat arithmetic: no float ever touches the amount. Worst case, a
    // 2^53-sat float error would ask for a different payment than quoted.
    const whole = Math.floor(sats / 100_000_000);
    const fraction = String(sats % 100_000_000).padStart(8, '0');
    const amount = `${whole}.${fraction}`;
    return json({
      status: 'request',
      btc_address: btcAddress,
      zpc_address: zpcAddress,
      sats,
      amount_btc: amount,
      sats_per_coin: BRIDGE.sats_per_coin,
      coins,
      bip21: `bitcoin:${btcAddress}?amount=${amount}`,
    });
  }

  if (method === 'POST' && path === '/bridge/btc/credit') {
    const { body, error } = await readBody(request);
    if (error) return error;
    if (!env.NODE_SECRET) return bad('this node has no NODE_SECRET, so it cannot authorise a credit', 503);
    const txid = String(body.txid ?? '').trim();
    const zpcAddress = String(body.zpc_address ?? '').toLowerCase();
    const sats = Number(body.sats);
    const authorization = String(body.authorization ?? '');
    if (!txid) return bad('a BTC credit needs the transaction id');
    if (!zpcAddress) return bad('zpc_address is required');
    if (!Number.isInteger(sats) || sats <= 0) return bad('sats must be a positive whole number');
    if (sats < BRIDGE.dust_floor_sat) return bad(`${sats} sat is below the dust floor`);
    if (!(await bridgeVerify(env.NODE_SECRET, creditAdminLine(txid, zpcAddress, sats), authorization))) {
      return bad('only the node operator can credit a bitcoin payment', 403);
    }
    const already = await db.prepare('SELECT * FROM bridge_btc WHERE txid = ?').bind(txid).first();
    if (already) return json({ status: 'already-credited', already_credited: true, coins: already.coins });

    const key = `bridge:remainder:${zpcAddress}`;
    const carried = await db.prepare('SELECT v FROM meta WHERE k = ?').bind(key).first();
    const total = Number(carried?.v ?? 0) + sats;
    const coins = Math.floor(total / BRIDGE.sats_per_coin);
    const remainder = total - coins * BRIDGE.sats_per_coin;
    const at = Math.floor(Date.now() / 1000);
    await db.batch([
      db
        .prepare('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v')
        .bind(key, String(remainder)),
      db
        .prepare(
          'INSERT INTO ledger (address, balance) VALUES (?, ?) ON CONFLICT(address) DO UPDATE SET balance = balance + excluded.balance',
        )
        .bind(zpcAddress, coins),
      db
        .prepare(
          'INSERT INTO bridge_btc (txid, zpc_address, sats, coins, remainder_sat, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .bind(txid, zpcAddress, sats, coins, remainder, at),
    ]);
    return json({
      status: 'credited',
      already_credited: false,
      txid,
      zpc_address: zpcAddress,
      sats,
      coins,
      remainder_sat: remainder,
    });
  }

  if (method === 'POST' && path === '/block') {
    const { body, error } = await readBody(request);
    if (error) return error;
    const raw = body.block ?? body;
    const aid = String(raw.archive_id ?? '');
    let truth;
    try {
      truth = await digestFor(request, env, aid);
    } catch (err) {
      return bad(err.message, 400);
    }
    let accepted;
    try {
      accepted = await addBlock(state, raw, truth);
    } catch (err) {
      return bad(err.message, 400);
    }
    const { block, reward, prizeWallet } = accepted;
    await db.batch([
      db.prepare('INSERT INTO blocks (idx, json) VALUES (?, ?)').bind(block.index, JSON.stringify(block)),
      db.prepare('INSERT INTO ledger (address, balance) VALUES (?, ?) ON CONFLICT(address) DO UPDATE SET balance = balance + excluded.balance').bind(prizeWallet.address, reward),
      db.prepare('INSERT OR REPLACE INTO wallets (address, public_key, block, paid, created_at) VALUES (?, ?, ?, ?, ?)').bind(prizeWallet.address, prizeWallet.public_key, prizeWallet.block, prizeWallet.paid, prizeWallet.created_at),
      db.prepare('UPDATE meta SET v = CAST(CAST(v AS INTEGER) + ? AS TEXT) WHERE k = ?').bind(reward, 'mined_supply'),
    ]);
    return json({
      accepted: true,
      height: block.index,
      miner: block.miner_address,
      reward,
      balance: state.ledger[prizeWallet.address] ?? reward,
      hash: block.hash,
      prize_wallet: prizeWallet,
    });
  }

  if (method === 'POST' && path === '/mine') {
    const { body, error } = await readBody(request);
    if (error) return error;
    const address = String(body.address ?? '').trim();
    if (!address) return bad('address is required');
    const aid = nextArchive(state);
    let digest;
    try {
      digest = await digestFor(request, env, aid);
    } catch (err) {
      return bad(err.message, 500);
    }
    const tip = state.blocks[state.blocks.length - 1];
    const candidate = {
      index: tip.index + 1,
      timestamp: Math.floor(Date.now() / 1000),
      prev_hash: tip.hash,
      archive_id: aid,
      archive_digest: digest,
      miner_address: address,
      target_bits: CONFIG.difficulty_bits,
      nonce: 0,
      hash: '',
    };
    const found = await mine(headerFor(candidate), CONFIG.difficulty_bits, {
      maxIters: 3_000_000,
      deadline: Date.now() + 12_000,
    });
    if (!found) return bad('no proof found inside this node\'s work budget; mine externally and POST /block', 503);
    candidate.nonce = found.nonce;
    candidate.hash = found.hash;
    let accepted;
    try {
      accepted = await addBlock(state, candidate, digest);
    } catch (err) {
      return bad(err.message, 500);
    }
    await db.batch([
      db.prepare('INSERT INTO blocks (idx, json) VALUES (?, ?)').bind(candidate.index, JSON.stringify(candidate)),
      db.prepare('INSERT INTO ledger (address, balance) VALUES (?, ?) ON CONFLICT(address) DO UPDATE SET balance = balance + excluded.balance').bind(accepted.prizeWallet.address, accepted.reward),
      db.prepare('INSERT OR REPLACE INTO wallets (address, public_key, block, paid, created_at) VALUES (?, ?, ?, ?, ?)').bind(accepted.prizeWallet.address, accepted.prizeWallet.public_key, accepted.prizeWallet.block, accepted.prizeWallet.paid, accepted.prizeWallet.created_at),
      db.prepare('UPDATE meta SET v = CAST(CAST(v AS INTEGER) + ? AS TEXT) WHERE k = ?').bind(accepted.reward, 'mined_supply'),
    ]);
    return json({
      accepted: true,
      height: candidate.index,
      miner: address,
      reward: accepted.reward,
      balance: state.ledger[accepted.prizeWallet.address] ?? accepted.reward,
      hash: candidate.hash,
      nonce: candidate.nonce,
      archive_id: aid,
      prize_wallet: accepted.prizeWallet,
    });
  }

  return bad('not found', 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const api =
      url.pathname === '/info' || url.pathname === '/chain' || url.pathname === '/challenge' ||
      url.pathname === '/archives' || url.pathname === '/archive' || url.pathname === '/wallets' ||
      url.pathname === '/price' || url.pathname === '/balances' || url.pathname === '/block' ||
      url.pathname === '/mine' || url.pathname === '/mining' || url.pathname === '/transfer' ||
      url.pathname === '/transfers' ||
      url.pathname === '/bridge' || url.pathname.startsWith('/bridge/');

    if (api) {
      try {
        return await handleApi(request, env, url);
      } catch (err) {
        return bad(`node error: ${err.message}`, 500);
      }
    }
    // static assets; the page has no client-side router, so an unknown path is
    // a real 404 rather than a masked index.html
    return env.ASSETS.fetch(request);
  },
};

export { normalizeBlock, nextArchive, digestFor };
