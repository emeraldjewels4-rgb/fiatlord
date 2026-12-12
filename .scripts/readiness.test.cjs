const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');

const generator = join(__dirname, 'apply-receiving-representations.cjs');
const { parseQuarantineValue, evidenceMatchesRow, fetchBalance } = require('./apply-receiving-representations.cjs');
const planPath = 'artifacts/fee-consolidation-plan.json';
const representationsPath = 'artifacts/fee-consolidation-representations.json';
const destination = '0x4EEA541aF2487404684eb8d95B74e281762b61a5';

function inTemporaryWorkspace(run) {
  const cwd = mkdtempSync(join(tmpdir(), 'fee-readiness-'));
  try {
    run(cwd);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function runGenerator(cwd, args, status = 0) {
  const result = spawnSync(process.execPath, [generator, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stderr || result.stdout);
  return status === 0 ? result.stdout : result.stderr;
}

function fixtureRow(currency, chain, sourceAddress) {
  return {
    currency,
    chain,
    sourceAddress,
    destEVMAddress: destination,
    localKeyFile: `.secrets/operator-treasury-fees/${currency}/fixture.json`,
    storedPrivateKeyInWorkspace: true,
    amountBaseUnits: '123',
    receivingRouteVerified: true,
    verificationVerified: true,
    receivingRouteReference: 'Legacy flag and reference are not enough',
  };
}

function assertBlocked(row, reasons) {
  assert.equal(row.readiness.status, 'blocked');
  assert.deepEqual(
    row.readiness.reasons.map(({ code }) => code).sort(),
    [...reasons].sort()
  );
}

test('on-disk readiness plan blocks missing and stale evidence in both row lists', () => {
  inTemporaryWorkspace((cwd) => {
    const eth = fixtureRow('eth', 'Ethereum mainnet', `0x${'1'.repeat(40)}`);
    const btc = fixtureRow('btc', 'Bitcoin mainnet', 'fixture-btc-wallet');
    const plan = {
      destination,
      entries: [eth, { ...eth, sourceAddress: `0x${'2'.repeat(40)}` }],
      btcFeeEntries: [btc, { ...btc, sourceAddress: 'fixture-btc-wallet-2' }],
    };
    mkdirSync(join(cwd, 'artifacts'));
    const customPath = join(cwd, 'artifacts', 'review copy.json');
    writeFileSync(customPath, JSON.stringify(plan));

    assert.match(runGenerator(cwd, ['--plan', customPath, '--workspace-root', cwd, '--write']), /Updated 4 wallet rows/);
    assert.equal(existsSync(join(cwd, planPath)), false);
    assert.equal(existsSync(join(cwd, representationsPath)), false);

    const updated = JSON.parse(readFileSync(customPath, 'utf8'));
    assert.equal(updated.dryRun, true);
    assert.deepEqual(updated.readinessSummary, { blocked: 4, ready_for_review: 0, not_planned: 0 });
    for (const list of ['entries', 'btcFeeEntries']) {
      assert.deepEqual(updated[list].map((row) => row.sourceAddress), plan[list].map((row) => row.sourceAddress));
    }
    for (const row of updated.entries) {
      assertBlocked(row, ['ROUTE_UNVERIFIED', 'LOCAL_KEY_FILE_UNAVAILABLE', 'BALANCE_UNVERIFIED']);
    }
    for (const row of updated.btcFeeEntries) {
      assertBlocked(row, ['RECEIVING_REPRESENTATION_UNRESOLVED', 'ROUTE_UNVERIFIED', 'LOCAL_KEY_FILE_UNAVAILABLE', 'BALANCE_UNVERIFIED']);
    }
  });
});


test('missing explicit plan fails without creating a plan or report', () => {
  inTemporaryWorkspace((cwd) => {
    const plan = join(cwd, 'nonexistent.json');
    assert.match(runGenerator(cwd, ['--plan', plan, '--workspace-root', cwd], 1), /Plan file not found/);
    assert.equal(existsSync(join(cwd, planPath)), false);
    assert.equal(existsSync(join(cwd, representationsPath)), false);
  });
});

test('wallet record checks use the explicit workspace instead of the launch directory', () => {
  inTemporaryWorkspace((cwd) => {
    const workspace = join(cwd, 'wallet workspace');
    const launch = join(cwd, 'launch');
    const row = fixtureRow('eth', 'Ethereum mainnet', `0x${'1'.repeat(40)}`);
    const path = join(cwd, 'review.json');
    const input = JSON.stringify({ destination, entries: [row] });
    writeFileSync(path, input);
    for (const [root, address] of [[workspace, row.sourceAddress], [launch, `0x${'2'.repeat(40)}`]]) {
      mkdirSync(join(root, row.localKeyFile, '..'), { recursive: true });
      writeFileSync(join(root, row.localKeyFile), JSON.stringify({ address, asset: row.currency, privateKey: 'secret-key-value' }));
    }

    assert.match(runGenerator(launch, ['--plan', path], 1), /--workspace-root/);
    assert.equal(readFileSync(path, 'utf8'), input);
    runGenerator(launch, ['--plan', path, '--workspace-root', workspace, '--write']);
    const updated = JSON.parse(readFileSync(path, 'utf8'));
    assertBlocked(updated.entries[0], ['ROUTE_UNVERIFIED', 'BALANCE_UNVERIFIED']);
  });
});

test('report-only writes the standalone artifact without updating a plan', () => {
  inTemporaryWorkspace((cwd) => {
    mkdirSync(join(cwd, 'artifacts'));
    const input = JSON.stringify({ destination, entries: [{ currency: 'eth' }], btcFeeEntries: [] });
    writeFileSync(join(cwd, planPath), input);
    assert.match(runGenerator(cwd, ['--report-only']), /No wallet rows updated/);
    assert.equal(readFileSync(join(cwd, planPath), 'utf8'), input);
    const artifact = JSON.parse(readFileSync(join(cwd, representationsPath), 'utf8'));
    assert.equal(artifact.destination, destination);
    assert.equal(artifact.dryRun, true);
    assert.equal(artifact.destinationAppliesDirectly, false);
  });
});


test('verified balance path reaches ready_for_review when all evidence is valid', () => {
  inTemporaryWorkspace((cwd) => {
    const addr = `0x${'1'.repeat(40)}`;
    const tokenContract = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
    const recipient = destination;
    const rpc = 'https://eth.example/rpc';
    const ts = new Date().toISOString();
    mkdirSync(join(cwd, '.secrets', 'operator-treasury-fees', 'eth'), { recursive: true });
    writeFileSync(join(cwd, '.secrets', 'operator-treasury-fees', 'eth', 'fixture.json'), JSON.stringify({ address: addr, asset: 'eth', privateKey: 'secret-key-value' }));
    const row = {
      currency: 'eth',
      chain: 'Ethereum mainnet',
      sourceAddress: addr,
        localKeyFile: '.secrets/operator-treasury-fees/eth/fixture.json',
      storedPrivateKeyInWorkspace: true,
      amountBaseUnits: '123',
      receivingRepresentationDecision: 'DECIDED',
      polygonReceiving: { recipient, tokenContract },
      receivingRouteVerified: true,
      receivingRouteVerification: { sourceAddress: addr, chain: 'Ethereum mainnet', currency: 'eth', destination: recipient, receivingTokenContract: tokenContract, reference: 'route-ref', timestamp: ts },
      verificationVerified: true,
      verification: { kind: 'rpc', rpc, sourceAddress: addr, chain: 'Ethereum mainnet', currency: 'eth', destination: recipient, receivingTokenContract: tokenContract, amountBaseUnits: '123', blockNumber: 100, timestamp: ts },
    };
    const path = join(cwd, 'verified.json');
    writeFileSync(path, JSON.stringify({ destination: recipient, entries: [row], btcFeeEntries: [] }));
    runGenerator(cwd, ['--plan', path, '--workspace-root', cwd, '--write']);
    const updated = JSON.parse(readFileSync(path, 'utf8'));
    assert.equal(updated.entries[0].readiness.status, 'ready_for_review');
  });
});

test('unverified balance path reports BALANCE_UNVERIFIED', () => {
  inTemporaryWorkspace((cwd) => {
    const row = fixtureRow('eth', 'Ethereum mainnet', `0x${'1'.repeat(40)}`);
    const path = join(cwd, 'unverified.json');
    writeFileSync(path, JSON.stringify({ destination, entries: [row], btcFeeEntries: [] }));
    runGenerator(cwd, ['--plan', path, '--workspace-root', cwd, '--write']);
    const updated = JSON.parse(readFileSync(path, 'utf8'));
    assertBlocked(updated.entries[0], ['ROUTE_UNVERIFIED', 'LOCAL_KEY_FILE_UNAVAILABLE', 'BALANCE_UNVERIFIED']);
  });
});


test('avax asset-source-network enforcement: Avalanche mainnet passes, mismatched chain blocked', () => {
  inTemporaryWorkspace((cwd) => {
    const addr = `0x${'3'.repeat(40)}`;
    const tokenContract = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
    const recipient = destination;
    const rpc = 'https://avax.example/rpc';
    const ts = new Date().toISOString();
    const base = {
      currency: 'avax',
      sourceAddress: addr,
        amountBaseUnits: '123',
      receivingRouteVerified: true,
      receivingRouteVerification: { sourceAddress: addr, chain: 'Avalanche mainnet', currency: 'avax', destination: recipient, receivingTokenContract: null, reference: 'route-ref', timestamp: ts },
      verificationVerified: true,
      verification: { kind: 'rpc', rpc, sourceAddress: addr, chain: 'Avalanche mainnet', currency: 'avax', destination: recipient, receivingTokenContract: null, amountBaseUnits: '123', blockNumber: 100, timestamp: ts },
    };
    const good = { ...base, chain: 'Avalanche mainnet' };
    const bad = { ...base, chain: 'Ethereum mainnet', verification: { ...base.verification, chain: 'Ethereum mainnet' }, receivingRouteVerification: { ...base.receivingRouteVerification, chain: 'Ethereum mainnet' } };
    const path = join(cwd, 'avax.json');
    writeFileSync(path, JSON.stringify({ destination: recipient, entries: [good, bad], btcFeeEntries: [] }));
    runGenerator(cwd, ['--plan', path, '--workspace-root', cwd, '--write']);
    const updated = JSON.parse(readFileSync(path, 'utf8'));
    const codes0 = updated.entries[0].readiness.reasons.map(({ code }) => code);
    const codes1 = updated.entries[1].readiness.reasons.map(({ code }) => code);
    assert.ok(!codes0.includes('BALANCE_EVIDENCE_MISMATCH'), 'correct chain must not be blocked by network mismatch');
    assert.ok(codes1.includes('BALANCE_EVIDENCE_MISMATCH'), 'mismatched chain must be blocked');
  });
});

test('dot asset-source-network enforcement: Polkadot passes, mismatched chain blocked', () => {
  inTemporaryWorkspace((cwd) => {
    const addr = 'dot-wallet-1';
    const tokenContract = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
    const recipient = destination;
    const rpc = 'https://dot.example/rpc';
    const ts = new Date().toISOString();
    const base = {
      currency: 'dot',
      sourceAddress: addr,
        amountBaseUnits: '123',
      receivingRouteVerified: true,
      receivingRouteVerification: { sourceAddress: addr, chain: 'Polkadot', currency: 'dot', destination: recipient, receivingTokenContract: null, reference: 'route-ref', timestamp: ts },
      verificationVerified: true,
      verification: { kind: 'rpc', rpc, sourceAddress: addr, chain: 'Polkadot', currency: 'dot', destination: recipient, receivingTokenContract: null, amountBaseUnits: '123', blockNumber: 100, timestamp: ts },
    };
    const good = { ...base, chain: 'Polkadot' };
    const bad = { ...base, chain: 'Ethereum mainnet', verification: { ...base.verification, chain: 'Ethereum mainnet' }, receivingRouteVerification: { ...base.receivingRouteVerification, chain: 'Ethereum mainnet' } };
    const path = join(cwd, 'dot.json');
    writeFileSync(path, JSON.stringify({ destination: recipient, entries: [good, bad], btcFeeEntries: [] }));
    runGenerator(cwd, ['--plan', path, '--workspace-root', cwd, '--write']);
    const updated = JSON.parse(readFileSync(path, 'utf8'));
    const codes0 = updated.entries[0].readiness.reasons.map(({ code }) => code);
    const codes1 = updated.entries[1].readiness.reasons.map(({ code }) => code);
    assert.ok(!codes0.includes('BALANCE_EVIDENCE_MISMATCH'), 'correct chain must not be blocked by network mismatch');
    assert.ok(codes1.includes('BALANCE_EVIDENCE_MISMATCH'), 'mismatched chain must be blocked');
  });
});


test('property: parseQuarantineValue never throws and returns strings', () => {
  const rng = (seed) => { let x = seed; return () => { x = (x * 1103515245 + 12345) & 0x7fffffff; return x; }; };
  const r = rng(42);
  const makeVal = () => {
    const kind = r() % 6;
    if (kind === 0) return null;
    if (kind === 1) return undefined;
    if (kind === 2) return r() % 2 === 0 ? 'a,b c\td' : 'single';
    if (kind === 3) return r() % 10;
    if (kind === 4) return r() % 2 === 0 ? true : false;
    // array/object
    if (r() % 2 === 0) return [null, 42, 'x, y', true, { addresses: ['z'] }];
    return { addresses: r() % 2 === 0 ? null : ['a', 7, false] };
  };
  for (let i = 0; i < 200; i++) {
    let v;
    try { v = makeVal(); } catch { continue; }
    let res;
    assert.doesNotThrow(() => { res = parseQuarantineValue(v); });
    assert.ok(Array.isArray(res));
    for (const x of res) assert.equal(typeof x, 'string');
  }
});

test('property: evidenceMatchesRow is deterministic and boolean', () => {
  const ev = { sourceAddress: '0xabc', chain: 'Ethereum mainnet', currency: 'eth', destination: '0xdest', receivingTokenContract: null };
  const row = { sourceAddress: '0xabc', chain: 'Ethereum mainnet', currency: 'eth', polygonReceiving: { tokenContract: null } };
  for (let i = 0; i < 50; i++) {
    const a = evidenceMatchesRow(ev, row, '0xdest');
    const b = evidenceMatchesRow(ev, row, '0xdest');
    assert.equal(a, b);
    assert.equal(typeof a, 'boolean');
  }
  // mismatched currency returns false
  assert.equal(evidenceMatchesRow({ ...ev, currency: 'btc' }, row, '0xdest'), false);
});


test('fetchBalance succeeds with injected fetch stub', async () => {
  const fetchStub = async () => ({ ok: true, json: async () => ({ result: '0x64' }) });
  const res = await fetchBalance('https://rpc.example', '0xabc', null, { fetch: fetchStub });
  assert.ok(res);
  assert.equal(res.kind, 'rpc');
  assert.ok(res.amountBaseUnits);
  assert.ok(res.blockNumber);
  assert.ok(res.timestamp);
});

test('fetchBalance returns null on HTTP error', async () => {
  const fetchStub = async () => ({ ok: false, json: async () => ({ result: '0x64' }) });
  const res = await fetchBalance('https://rpc.example', '0xabc', null, { fetch: fetchStub });
  assert.equal(res, null);
});

test('fetchBalance returns null on RPC error', async () => {
  const fetchStub = async () => ({ ok: true, json: async () => ({ error: { message: 'boom' } }) });
  const res = await fetchBalance('https://rpc.example', '0xabc', null, { fetch: fetchStub });
  assert.equal(res, null);
});

test('fetchBalance returns null when fetch is missing', async () => {
  const res = await fetchBalance('https://rpc.example', '0xabc', null, {});
  assert.equal(res, null);
});
