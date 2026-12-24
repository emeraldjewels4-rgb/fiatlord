// Isolated PHP transfer-refill check.
//
// Copies the PHP node's code and archives into a fresh temporary directory,
// starts `php -S` there with an empty data directory, and runs one signed
// transfer. It never reads or writes the live node's state.
//
// Run: node zipchain-worker/test/php-transfer-refill.check.mjs
// Optional: ZIPCHAIN_PHP_SOURCE=/path/to/zipchain PHP_BIN=php

import { spawn, spawnSync } from 'node:child_process';
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { deriveKeypair, personalDigest, signDigest } from '../src/secp256k1.js';
import { transferMessage } from '../src/worker.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const PHP_BIN = process.env.PHP_BIN || 'php';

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
  if (actual !== expected) throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}
function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function phpSource() {
  const candidates = [
    process.env.ZIPCHAIN_PHP_SOURCE,
    resolve(ROOT, '..', 'deploy', 'x10hosting', 'api', 'zipchain'),
    '/var/www/loveriver-api/zipchain',
    resolve(HERE, '..', '..', '..', '..', '..', 'var', 'www', 'loveriver-api', 'zipchain'),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(join(candidate, 'index.php')) && existsSync(join(candidate, 'lib'))) return candidate;
  }
  throw new Error(`PHP node source not found; set ZIPCHAIN_PHP_SOURCE (tried ${candidates.join(', ')})`);
}

async function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolvePort(port));
    });
  });
}

async function waitForNode(base, child, stderr) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`PHP server exited early (${child.exitCode}): ${stderr().slice(0, 400)}`);
    }
    try {
      const res = await fetch(`${base}/info`, { headers: { connection: 'close' } });
      if (res.ok) return;
    } catch {
      // The server is still starting.
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  throw new Error(`PHP server did not answer in time: ${stderr().slice(0, 400)}`);
}

async function stopServer(child) {
  if (!child || child.exitCode !== null) return;
  const exited = new Promise((resolveExit) => child.once('exit', resolveExit));
  child.kill('SIGTERM');
  await Promise.race([exited, new Promise((resolveWait) => setTimeout(resolveWait, 1000))]);
  if (child.exitCode === null) {
    child.kill('SIGKILL');
    await Promise.race([exited, new Promise((resolveWait) => setTimeout(resolveWait, 1000))]);
  }
}

async function main() {
  const version = spawnSync(PHP_BIN, ['-v'], { encoding: 'utf8' });
  if (version.error || version.status !== 0) {
    throw new Error(`cannot run ${PHP_BIN}: ${version.error?.message ?? version.stderr ?? 'unknown error'}`);
  }

  const source = phpSource();
  const sourceArchives = existsSync(join(source, 'archives'))
    ? join(source, 'archives')
    : join(ROOT, 'public', 'archives');
  if (!existsSync(sourceArchives)) throw new Error(`archives not found at ${sourceArchives}`);

  const work = await mkdtemp(join(tmpdir(), 'zipchain-php-refill-'));
  let child = null;
  let stderrText = '';
  try {
    await mkdir(join(work, 'data'), { recursive: true, mode: 0o700 });
    await cp(join(source, 'index.php'), join(work, 'index.php'));
    await cp(join(source, 'lib'), join(work, 'lib'), { recursive: true });
    await cp(sourceArchives, join(work, 'archives'), { recursive: true });
    // Router for `php -S`. The node only reads and writes files inside `work`.
    await writeFile(
      join(work, 'router.php'),
      `<?php
$path = (string) parse_url((string) ($_SERVER['REQUEST_URI'] ?? '/'), PHP_URL_PATH);
if (preg_match('#^/api/zipchain/([a-z]+(?:-[a-z]+)*)/?$#', $path, $matches) === 1) {
    $_GET['r'] = $matches[1];
    require __DIR__ . '/index.php';
    return true;
}
return false;
`,
      'utf8',
    );

    const port = await freePort();
    const base = `http://127.0.0.1:${port}/api/zipchain`;
    child = spawn(PHP_BIN, ['-S', `127.0.0.1:${port}`, 'router.php'], {
      cwd: work,
      env: { ...process.env, PHP_CLI_SERVER_WORKERS: '1' },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    child.stderr.on('data', (chunk) => {
      stderrText += chunk.toString();
    });

    async function api(path, { method = 'GET', body } = {}) {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: {
          connection: 'close',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
      return { status: res.status, json, text };
    }

    await waitForNode(base, child, () => stderrText);

    await check('the isolated node starts from genesis without a cap', async () => {
      const info = await api('/info');
      equal(info.status, 200, 'status');
      equal(info.json.height, 0, 'height');
      equal(info.json.max_supply, null, 'max_supply');
      equal(info.json.remaining_supply, null, 'remaining_supply');
      equal(info.json.refill_supply, 0, 'refill_supply');
    });

    let prize = null;
    await check('mining creates a prize wallet holding one ZPC', async () => {
      const mined = await api('/mine', { method: 'POST', body: { address: '0xphp-refill-isolated' } });
      equal(mined.status, 200, `mine status (${mined.text.slice(0, 200)})`);
      prize = mined.json.prize_wallet;
      assert(prize, 'no prize wallet returned');
      assert(/^0x[0-9a-f]{40}$/.test(prize.address), `prize address: ${prize.address}`);
      assert(/^[0-9a-f]{64}$/.test(prize.private_key), 'prize private key');
      equal(deriveKeypair(prize.private_key).address, prize.address, 'prize key derives its address');
      equal(prize.paid, 1, 'prize paid');
      const balance = await api(`/balances?address=${prize.address}`);
      equal(balance.json.balance, 1, 'prize balance');
    });

    const stateFile = join(work, 'data', 'chain.json');

    await check('a signed transfer refills the sender immediately and increases supply', async () => {
      assert(prize, 'mining check did not produce a prize wallet');
      assert(existsSync(stateFile), 'the isolated node did not write state inside its temporary directory');

      const before = (await api('/info')).json;
      const chainBefore = (await api('/chain')).json;
      const amount = prize.paid;
      const to = `0x${'ef'.repeat(20)}`;
      const message = transferMessage(prize.address, to, amount, 0);
      const signature = signDigest(`0x${hexOf(personalDigest(message))}`, prize.private_key);
      const sent = await api('/transfer', {
        method: 'POST',
        body: { from: prize.address, to, amount, nonce: 0, signature },
      });
      equal(sent.status, 200, `transfer status (${sent.text.slice(0, 200)})`);
      equal(sent.json.transferred, amount, 'transferred');
      equal(sent.json.refilled, amount, 'refilled');
      equal(sent.json.fee, 0, 'fee for a one-coin transfer');
      equal(sent.json.balance, amount, 'sender balance is refilled');
      equal(sent.json.recipient_balance, amount, 'recipient balance');

      const senderBalance = await api(`/balances?address=${prize.address}`);
      const recipientBalance = await api(`/balances?address=${to}`);
      equal(senderBalance.json.balance, amount, 'sender still holds the coin');
      equal(recipientBalance.json.balance, amount, 'recipient received the coin');

      const after = (await api('/info')).json;
      equal(after.refill_supply, before.refill_supply + amount, 'refill_supply grew by the spent amount');
      equal(after.total_supply, before.total_supply + amount, 'total_supply grew by the refill');
      equal(after.mined_supply, before.mined_supply, 'mining supply did not change');
      equal(after.circulating_supply, after.ledger_total, 'circulating equals the ledger');

      const chainAfter = (await api('/chain')).json;
      const ledgerTotal = Object.values(chainAfter.ledger).reduce((sum, balance) => sum + balance, 0);
      equal(chainAfter.ledger_total, ledgerTotal, 'chain ledger_total');
      equal(chainAfter.refill_supply, after.refill_supply, 'chain and info agree on refill supply');
      equal(ledgerTotal, after.circulating_supply, 'ledger total equals circulating supply');
      equal(chainBefore.total_supply + amount, after.total_supply, 'supply change is exactly the refill');
    });

    await check('the isolated data is inside the temporary directory only', async () => {
      const state = JSON.parse(await readFile(stateFile, 'utf8'));
      equal(state.refill_supply, 1, 'state file records the refill');
      equal(work.startsWith(tmpdir()), true, 'work directory is under the system temp directory');
    });

    await check('a seeded balance pays a nonzero fee and the sender loses only that fee', async () => {
      // Seed a wallet with more than 100 ZPC so the 1% transfer fee is not
      // rounded down to zero, then move 1000 and check the sender loses only
      // the fee while the recipient gets the full amount.
      const sender = deriveKeypair('42'.repeat(32));
      const recipient = deriveKeypair('43'.repeat(32)).address;
      const seedBalance = 10_000;
      const state = JSON.parse(await readFile(stateFile, 'utf8'));
      state.ledger = state.ledger && typeof state.ledger === 'object' ? state.ledger : {};
      state.ledger[sender.address] = seedBalance;
      await writeFile(stateFile, JSON.stringify(state), 'utf8');

      const before = (await api('/info')).json;
      const seeded = await api(`/balances?address=${sender.address}`);
      equal(seeded.json.balance, seedBalance, 'seeded sender balance');

      const amount = 1000;
      const fee = Math.floor((amount * 100) / 10000);
      assert(fee > 0, `fee for ${amount} was ${fee}`);
      const nonce = 0;
      const message = transferMessage(sender.address, recipient, amount, nonce);
      const signature = signDigest(`0x${hexOf(personalDigest(message))}`, sender.private_key);
      const sent = await api('/transfer', {
        method: 'POST',
        body: { from: sender.address, to: recipient, amount, nonce, signature },
      });
      equal(sent.status, 200, `transfer status (${sent.text.slice(0, 200)})`);
      equal(sent.json.transferred, amount, 'transferred');
      equal(sent.json.fee, fee, 'nonzero fee');
      equal(sent.json.refilled, amount, 'refilled');
      equal(sent.json.balance, seedBalance - fee, 'sender loses only the fee');
      equal(sent.json.recipient_balance, amount, 'recipient balance');

      const senderAfter = await api(`/balances?address=${sender.address}`);
      equal(senderAfter.json.balance, seedBalance - fee, 'sender read back lost only the fee');
      const recipientAfter = await api(`/balances?address=${recipient}`);
      equal(recipientAfter.json.balance, amount, 'recipient read back');

      const after = (await api('/info')).json;
      equal(after.fee_supply, (before.fee_supply ?? 0) + fee, 'fee_supply grew by the fee');
      const inflation = (await api('/balances?address=zpc-inflation')).json;
      equal(inflation.balance, after.fee_supply, 'inflation wallet holds the fee supply');
      console.log(`     amount ${amount}, fee ${fee}, sender kept ${seedBalance - fee} of ${seedBalance}`);
    });
  } finally {
    await stopServer(child);
    await rm(work, { recursive: true, force: true });
  }

  console.log(`\n${passes} passed, ${failures} failed`);
  if (failures) process.exitCode = 1;
}

try {
  await main();
} catch (err) {
  console.error(`FAIL ${err.message}`);
  process.exitCode = 1;
}
