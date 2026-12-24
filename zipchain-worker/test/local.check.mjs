// End-to-end checks for the ZipChain Worker: the real fetch handler, real
// routes, and real SQL — executed against node:sqlite through a small D1
// adapter so a SQL mistake or a broken route shows up before deployment.
//
// Run: node zipchain-worker/test/local.check.mjs

import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { deriveKeypair, personalDigest, signDigest } from '../src/secp256k1.js';
import worker, { archiveDigest, CONFIG, rewardFor, transferMessage } from '../src/worker.js';

const hexOf = (bytes) => {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) out += bytes[i].toString(16).padStart(2, '0');
  return out;
};

const here = dirname(fileURLToPath(import.meta.url));
const publicDir = join(here, '..', 'public');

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

function equal(actual, expected, label) {
  if (actual !== expected) {
    throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}
function assert(condition, message) {
  if (!condition) throw new Error(message);
}

// --- D1 adapter over node:sqlite -------------------------------------------
class Stmt {
  constructor(db, sql) {
    this.db = db;
    this.sql = sql;
    this.args = [];
  }
  bind(...args) {
    this.args = args.map((v) => (v === undefined ? null : v));
    return this;
  }
  async run() {
    const info = this.db.prepare(this.sql).run(...this.args);
    return { success: true, meta: { changes: Number(info.changes ?? 0) } };
  }
  async all() {
    return { results: this.db.prepare(this.sql).all(...this.args) };
  }
  async first() {
    return this.db.prepare(this.sql).get(...this.args) ?? null;
  }
}

class D1 {
  constructor(db) {
    this.db = db;
  }
  prepare(sql) {
    return new Stmt(this.db, sql);
  }
  async batch(statements) {
    const out = [];
    for (const statement of statements) out.push(await statement.run());
    return out;
  }
  async exec(sql) {
    this.db.exec(sql);
    return { count: 0 };
  }
}

// --- static assets ---------------------------------------------------------
const types = { '.html': 'text/html; charset=utf-8', '.zip': 'application/zip', '.js': 'text/javascript' };

const ASSETS = {
  async fetch(input) {
    const request = input instanceof Request ? input : new Request(input);
    const url = new URL(request.url);
    const path = url.pathname === '/' ? '/index.html' : url.pathname;
    try {
      const bytes = await readFile(join(publicDir, path.replace(/^\//, '')));
      const ext = path.slice(path.lastIndexOf('.'));
      return new Response(bytes, { status: 200, headers: { 'content-type': types[ext] ?? 'application/octet-stream' } });
    } catch {
      return new Response('not found', { status: 404 });
    }
  },
};

const SECRET = 'local-check-secret';

function makeEnv(db) {
  return { DB: new D1(db), ASSETS, NODE_SECRET: SECRET };
}

async function call(env, path, { method = 'GET', body } = {}) {
  const request = new Request(`https://zipchain.test${path}`, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const res = await worker.fetch(request, env);
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, json, text, headers: res.headers };
}

async function main() {
  console.log('ZipChain worker end-to-end\n');

  // In the OS temp directory, not beside the test: a check that leaves its
  // database in the tree makes `git status` dirty after every run.
  const dbFile = join(tmpdir(), 'zipchain-local-check.sqlite');
  const { rm } = await import('node:fs/promises');
  await rm(dbFile, { force: true });

  const sqlite = new DatabaseSync(dbFile);
  const env = makeEnv(sqlite);

  let minedNonce = null;
  let prizeAddress = '';

  await check('GET /info reports a genesis-only chain', async () => {
    const res = await call(env, '/info');
    equal(res.status, 200, 'status');
    equal(res.json.chain, 'ZipChain', 'chain');
    equal(res.json.coin, 'ZipCoin', 'coin');
    equal(res.json.height, 0, 'height');
    equal(res.json.difficulty_bits, 16, 'difficulty');
    equal(res.json.wallets_issued, 0, 'wallets issued');
    assert(/fresh wallet/.test(res.json.prize), `prize rule: ${res.json.prize}`);
  });

  await check('GET /mining answers the next reward and the halving schedule', async () => {
    const res = await call(env, '/mining');
    equal(res.status, 200, 'status');
    equal(res.json.chain, 'ZipChain', 'chain');
    equal(res.json.height, 0, 'height');
    equal(res.json.next_block, 1, 'next block');
    equal(res.json.rules.difficulty_bits, 16, 'difficulty');
    equal(res.json.rules.reward_now, 1, 'reward now');
    equal(res.json.rules.reward_floor, 1, 'reward floor');
    equal(res.json.rules.halving_interval_blocks, 1000, 'halving interval');
    equal(res.json.rules.era, 0, 'era');
    equal(res.json.rules.next_halving_height, 1000, 'next halving');
    equal(res.json.rules.blocks_until_halving, 999, 'blocks until halving');
    equal(res.json.rules.supply_cap, null, 'no supply cap');
    equal(res.json.mined_supply, 0, 'mined supply');
    equal(res.json.remaining_supply, null, 'remaining supply is unlimited');
    assert(/sha256/.test(res.json.rules.pow), `pow rule: ${res.json.rules.pow}`);
    // Supply is unlimited: the route reports no cap and the full schedule.
    equal(res.json.rules.cap_enforced, false, 'cap is not enforced');
    assert(/no supply cap/.test(res.json.rules.cap_rule), `cap rule: ${res.json.rules.cap_rule}`);
    equal(res.json.capped, false, 'not capped at height 0');
  });

  await check('the reward is clamped to the remaining supply', async () => {
    // The schedule alone ignores the cap, which is why the caller passes what is
    // left: the last block pays the remainder and a block past the cap pays 0.
    equal(rewardFor(1), 1, 'scheduled reward');
    equal(rewardFor(1, CONFIG, 0), 0, 'at the cap a block pays nothing');
    equal(rewardFor(1, CONFIG, 0.5), 0.5, 'the last block pays the remainder');
    equal(rewardFor(1, CONFIG, 7), 1, 'below the remainder the schedule stands');
  });

  await check('GET /chain has genesis and an empty ledger', async () => {
    const res = await call(env, '/chain');
    equal(res.json.block_count, 1, 'block_count');
    equal(res.json.blocks[0].index, 0, 'genesis index');
    equal(res.json.blocks[0].archive_id, 'genesis', 'genesis archive');
    equal(res.json.token_price_aud, 1, 'genesis price');
    equal(Object.keys(res.json.ledger).length, 0, 'ledger size');
  });

  await check('genesis is only created once', async () => {
    await call(env, '/chain');
    await call(env, '/info');
    const rows = sqlite.prepare('SELECT COUNT(*) AS n FROM blocks').get();
    equal(Number(rows.n), 1, 'block rows');
  });

  await check('GET /challenge names the first archive and the tip', async () => {
    const res = await call(env, '/challenge');
    equal(res.json.archive_id, 'lib1', 'archive');
    equal(res.json.target_bits, 16, 'bits');
    equal(res.json.height, 0, 'height');
    assert(res.json.prev_hash.length === 64, 'prev_hash');
  });

  await check('GET /archive serves the zip whose digest the node trusts', async () => {
    const res = await worker.fetch(new Request('https://zipchain.test/archive?id=lib1'), env);
    equal(res.status, 200, 'status');
    equal(res.headers.get('content-type'), 'application/zip', 'content-type');
    const bytes = new Uint8Array(await res.arrayBuffer());
    assert(bytes.length > 1000, 'archive body');
    equal(bytes[0], 0x50, 'PK signature');
    equal(
      await archiveDigest(bytes),
      '01b0746b3a7f9c418ae2f6c7b98bbc1558ef6a806b15f3b94fe9426fd9878f0f',
      'served digest',
    );
  });

  await check('GET /archives never exposes digests or payload secrets', async () => {
    const res = await call(env, '/archives');
    const body = JSON.stringify(res.json);
    assert(!body.includes('digest'), 'digest leaked');
    assert(!body.includes('PRIZE-'), 'payload secret leaked');
  });

  await check('POST /mine pays the prize into a newly minted wallet', async () => {
    const res = await call(env, '/mine', { method: 'POST', body: { address: '0xminer-one' } });
    equal(res.status, 200, `status (${res.text.slice(0, 200)})`);
    equal(res.json.accepted, true, 'accepted');
    equal(res.json.reward, 1, 'reward');
    equal(res.json.height, 1, 'height');
    minedNonce = res.json.nonce;

    const wallet = res.json.prize_wallet;
    assert(wallet, 'no prize wallet returned');
    assert(/^0x[0-9a-f]{40}$/.test(wallet.address), `address shape: ${wallet.address}`);
    equal(wallet.block, 1, 'wallet block');
    equal(wallet.paid, 1, 'wallet paid');
    // The prize is only worth anything if the key it hands back derives the
    // address it credited — the shape check above would pass on a hash too.
    assert(/^[0-9a-f]{64}$/.test(wallet.private_key), `key shape: ${wallet.private_key}`);
    equal(deriveKeypair(wallet.private_key).address, wallet.address, 'prize key derives the prize address');
    prizeAddress = wallet.address;

    const blockRow = sqlite.prepare('SELECT json FROM blocks WHERE idx = 1').get();
    assert(blockRow, 'block row missing');
    const meta = sqlite.prepare("SELECT v FROM meta WHERE k = 'mined_supply'").get();
    equal(Number(meta.v), 1, 'mined supply');
    const ledger = sqlite.prepare('SELECT balance FROM ledger WHERE address = ?').get(wallet.address);
    equal(Number(ledger.balance), 1, 'ledger row is the prize wallet');
    const walletRow = sqlite.prepare('SELECT public_key FROM wallets WHERE address = ?').get(wallet.address);
    equal(walletRow.public_key, wallet.public_key, 'wallet row');
    const minerRow = sqlite.prepare('SELECT balance FROM ledger WHERE address = ?').get('0xminer-one');
    assert(!minerRow, 'the miner address should hold nothing: the prize is the wallet');
  });

  await check('GET /balances reads the prize wallet balance', async () => {
    const res = await call(env, `/balances?address=${prizeAddress}`);
    equal(res.json.balance, 1, 'balance');
    const missing = await call(env, '/balances?address=0xstranger');
    equal(missing.json.balance, 0, 'unknown balance');
  });

  await check('GET /wallets lists the wallets but never the keys', async () => {
    const res = await call(env, '/wallets');
    equal(res.json.count, 1, 'count');
    equal(res.json.wallets[0].address, prizeAddress, 'address');
    equal(res.json.wallets[0].balance, 1, 'balance');
    assert(!JSON.stringify(res.json.wallets).includes('private_key'), 'a private key leaked into the listing');
  });

  await check('a restart (fresh D1 handle) keeps the chain and its wallets', async () => {
    const reopened = new DatabaseSync(dbFile);
    const env2 = makeEnv(reopened);
    const res = await call(env2, '/chain');
    equal(res.json.block_count, 2, 'block count after reopen');
    equal(res.json.mined_supply, 1, 'supply after reopen');
    equal(res.json.ledger[prizeAddress], 1, 'ledger after reopen');
    const wallets = await call(env2, '/wallets');
    equal(wallets.json.count, 1, 'wallets after reopen');
    reopened.close();
  });

  const tip = async () => (await call(env, '/chain')).json.blocks.at(-1);

  await check('POST /transfer moves a balance with a signed message', async () => {
    // Hardhat's account #0 — a fixed key, so the address below is the one any
    // wallet derives from it and the signature is one a real wallet would make.
    const key = 'ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
    const from = deriveKeypair(key).address;
    const to = `0x${'ab'.repeat(20)}`;
    sqlite
      .prepare(
        'INSERT INTO ledger (address, balance) VALUES (?, ?) ON CONFLICT(address) DO UPDATE SET balance = excluded.balance',
      )
      .run(from, 500);

    const message = transferMessage(from, to, 120, 0);
    const signature = signDigest(`0x${hexOf(personalDigest(message))}`, key);
    const res = await call(env, '/transfer', {
      method: 'POST',
      body: { from, to, amount: 120, nonce: 0, signature },
    });
    equal(res.status, 200, `status (${res.text.slice(0, 200)})`);
    equal(res.json.transferred, 120, 'amount');
    // 1% of 120, floored — the same rule the PHP node applies, credited to
    // zpc-inflation and counted as supply. The spent amount is minted back to
    // the sender at once, so the sender loses only the 1-unit fee.
    equal(res.json.fee, 1, 'transfer fee');
    equal(res.json.fee_bps, 100, 'fee basis points');
    equal(res.json.balance, 499, 'sender balance after fee, with the spend refilled');
    equal(res.json.recipient_balance, 120, 'recipient balance');

    const read = await call(env, `/balances?address=${to}`);
    equal(read.json.balance, 120, 'the node reads the new balance back');

    // The same signature again is a replay: the nonce has moved on.
    const replay = await call(env, '/transfer', {
      method: 'POST',
      body: { from, to, amount: 120, nonce: 0, signature },
    });
    equal(replay.status, 400, 'replay status');
    assert(/nonce/.test(replay.json.error), `replay error was: ${replay.json.error}`);

    // Someone else's key cannot move this balance by naming the sender.
    const thiefKey = '4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318';
    const forged = transferMessage(from, to, 10, 1);
    const forgedSig = signDigest(`0x${hexOf(personalDigest(forged))}`, thiefKey);
    const stolen = await call(env, '/transfer', {
      method: 'POST',
      body: { from, to, amount: 10, nonce: 1, signature: forgedSig },
    });
    equal(stolen.status, 400, 'forged status');
    assert(/not from that address/.test(stolen.json.error), `forged error was: ${stolen.json.error}`);

    // A valid signature for more than the balance is refused, not clamped.
    const greedy = transferMessage(from, to, 10_000, 1);
    const greedySig = signDigest(`0x${hexOf(personalDigest(greedy))}`, key);
    const tooMuch = await call(env, '/transfer', {
      method: 'POST',
      body: { from, to, amount: 10_000, nonce: 1, signature: greedySig },
    });
    equal(tooMuch.status, 402, 'insufficient status');

    const listed = await call(env, `/transfers?address=${from}`);
    equal(listed.json.count, 1, 'one transfer recorded');
  });

  await check('POST /block rejects the wrong difficulty', async () => {
    const head = await tip();
    const fixture = JSON.parse(await readFile(join(here, '..', 'fixtures', 'sample-block.json'), 'utf8'));
    const block = { ...fixture.block, index: head.index + 1, prev_hash: head.hash, target_bits: 10 };
    const res = await call(env, '/block', { method: 'POST', body: { block } });
    equal(res.status, 400, 'status');
    assert(/wrong difficulty/.test(res.json.error), `error was: ${res.json.error}`);
  });

  await check('POST /block rejects a digest that is not the real archive', async () => {
    const head = await tip();
    const fixture = JSON.parse(await readFile(join(here, '..', 'fixtures', 'sample-block.json'), 'utf8'));
    const block = {
      ...fixture.block,
      index: head.index + 1,
      prev_hash: head.hash,
      target_bits: 16,
      archive_digest: 'ab'.repeat(32),
    };
    const res = await call(env, '/block', { method: 'POST', body: { block } });
    equal(res.status, 400, 'status');
    assert(/archive_digest/.test(res.json.error), `error was: ${res.json.error}`);
  });

  await check('POST /block rejects a stale prev_hash', async () => {
    const fixture = JSON.parse(await readFile(join(here, '..', 'fixtures', 'sample-block.json'), 'utf8'));
    const block = { ...fixture.block, target_bits: 16, index: 2, prev_hash: fixture.block.prev_hash };
    const res = await call(env, '/block', { method: 'POST', body: { block } });
    equal(res.status, 400, 'status');
    assert(/prev_hash/.test(res.json.error), `error was: ${res.json.error}`);
  });

  await check('POST /block rejects a non-JSON body', async () => {
    const request = new Request('https://zipchain.test/block', { method: 'POST', body: 'nope' });
    const res = await worker.fetch(request, env);
    equal(res.status, 400, 'status');
    const body = await res.json();
    assert(/JSON body/.test(body.error), `error was: ${body.error}`);
  });

  await check('the retired shop routes are gone', async () => {
    for (const path of ['/catalogue', '/redeem', '/fulfil', '/redemptions']) {
      const res = await call(env, path, { method: path === '/catalogue' ? 'GET' : 'POST', body: path === '/catalogue' ? undefined : {} });
      equal(res.status, 404, `${path} status`);
    }
  });

  await check('an unknown route is a real 404 and / serves the page', async () => {
    const missing = await call(env, '/nope-not-a-route');
    equal(missing.status, 404, 'api 404');
    const root = await call(env, '/');
    equal(root.status, 200, 'root status');
    assert(root.text.includes('ZipChain'), 'index.html served');
  });

  await check('the mined nonce is on the chain that /chain reports', async () => {
    const res = await call(env, '/chain');
    equal(res.json.blocks[1].nonce, minedNonce, 'nonce');
    equal(res.json.blocks[1].miner_address, '0xminer-one', 'miner');
  });

  sqlite.close();
  console.log(`\n${passes} passed, ${failures} failed`);
  if (failures) process.exitCode = 1;
}

await main();
