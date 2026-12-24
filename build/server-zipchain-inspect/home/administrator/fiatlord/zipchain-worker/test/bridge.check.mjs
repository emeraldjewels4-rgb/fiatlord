// The wZPC bridge on the deployed Worker: wrap, verify, redeem, and the BTC
// deposit leg — against real routes and real SQL, through the same D1 adapter
// local.check.mjs uses.
//
// Run: node zipchain-worker/test/bridge.check.mjs
//
// The properties under test are the ones that cost money when they are wrong:
//   - a wrap is a real movement: it leaves the holder's ledger row and lands in
//     custody, and the attestation is signed by the node, not by the caller.
//   - nothing fractional gets through.
//   - a redemption pays once per burn, and only for a request the operator
//     signed: this node is public, so an unauthenticated redeem is a tap.
//   - the BTC leg never invents a coin out of a sub-coin payment.

import { createHmac } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { deriveKeypair, personalDigest, signDigest } from '../src/secp256k1.js';
import worker, { transferMessage } from '../src/worker.js';

const hexOf = (bytes) => {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) out += bytes[i].toString(16).padStart(2, '0');
  return out;
};

let passes = 0;
let failures = 0;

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

const SECRET = 'local-check-secret';
const ASSETS = { async fetch() { return new Response('not found', { status: 404 }); } };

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
  return { status: res.status, json, text };
}

const hmac = (line) => createHmac('sha256', SECRET).update(line).digest('hex');

async function main() {
  console.log('ZipChain worker bridge end-to-end\n');

  const dbFile = join(tmpdir(), 'zipchain-bridge-check.sqlite');
  await rm(dbFile, { force: true });
  const sqlite = new DatabaseSync(dbFile);
  const env = makeEnv(sqlite);

  // Hardhat account #0: a fixed key, so the address and signature are ones a
  // real wallet would produce rather than something only this test can make.
  const holderKey = 'ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
  const holder = deriveKeypair(holderKey).address;
  const evmRecipient = `0x${'ab'.repeat(20)}`;
  const payer = `0x${'cd'.repeat(20)}`;

  const sign = (line) => signDigest(`0x${hexOf(personalDigest(line))}`, holderKey);

  await check('GET /bridge starts empty and backed', async () => {
    const res = await call(env, '/bridge');
    equal(res.status, 200, 'status');
    equal(res.json.custody_balance, 0, 'custody');
    equal(res.json.outstanding_units, 0, 'outstanding');
    equal(res.json.backed, true, 'backed');
    equal(res.json.can_attest, true, 'this env has a secret');
  });

  await check('fund the holder through the ledger the bridge will spend', async () => {
    sqlite
      .prepare('INSERT INTO ledger (address, balance) VALUES (?, ?)')
      .run(holder, 10);
    const res = await call(env, `/balances?address=${holder}`);
    equal(res.json.balance, 10, 'balance');
  });

  await check('a wrap without the holder signature is refused', async () => {
    const res = await call(env, '/bridge/wrap', {
      method: 'POST',
      body: { from: holder, evm_recipient: evmRecipient, units: 1, nonce: 0, signature: '0x' + '11'.repeat(65) },
    });
    equal(res.status, 400, 'status');
    assert(/signature/.test(res.json.error), `error was: ${res.json.error}`);
  });

  await check('a fractional wrap is refused', async () => {
    const line = transferMessage(holder, 'zpc-custody', 0.5, 0);
    const res = await call(env, '/bridge/wrap', {
      method: 'POST',
      body: { from: holder, evm_recipient: evmRecipient, units: 0.5, nonce: 0, signature: sign(line) },
    });
    equal(res.status, 400, 'status');
    assert(/whole number/.test(res.json.error), `error was: ${res.json.error}`);
  });

  await check('a signed wrap moves the coins into custody and attests it', async () => {
    const line = transferMessage(holder, 'zpc-custody', 4, 0);
    const res = await call(env, '/bridge/wrap', {
      method: 'POST',
      body: { from: holder, evm_recipient: evmRecipient, units: 4, nonce: 0, signature: sign(line) },
    });
    equal(res.status, 200, `status (${res.text.slice(0, 200)})`);
    equal(res.json.status, 'locked', 'status word');
    equal(res.json.units, 4, 'units');
    equal(res.json.attestation, line, 'the node signs the transfer line');
    assert(/^[0-9a-f]{64}$/.test(res.json.signature), `signature shape: ${res.json.signature}`);
    equal(res.json.signature, hmac(line), 'the signature is the node HMAC');

    const sender = sqlite.prepare('SELECT balance FROM ledger WHERE address = ?').get(holder);
    equal(Number(sender.balance), 6, 'holder balance after wrap');
    const custody = sqlite.prepare('SELECT balance FROM ledger WHERE address = ?').get('zpc-custody');
    equal(Number(custody.balance), 4, 'custody balance after wrap');
  });

  await check('the same wrap signature cannot be replayed', async () => {
    const line = transferMessage(holder, 'zpc-custody', 4, 0);
    const res = await call(env, '/bridge/wrap', {
      method: 'POST',
      body: { from: holder, evm_recipient: evmRecipient, units: 4, nonce: 0, signature: sign(line) },
    });
    equal(res.status, 400, 'status');
    assert(/nonce/.test(res.json.error), `error was: ${res.json.error}`);
  });

  await check('GET /bridge verifies the node signed its own line', async () => {
    const line = transferMessage(holder, 'zpc-custody', 4, 0);
    const good = await call(env, '/bridge/verify', {
      method: 'POST',
      body: { attestation: line, signature: hmac(line) },
    });
    equal(good.json.valid, true, 'genuine line');
    const forged = await call(env, '/bridge/verify', {
      method: 'POST',
      body: { attestation: transferMessage(holder, 'zpc-custody', 900, 0), signature: hmac(line) },
    });
    equal(forged.json.valid, false, 'forged 900-unit line');
  });

  await check('status reports the wrapped supply against custody', async () => {
    const res = await call(env, '/bridge');
    equal(res.json.wrapped_units, 4, 'wrapped');
    equal(res.json.outstanding_units, 4, 'outstanding');
    equal(res.json.custody_balance, 4, 'custody');
    equal(res.json.backed, true, 'backed');
  });

  await check('a redemption without the operator signature is refused', async () => {
    const res = await call(env, '/bridge/redeem', {
      method: 'POST',
      body: { burn: '0xburn-1', evm_holder: evmRecipient, zpc_address: payer, units: 2 },
    });
    equal(res.status, 403, 'status');
    const custody = sqlite.prepare('SELECT balance FROM ledger WHERE address = ?').get('zpc-custody');
    equal(Number(custody.balance), 4, 'custody untouched');
  });

  await check('a redemption signed for a different amount is refused', async () => {
    const res = await call(env, '/bridge/redeem', {
      method: 'POST',
      body: {
        burn: '0xburn-1',
        evm_holder: evmRecipient,
        zpc_address: payer,
        units: 2,
        authorization: hmac(`zipchain/bridge/redeem:0xburn-1:${payer}:3`),
      },
    });
    equal(res.status, 403, 'status');
  });

  await check('an authorised redemption pays out of custody once', async () => {
    const authorization = hmac(`zipchain/bridge/redeem:0xburn-1:${payer}:2`);
    const res = await call(env, '/bridge/redeem', {
      method: 'POST',
      body: { burn: '0xburn-1', evm_holder: evmRecipient, zpc_address: payer, units: 2, authorization },
    });
    equal(res.status, 200, `status (${res.text.slice(0, 200)})`);
    equal(res.json.status, 'paid', 'status word');
    equal(res.json.units, 2, 'units');

    const paid = sqlite.prepare('SELECT balance FROM ledger WHERE address = ?').get(payer);
    equal(Number(paid.balance), 2, 'payout landed');
    const custody = sqlite.prepare('SELECT balance FROM ledger WHERE address = ?').get('zpc-custody');
    equal(Number(custody.balance), 2, 'custody debited');
  });

  await check('the same burn cannot be paid twice', async () => {
    const authorization = hmac(`zipchain/bridge/redeem:0xburn-1:${payer}:2`);
    const res = await call(env, '/bridge/redeem', {
      method: 'POST',
      body: { burn: '0xburn-1', evm_holder: evmRecipient, zpc_address: payer, units: 2, authorization },
    });
    equal(res.status, 200, 'status');
    equal(res.json.already_paid, true, 'already paid');
    const paid = sqlite.prepare('SELECT balance FROM ledger WHERE address = ?').get(payer);
    equal(Number(paid.balance), 2, 'replay moved nothing');
  });

  await check('a redemption beyond custody is refused', async () => {
    const authorization = hmac(`zipchain/bridge/redeem:0xburn-2:${payer}:99`);
    const res = await call(env, '/bridge/redeem', {
      method: 'POST',
      body: { burn: '0xburn-2', evm_holder: evmRecipient, zpc_address: payer, units: 99, authorization },
    });
    equal(res.status, 402, 'status');
    assert(/under-backed/.test(res.json.error), `error was: ${res.json.error}`);
  });

  await check('a BTC request refuses dust and sub-coin payments', async () => {
    const dust = await call(env, '/bridge/btc/request', {
      method: 'POST',
      body: { zpc_address: payer, btc_address: 'bc1qexample', sats: 545 },
    });
    equal(dust.status, 400, 'dust status');
    const small = await call(env, '/bridge/btc/request', {
      method: 'POST',
      body: { zpc_address: payer, btc_address: 'bc1qexample', sats: 5_999_999 },
    });
    equal(small.status, 400, 'sub-coin status');
  });

  await check('a BTC request is a BIP21 for the exact amount', async () => {
    const res = await call(env, '/bridge/btc/request', {
      method: 'POST',
      body: { zpc_address: payer, btc_address: 'bc1qexample', sats: 18_000_000 },
    });
    equal(res.status, 200, 'status');
    equal(res.json.amount_btc, '0.18000000', 'amount');
    equal(res.json.coins, 3, 'coins');
    equal(res.json.bip21, 'bitcoin:bc1qexample?amount=0.18000000', 'bip21');
  });

  await check('crediting a payment needs the operator signature', async () => {
    const res = await call(env, '/bridge/btc/credit', {
      method: 'POST',
      body: { txid: 'tx-1', zpc_address: payer, sats: 6_000_000 },
    });
    equal(res.status, 403, 'status');
  });

  await check('a credit carries the sub-coin remainder instead of rounding it away', async () => {
    const buyer = `0x${'ef'.repeat(20)}`;
    const half = 3_000_000;
    const first = await call(env, '/bridge/btc/credit', {
      method: 'POST',
      body: {
        txid: 'tx-1',
        zpc_address: buyer,
        sats: half,
        authorization: hmac(`zipchain/bridge/credit:tx-1:${buyer}:${half}`),
      },
    });
    equal(first.status, 200, `status (${first.text.slice(0, 200)})`);
    equal(first.json.coins, 0, 'half a coin is not a coin');
    equal(first.json.remainder_sat, half, 'remainder carried');

    const replay = await call(env, '/bridge/btc/credit', {
      method: 'POST',
      body: {
        txid: 'tx-1',
        zpc_address: buyer,
        sats: half,
        authorization: hmac(`zipchain/bridge/credit:tx-1:${buyer}:${half}`),
      },
    });
    equal(replay.json.already_credited, true, 'same txid pays once');

    const second = await call(env, '/bridge/btc/credit', {
      method: 'POST',
      body: {
        txid: 'tx-2',
        zpc_address: buyer,
        sats: half,
        authorization: hmac(`zipchain/bridge/credit:tx-2:${buyer}:${half}`),
      },
    });
    equal(second.json.coins, 1, 'two halves make the coin they paid for');
    equal(second.json.remainder_sat, 0, 'remainder cleared');
    const row = sqlite.prepare('SELECT balance FROM ledger WHERE address = ?').get(buyer);
    equal(Number(row.balance), 1, 'credit landed in the ledger');
  });

  await check('a node without NODE_SECRET refuses to sign rather than guessing', async () => {
    const bare = { DB: env.DB, ASSETS };
    const wrap = await call(bare, '/bridge/wrap', {
      method: 'POST',
      body: { from: holder, evm_recipient: evmRecipient, units: 1, nonce: 1 },
    });
    equal(wrap.status, 503, 'wrap status');
    const status = await call(bare, '/bridge');
    equal(status.json.can_attest, false, 'status says it cannot attest');
  });

  sqlite.close();
  await rm(dbFile, { force: true });
  console.log(`\n${passes} passed, ${failures} failed`);
  if (failures) process.exitCode = 1;
}

await main();
