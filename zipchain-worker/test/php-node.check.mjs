// Cross-implementation checks against the PHP node on shared hosting.
//
// The PHP node is a third implementation of the same rules. The strongest test
// is not "does it answer" but "does it accept a block mined by a different
// implementation": a block is only valid if the PHP node's canonical JSON, zip
// digest, PoW target and validation agree with the JavaScript ones.
//
//   # against a local node
//   php -S 127.0.0.1:8899 deploy/x10hosting/api/zipchain/router.php
//   node zipchain-worker/test/php-node.check.mjs
//
//   # against the deployed node
//   BASE=https://<site-domain>/api/zipchain node zipchain-worker/test/php-node.check.mjs
//
// Mining one block writes to the chain, so a run against the live node does
// leave a reward behind. That is the point of it, and it is why the address is
// named in the output.

import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { deriveKeypair, personalDigest, signDigest } from '../src/secp256k1.js';
import { archiveDigest, genesisBlock, headerFor, mine, transferMessage } from '../src/worker.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const NODE_DIR = path.resolve(HERE, '..', '..', 'deploy', 'x10hosting', 'api', 'zipchain');
const TEMPLATES = path.resolve(HERE, '..', '..', 'scripts', 'templates');

const hexOf = (bytes) => {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) out += bytes[i].toString(16).padStart(2, '0');
  return out;
};

const BASE = (process.env.BASE || 'http://127.0.0.1:8899/api/zipchain').replace(/\/$/, '');
const PHP_BIN = process.env.PHP_BIN || 'php';

/** A node this process can reach on its own machine, and so may reset. */
const isLocalNode = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/)/.test(BASE);
const DIFFICULTY = 16;
const MINER = '0xphp-port-check';

// from the Python node, for the same archive bytes
const PY_DIGEST_LIB1 = '01b0746b3a7f9c418ae2f6c7b98bbc1558ef6a806b15f3b94fe9426fd9878f0f';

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

// `connection: close` because a single-worker PHP server (and some shared hosts)
// can stall waiting on a kept-alive socket instead of serving the next request.
async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      connection: 'close',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  return { status: res.status, json: parsed, text };
}

async function main() {
  console.log(`ZipChain PHP node at ${BASE}\n`);

  const info = await api('/info');
  if (info.status !== 200) {
    console.log(`cannot reach the node (HTTP ${info.status}) — start it or set BASE`);
    process.exitCode = 1;
    return;
  }

  await check('GET /info identifies the chain and its prize rule', async () => {
    equal(info.json.chain, 'ZipChain', 'chain');
    equal(info.json.symbol, 'ZPC', 'symbol');
    equal(info.json.difficulty_bits, DIFFICULTY, 'difficulty');
    equal(info.json.block_reward, 1, 'reward');
    assert(/fresh wallet/.test(info.json.prize), `prize rule: ${info.json.prize}`);
  });

  await check('GET /chain has a genesis block', async () => {
    const res = await api('/chain');
    const genesis = res.json.blocks[0];
    equal(genesis.index, 0, 'index');
    equal(genesis.archive_id, 'genesis', 'archive');
    equal(genesis.miner_address, 'genesis', 'miner');
    assert(res.json.block_count === res.json.blocks.length, 'block_count');
  });

  await check('two reads agree on the tip, even before anything is written', async () => {
    // Genesis hashes its own timestamp. A node that invents one per request
    // hands out a different tip each time, so a block mined against the first
    // answer is rejected with "prev_hash does not match tip" by the second.
    // This runs while the chain is still genesis, which is when it bites.
    const a = (await api('/challenge')).json;
    const b = (await api('/challenge')).json;
    equal(a.prev_hash, b.prev_hash, 'the tip changed between two reads');
    equal(a.height, b.height, 'the height changed between two reads');
  });

  await check('GET /challenge hands out the current archive, not its digest', async () => {
    const res = await api('/challenge');
    assert(['lib1', 'lib2', 'lib3'].includes(res.json.archive_id), `archive ${res.json.archive_id}`);
    equal(res.json.target_bits, DIFFICULTY, 'bits');
    // prev_hash and the field names may be there; a 64-hex *value* anywhere else
    // would be the digest, which is the key to the prize payload.
    const values = JSON.stringify({ ...res.json, header_fields: undefined, prev_hash: undefined, how: undefined });
    assert(!/[0-9a-f]{64}/.test(values), 'an archive digest leaked in the challenge');
    assert(!JSON.stringify(res.json).includes('PRIZE-'), 'a payload secret leaked');
  });

  await check('GET /archive serves bytes whose digest is the Python digest', async () => {
    const res = await fetch(`${BASE}/archive?id=lib1`, { headers: { connection: 'close' } });
    equal(res.status, 200, 'status');
    equal(res.headers.get('content-type'), 'application/zip', 'content-type');
    const bytes = new Uint8Array(await res.arrayBuffer());
    equal(await archiveDigest(bytes), PY_DIGEST_LIB1, 'digest');
  });

  let prizeAddress = '';

  await check('a block mined in JavaScript is accepted by the PHP node', async () => {
    const challenge = (await api('/challenge')).json;
    const archive = await fetch(`${BASE}/archive?id=${challenge.archive_id}`, { headers: { connection: 'close' } });
    const digest = await archiveDigest(new Uint8Array(await archive.arrayBuffer()));

    const block = {
      index: challenge.height + 1,
      timestamp: Math.floor(Date.now() / 1000),
      prev_hash: challenge.prev_hash,
      archive_id: challenge.archive_id,
      archive_digest: digest,
      miner_address: MINER,
      target_bits: challenge.target_bits,
      nonce: 0,
      hash: '',
    };
    const found = await mine(headerFor(block), challenge.target_bits, { maxIters: 5_000_000 });
    assert(found, 'the local miner gave up');
    block.nonce = found.nonce;
    block.hash = found.hash;

    const res = await api('/block', { method: 'POST', body: { block } });
    equal(res.status, 200, `status (${res.text.slice(0, 200)})`);
    equal(res.json.accepted, true, 'accepted');
    equal(res.json.height, block.index, 'height');
    equal(res.json.miner, MINER, 'miner');
    const wallet = res.json.prize_wallet;
    assert(wallet, 'no prize wallet came back');
    assert(/^0x[0-9a-f]{40}$/.test(wallet.address), `prize address shape: ${wallet.address}`);
    assert(/^[0-9a-f]{64}$/.test(wallet.private_key), 'prize private key');
    equal(wallet.paid, 1, 'prize paid');
    prizeAddress = wallet.address;

    const balance = await api(`/balances?address=${prizeAddress}`);
    equal(balance.json.balance, 1, 'prize wallet balance');
    console.log(`     mined block ${block.index} at nonce ${block.nonce}; prize wallet ${prizeAddress} holds 1`);
  });

  await check('the same block cannot be submitted twice', async () => {
    const chain = (await api('/chain')).json;
    const tip = chain.blocks.at(-1);
    const replay = { ...tip, timestamp: tip.timestamp };
    const res = await api('/block', { method: 'POST', body: { block: replay } });
    equal(res.status, 400, 'status');
    assert(/bad index/.test(res.json.error), `error was: ${res.json.error}`);
  });

  await check('a block with an invented archive digest is rejected', async () => {
    const chain = (await api('/chain')).json;
    const tip = chain.blocks.at(-1);
    const block = {
      index: tip.index + 1,
      timestamp: Math.floor(Date.now() / 1000),
      prev_hash: tip.hash,
      archive_id: 'lib1',
      archive_digest: 'ab'.repeat(32),
      miner_address: MINER,
      target_bits: DIFFICULTY,
      nonce: 0,
      hash: '00'.repeat(32),
    };
    const res = await api('/block', { method: 'POST', body: { block } });
    equal(res.status, 400, 'status');
    assert(/archive_digest/.test(res.json.error), `error was: ${res.json.error}`);
  });

  await check('a block with a broken proof is rejected', async () => {
    const chain = (await api('/chain')).json;
    const tip = chain.blocks.at(-1);
    const challenge = (await api('/challenge')).json;
    const archive = await fetch(`${BASE}/archive?id=${challenge.archive_id}`, { headers: { connection: 'close' } });
    const digest = await archiveDigest(new Uint8Array(await archive.arrayBuffer()));
    const block = {
      index: tip.index + 1,
      timestamp: Math.floor(Date.now() / 1000),
      prev_hash: tip.hash,
      archive_id: challenge.archive_id,
      archive_digest: digest,
      miner_address: MINER,
      target_bits: DIFFICULTY,
      nonce: 1,
      hash: 'ff'.repeat(32),
    };
    const res = await api('/block', { method: 'POST', body: { block } });
    equal(res.status, 400, 'status');
    assert(/proof-of-work/.test(res.json.error), `error was: ${res.json.error}`);
  });

  await check('POST /mine mines on the node itself', async () => {
    const res = await api('/mine', { method: 'POST', body: { address: '0xphp-self-mined' } });
    equal(res.status, 200, `status (${res.text.slice(0, 200)})`);
    equal(res.json.accepted, true, 'accepted');
    assert(/^0x[0-9a-f]{40}$/.test(res.json.prize_wallet.address), 'prize wallet from /mine');
    const block = (await api('/chain')).json.blocks.at(-1);
    equal(block.hash, res.json.hash, 'tip hash');
    equal(block.nonce, res.json.nonce, 'tip nonce');
    equal(block.miner_address, '0xphp-self-mined', 'miner identity stays on the block');
  });

  await check('GET /wallets lists the prizes without their keys', async () => {
    const res = await api('/wallets');
    assert(res.json.count >= 2, `count ${res.json.count}`);
    const listed = res.json.wallets.find((wallet) => wallet.address === prizeAddress);
    assert(listed, 'the prize wallet is not listed');
    equal(listed.balance, 1, 'listed balance');
    assert(!JSON.stringify(res.json.wallets).includes('private_key'), 'a private key leaked into the listing');
  });

  await check('a transfer signed in JavaScript is accepted by the PHP node', async () => {
    // The prize key is generated by PHP; the signature is made here. So this
    // crosses the two implementations in the direction that matters: a key one
    // node minted, authorising a transfer the other node has to verify.
    const minted = await api('/mine', { method: 'POST', body: { address: '0xphp-transfer-test' } });
    equal(minted.status, 200, `mine status (${minted.text.slice(0, 200)})`);
    const prize = minted.json.prize_wallet;
    assert(/^[0-9a-f]{64}$/.test(prize.private_key), 'the prize key was not returned');
    equal(deriveKeypair(prize.private_key).address, prize.address, 'the prize key derives its own address');

    const to = `0x${'cd'.repeat(20)}`;
    // The prize is worth whatever the node just paid — one coin under the
    // current rule — so the transfer spends exactly that. A fixed 30 was sized
    // for the 50-coin era and now asks a one-coin wallet for thirty.
    const amount = prize.paid;
    assert(amount > 0, `the prize paid ${amount}`);

    // Another key cannot spend this balance by naming the sender. This runs
    // while the wallet still holds its prize, so the signature is the only
    // thing wrong with the request.
    const thiefKey = '4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318';
    const forged = signDigest(`0x${hexOf(personalDigest(transferMessage(prize.address, to, amount, 0)))}`, thiefKey);
    const stolen = await api('/transfer', {
      method: 'POST',
      body: { from: prize.address, to, amount, nonce: 0, signature: forged },
    });
    equal(stolen.status, 400, `forged status (${stolen.text.slice(0, 120)})`);

    const message = transferMessage(prize.address, to, amount, 0);
    const signature = signDigest(`0x${hexOf(personalDigest(message))}`, prize.private_key);

    const sent = await api('/transfer', {
      method: 'POST',
      body: { from: prize.address, to, amount, nonce: 0, signature },
    });
    equal(sent.status, 200, `transfer status (${sent.text.slice(0, 200)})`);
    equal(sent.json.transferred, amount, 'amount');
    // Spent coins are minted back to the sender at once, so the sender keeps
    // the amount and loses only the fee (zero here for a one-coin transfer).
    equal(sent.json.refilled, amount, 'refilled amount');
    equal(sent.json.balance, amount, 'sender balance is refilled');

    const readBack = await api(`/balances?address=${to}`);
    equal(readBack.json.balance, amount, 'the node reads the recipient balance back');

    // The same signature again is a replay: the nonce has moved on, and the
    // node checks the nonce before the balance, so this is a 400 and not a 402.
    const replay = await api('/transfer', {
      method: 'POST',
      body: { from: prize.address, to, amount, nonce: 0, signature },
    });
    equal(replay.status, 400, `replay status (${replay.text.slice(0, 120)})`);
  });

  await check('the supply numbers reconcile with the ledger', async () => {
    // The live chain sat 25 ZPC "short" of mined+allocated for days because a
    // purchase in the first deployment's shop burned coin and nothing counted
    // the burn. Every one of these has to hold, or a real gap hides behind a
    // number nobody can check.
    const info = (await api('/info')).json;
    const chain = (await api('/chain')).json;
    const ledgerTotal = Object.values(chain.ledger).reduce((sum, balance) => sum + balance, 0);

    equal(info.ledger_total, ledgerTotal, 'ledger_total');
    equal(info.total_supply, info.mined_supply + info.allocated_supply + (info.refill_supply ?? 0), 'total = mined + allocated + refill');
    equal(info.circulating_supply, info.total_supply - info.burned_supply, 'circulating = total - burned');
    equal(info.circulating_supply, ledgerTotal, 'circulating = every wallet added up');
    equal(chain.circulating_supply, info.circulating_supply, 'chain and info agree');
    console.log(`     mined ${info.mined_supply}, burned ${info.burned_supply}, refill ${info.refill_supply ?? 0}, circulating ${info.circulating_supply}, ledger ${ledgerTotal}`);
  });

  await check('parallel writes neither lose a block nor corrupt the state', async () => {
    // The node's own server runs with PHP_CLI_SERVER_WORKERS, so these are four
    // PHP processes and not four queued requests. Each one takes the chain lock,
    // reads, mines, writes via rename. What must come out: every block present,
    // supply equal to the ledger, and no state reset to genesis.
    const before = (await api('/chain')).json;
    const results = await Promise.all(
      [1, 2, 3, 4].map((n) => api('/mine', { method: 'POST', body: { address: `0xconcurrent-${n}` } })),
    );
    for (const res of results) equal(res.status, 200, `mine status (${res.text.slice(0, 120)})`);

    const after = (await api('/chain')).json;
    equal(after.height, before.height + 4, 'four blocks landed');
    // What the four blocks paid is the node's answer, not a constant: the prize
    // each miner was handed is the reward that has to appear in mined supply. A
    // hard-coded 200 was four 50-coin blocks and outlived that rule.
    const paid = results.reduce((sum, res) => sum + res.json.prize_wallet.paid, 0);
    assert(paid > 0, `the prizes paid ${paid}`);
    equal(after.mined_supply, before.mined_supply + paid, 'every reward counted');
    const ledgerTotal = Object.values(after.ledger).reduce((sum, balance) => sum + balance, 0);
    equal(ledgerTotal, after.mined_supply + after.allocated_supply + (after.refill_supply ?? 0) - after.burned_supply, 'ledger = mined + allocated + refill - burned');

    const heights = new Set(after.blocks.map((block) => block.index));
    equal(heights.size, after.blocks.length, 'no duplicate block index');
    const hashes = new Set(after.blocks.map((block) => block.hash));
    equal(hashes.size, after.blocks.length, 'no duplicate block hash');
    console.log(`     ${results.length} parallel miners -> height ${after.height}, mined ${after.mined_supply}`);
  });

  await check('an unparseable state file is a 500, not a fresh chain', async () => {
    // This is the failure the atomic write exists for: a crash between truncate
    // and write. Only meaningful against a local node, where the file is here.
    const state = path.join(NODE_DIR, 'data', 'chain.json');
    if (!/127\.0\.0\.1|localhost/.test(BASE) || !existsSync(path.dirname(state))) {
      console.log('     skipped: the node under test is remote');
      return;
    }
    const backup = existsSync(state) ? readFileSync(state) : null;
    try {
      writeFileSync(state, '{"blocks":[{"index":0', 'utf8');
      const res = await api('/info');
      equal(res.status, 500, 'status');
      assert(/did not parse/.test(res.json?.error ?? ''), `error was ${JSON.stringify(res.json)}`);
    } finally {
      if (backup === null) rmSync(state, { force: true });
      else writeFileSync(state, backup);
    }
    // And back to a working node without losing the chain that was there.
    const recovered = await api('/chain');
    equal(recovered.status, 200, 'recovers once the file is readable again');
  });

  await check('a read does not rewrite the chain', async () => {
    // A poll used to take the write lock and replace the file with identical
    // bytes. A write now lands by rename, which changes the inode, so this is
    // the sharp version of "did anything touch it": both inode and mtime must
    // be untouched after reading two endpoints.
    const state = path.join(NODE_DIR, 'data', 'chain.json');
    if (!/127\.0\.0\.1|localhost/.test(BASE) || !existsSync(state)) {
      console.log('     skipped: the node under test is remote');
      return;
    }
    const before = statSync(state);
    await new Promise((resolve) => setTimeout(resolve, 20)); // a write would land in a later mtime tick
    const info = await api('/info');
    const chain = await api('/chain');
    equal(info.status, 200, 'info status');
    equal(chain.status, 200, 'chain status');
    const after = statSync(state);
    equal(after.ino, before.ino, 'the inode changed — a read replaced the state file');
    equal(after.mtimeMs, before.mtimeMs, 'mtime changed — a read rewrote the state');
    equal(after.size, before.size, 'size changed');
  });

  await check('the one-shot scripts use the node\'s lock, not their own', async () => {
    // Two scripts run on the host with write access to the chain. Each used to
    // open data/chain.json itself, which is how the lock stopped meaning
    // anything the moment the node started renaming the file into place.
    for (const name of ['zipchain-allocate.php', 'zipchain-audit.php']) {
      const source = readFileSync(path.join(TEMPLATES, name), 'utf8');
      assert(/lib\/state\.php/.test(source), `${name} does not require lib/state.php`);
      assert(/zipchain_lock\(/.test(source), `${name} never takes the shared lock`);
      assert(!/ftruncate\(/.test(source), `${name} truncates the state in place`);
      assert(!/fopen\([^)]*chain\.json/.test(source), `${name} opens chain.json directly`);
      assert(/ZIPCHAIN_MAX_SUPPLY\s*=\s*null/.test(source), `${name} does not treat ZPC supply as unlimited`);
      assert(/refill_supply/.test(source), `${name} does not account for refill_supply`);
    }
  });

  await check('the one-shot scripts allocate without a cap and audit refill_supply', async () => {
    // Run the real PHP scripts against an isolated state file: one allocation
    // larger than the retired 705,000,000 cap, with refill_supply already in
    // the ledger. The allocation must pass, and the audit must reconcile the
    // refill instead of reporting a gap.
    const version = spawnSync(PHP_BIN, ['-v'], { encoding: 'utf8' });
    if (version.error) {
      console.log('     skipped: php CLI is not available');
      return;
    }
    const sourceDir = [
      process.env.ZIPCHAIN_PHP_SOURCE,
      path.resolve(HERE, '..', '..', 'deploy', 'x10hosting', 'api', 'zipchain'),
      '/var/www/loveriver-api/zipchain',
      path.resolve(HERE, '..', '..', '..', '..', '..', 'var', 'www', 'loveriver-api', 'zipchain'),
    ].filter(Boolean).find((dir) => existsSync(path.join(dir, 'lib', 'state.php')));
    assert(sourceDir, 'PHP node lib/state.php not found for the admin script check');

    const work = mkdtempSync(path.join(tmpdir(), 'zipchain-php-admin-'));
    try {
      mkdirSync(path.join(work, 'data'), { recursive: true, mode: 0o700 });
      cpSync(path.join(sourceDir, 'lib'), path.join(work, 'lib'), { recursive: true });
      for (const name of ['zipchain-allocate.php', 'zipchain-audit.php']) {
        cpSync(path.join(TEMPLATES, name), path.join(work, name));
      }
      const holder = `0x${'aa'.repeat(20)}`;
      const address = `0x${'bb'.repeat(20)}`;
      const statePath = path.join(work, 'data', 'chain.json');
      writeFileSync(statePath, JSON.stringify({
        blocks: [{ index: 0, hash: 'genesis' }],
        ledger: { [holder]: 7, 'zpc-inflation': 7 },
        mined_supply: 0,
        fee_supply: 7,
        refill_supply: 7,
        allocations: [],
        wallets: [],
        nonces: {},
        transfers: [],
        redemptions: [],
        bridge_wraps: [],
        bridge_redeems: [],
        bridge_btc: [],
        bridge_remainder: [],
        bridge_payout_nonce: 0,
      }), 'utf8');

      const runPhp = (name, args = []) => spawnSync(PHP_BIN, [path.join(work, name), ...args], {
        cwd: work,
        encoding: 'utf8',
        env: { ...process.env, ZIPCHAIN_DB_DSN: '', ZIPCHAIN_DB_CONFIG: path.join(work, 'no-db.php') },
      });

      const amount = '1000000000';
      const allocated = runPhp('zipchain-allocate.php', ['--address', address, '--amount', amount, '--reason', 'php node check']);
      equal(allocated.status, 0, `allocate status (${allocated.stderr.trim()})`);
      let report = null;
      try {
        report = JSON.parse(allocated.stdout);
      } catch {
        throw new Error(`allocate did not print JSON: ${allocated.stdout.slice(0, 200)}`);
      }
      equal(report.ok, true, 'allocate ok');
      equal(report.allocated_supply, 1_000_000_000, 'allocated_supply');
      equal(report.refill_supply, 7, 'allocate counts refill_supply');
      equal(report.total_supply, 1_000_000_007, 'allocate total includes refill_supply');
      equal(report.max_supply, null, 'allocate has no cap');
      equal(report.remaining_supply, null, 'allocate remaining_supply');

      const stateAfter = JSON.parse(readFileSync(statePath, 'utf8'));
      equal(stateAfter.ledger[address], 1_000_000_000, 'ledger credit');
      equal(stateAfter.ledger[holder], 7, 'existing ledger preserved');
      equal(stateAfter.refill_supply, 7, 'refill_supply preserved');
      assert(Array.isArray(stateAfter.allocations) && stateAfter.allocations.length === 1, 'allocation was not recorded');

      const audited = runPhp('zipchain-audit.php');
      equal(audited.status, 0, `audit status (${audited.stderr.trim()})`);
      let audit = null;
      try {
        audit = JSON.parse(audited.stdout);
      } catch {
        throw new Error(`audit did not print JSON: ${audited.stdout.slice(0, 200)}`);
      }
      equal(audit.ok, true, 'audit ok');
      equal(audit.max_supply, null, 'audit max_supply');
      equal(audit.remaining_supply, null, 'audit remaining_supply');
      equal(audit.supply_over_cap, 0, 'audit supply_over_cap');
      equal(audit.refill_supply, 7, 'audit reports refill_supply');
      equal(audit.fee_supply, 7, 'audit reports fee_supply');
      equal(audit.total_supply, 1_000_000_007, 'audit total includes refill_supply');
      equal(audit.circulating_supply, 1_000_000_007, 'audit circulating_supply');
      equal(audit.ledger_total, 1_000_000_007, 'audit ledger_total');
      assert(Array.isArray(audit.checks) && audit.checks.every((entry) => entry.ok), 'an audit check failed');
      console.log(`     allocated ${amount} against an unlimited supply; refill ${audit.refill_supply} reconciled`);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  await check('the retired shop routes are gone', async () => {
    for (const [path, method] of [['/catalogue', 'GET'], ['/redeem', 'POST'], ['/fulfil', 'POST'], ['/redemptions', 'GET']]) {
      const res = await api(path, { method, body: method === 'POST' ? {} : undefined });
      equal(res.status, 404, `${path} status`);
    }
  });

  await check('an unknown route is a 404, not the app', async () => {
    const res = await api('/nonsense');
    equal(res.status, 404, 'status');
    assert(res.json && res.json.error, 'json error');
  });

  // Genesis is a constant. It used to hash `time()`, so a chain initialised
  // twice — which is what lazy initialisation under four server workers does
  // when the guard loses a race — produced two chains, and the block mined
  // against the first was refused by the second with "prev_hash does not match
  // tip". That is the failure that broke CI run 40974416706 on a commit that
  // touched no chain code at all.
  //
  // Both checks need to write to this node's store, so they run last and only
  // against a node on this machine; a deployed chain is not a test fixture.
  //
  // The test is the host, not whether BASE is set: CI starts the node itself and
  // still exports BASE (`http://127.0.0.1:8899/api/zipchain`), so guarding on the
  // variable skipped both checks in the one run they exist for.
  if (isLocalNode) {
    await check('a chain initialised twice produces the same genesis', async () => {
      const first = (await api('/chain')).json.blocks[0].hash;

      rmSync(path.join(NODE_DIR, 'data', 'chain.json'), { force: true });
      await api('/info'); // re-initialises from nothing, as a first request does

      const second = (await api('/chain')).json.blocks[0].hash;
      equal(second, first, 'the genesis hash changed across two initialisations');
    });

    await check('the genesis is the one the JavaScript implementation computes', async () => {
      const genesis = (await api('/chain')).json.blocks[0];
      const expected = await genesisBlock();

      // The hash covers the whole header, so this catches a field that drifted
      // as well as the timestamp: same chain, two implementations, one digest.
      equal(genesis.timestamp, expected.timestamp, 'genesis timestamp');
      equal(genesis.hash, expected.hash, 'genesis hash');
    });
  }

  console.log(`\n${passes} passed, ${failures} failed`);
  if (failures) process.exitCode = 1;
}

await main();
