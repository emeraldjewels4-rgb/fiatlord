'use strict';

const { readFileSync, writeFileSync, mkdirSync } = require('fs');
const { isAbsolute, relative, resolve, sep } = require('path');

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const REPRESENTATIONS_PATH = 'artifacts/fee-consolidation-representations.json';
const ROUTE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const BALANCE_MAX_AGE_MS = 15 * 60 * 1000;

// The single Polygon receiving address for this consolidation plan.
const POLYGON_RECIPIENT = '0x4EEA541aF2487404684eb8d95B74e281762b61a5';

// Each asset is valid only on its canonical source chain.
const ASSET_SOURCE_NETWORKS = {
  eth: 'Ethereum mainnet',
  btc: 'Bitcoin mainnet',
  usdc: 'Ethereum mainnet',
  usdt: 'Ethereum mainnet',
  avax: 'Avalanche mainnet',
  dot: 'Polkadot',
};

// Polygon receiving representations (canonical, one per asset).
const REPRESENTATIONS = {
  nightowl:  { recipient: POLYGON_RECIPIENT, token: null,     landing: 'unresolved', symbol: 'NIGHTOWL',  decision: 'DECIDED' },
  eth:  { recipient: POLYGON_RECIPIENT, token: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', landing: 'unresolved', symbol: 'ETH',  decision: 'DECIDED' },
  usdc: { recipient: POLYGON_RECIPIENT, token: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', landing: 'unresolved', symbol: 'USDC', decision: 'DECIDED' },
  usdt: { recipient: POLYGON_RECIPIENT, token: '0xdac17f958d2ee523a2206206994597c13d831ec7', landing: 'unresolved', symbol: 'USDT', decision: 'DECIDED' },
  avax: { recipient: POLYGON_RECIPIENT, token: null, landing: 'unresolved', symbol: 'AVAX', decision: 'DECIDED' },
  dot:  { recipient: POLYGON_RECIPIENT, token: null, landing: 'unresolved', symbol: 'DOT',  decision: 'DECIDED' },
};

// Default quarantined address (suspected key exposure).
const DEFAULT_QUARANTINED = new Set(['flVN3MUbg92qDbaWWS9yZapjT97eAQ8jVs8r']);

// No-op RPC balance fetcher hook (dry-run). Never performs a network request;
// balances remain UNVERIFIED until real RPC evidence is supplied.
function fetchBalancePlaceholder(...args) {
  return null;
}

// Injectable, dry-run-safe RPC balance fetcher. Never signs or broadcasts; records
// block height and timestamp as evidence. Returns an evidence-shaped object or null.
async function fetchBalance(rpc, address, tokenContract, options) {
  const opts = options || {};
  const fetchFn = typeof opts.fetch === 'function' ? opts.fetch : null;
  if (!fetchFn) return null;
  if (typeof rpc !== 'string' || !rpc.trim() || typeof address !== 'string' || !address.trim()) return null;

  const call = async (method, params) => {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
    let res;
    try {
      res = await fetchFn(rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    } catch {
      try { res = await fetchFn(rpc); } catch { return null; }
    }
    if (res == null) return null;
    if (typeof res.ok === 'boolean' && !res.ok) return null;
    let json = res;
    if (typeof res.json === 'function') {
      try { json = await res.json(); } catch { return null; }
    }
    if (!json || typeof json !== 'object') return null;
    if (json.error) return null;
    return json.result;
  };

  const blockNumber = await call('eth_blockNumber', []);
  if (blockNumber == null) return null;

  let amount;
  if (tokenContract && typeof tokenContract === 'string' && tokenContract.trim()) {
    const data = '0x70a08231' + address.slice(2).padStart(64, '0');
    amount = await call('eth_call', [{ to: tokenContract, data }, 'latest']);
  } else {
    amount = await call('eth_getBalance', [address, 'latest']);
  }
  if (amount == null) return null;

  let amountStr;
  try { amountStr = BigInt(amount).toString(); } catch { amountStr = String(amount); }

  return {
    kind: 'rpc',
    rpc,
    sourceAddress: address,
    receivingTokenContract: tokenContract ?? null,
    amountBaseUnits: amountStr,
    blockNumber,
    blockHeight: blockNumber,
    timestamp: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Quarantine loading (graceful on all edge cases)
// ---------------------------------------------------------------------------

function parseQuarantineValue(value) {
  const result = [];
  if (value == null) return result;
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === 'string') {
        for (const part of item.split(/[\s,]+/)) {
          const t = part.trim();
          if (t) result.push(t);
        }
      } else if (typeof item === 'number' || typeof item === 'boolean') {
        result.push(String(item));
      }
      // null/undefined/object items are skipped
    }
    return result;
  }
  if (typeof value === 'string') {
    for (const part of value.split(/[\s,]+/)) {
      const t = part.trim();
      if (t) result.push(t);
    }
    return result;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return [String(value)];
  }
  if (typeof value === 'object') {
    return parseQuarantineValue(value.addresses);
  }
  return result;
}

function loadQuarantineFile(filePath) {
  let text;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch {
    return []; // missing or unreadable
  }
  if (!text.trim()) return []; // empty file

  try {
    return parseQuarantineValue(JSON.parse(text));
  } catch {
    // not JSON — treat as plain text with mixed separators
  }

  const result = [];
  for (const part of text.split(/[\s,]+/)) {
    const t = part.trim();
    if (t) result.push(t);
  }
  return result;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function isInside(root, file) {
  const rel = relative(root, file);
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

function sameAddress(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a.trim() || !b.trim()) return false;
  const evm = /^0x[\da-f]{40}$/i;
  return evm.test(a) && evm.test(b) ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function checkLocalKey(row, workspaceRoot) {
  const file = row.localKeyFile;
  if (typeof file !== 'string' || isAbsolute(file)) return 'unavailable';
  const root = resolve(workspaceRoot, '.secrets/operator-treasury-fees');
  const candidate = resolve(workspaceRoot, file);
  if (!isInside(root, candidate)) return 'unavailable';
  try {
    const record = JSON.parse(readFileSync(candidate, 'utf8'));
    if (!sameAddress(record?.address, row.sourceAddress) || record?.asset !== row.currency) return 'mismatch';
    return typeof record.privateKey === 'string' && record.privateKey.trim() ? 'present' : 'missing';
  } catch {
    return 'unavailable';
  }
}

function evidenceMatchesRow(evidence, row, planDestination) {
  return sameAddress(evidence?.sourceAddress, row.sourceAddress)
    && typeof row.chain === 'string' && !!row.chain.trim() && evidence?.chain === row.chain
    && evidence?.currency === row.currency
    && sameAddress(evidence?.destination, planDestination)
    && (sameAddress(evidence?.receivingTokenContract, row.polygonReceiving?.tokenContract)
      || (evidence?.receivingTokenContract == null && row.polygonReceiving?.tokenContract == null));
}

function isFresh(timestamp, now, maxAge) {
  if (typeof timestamp !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(timestamp)) return false;
  const time = Date.parse(timestamp);
  return Number.isFinite(time)
    && new Date(time).toISOString().slice(0, 19) === timestamp.slice(0, 19)
    && time <= now && now - time <= maxAge;
}

function isValidHeight(height) {
  if (Number.isSafeInteger(height) && height >= 0) return true;
  if (typeof height !== 'string') return false;
  return /^\d+$/.test(height) || /^(?:0x[\da-f]+)$/i.test(height);
}

function assessReadiness(row, planDestination, now, workspaceRoot, quarantined) {
  const reasons = [];
  const add = (code, message) => reasons.push({ code, message });

  // Quarantine check (nightowl only)
  if (row.currency === 'nightowl' && quarantined.has(row.sourceAddress)) {
    return { status: 'blocked', reasons: [{ code: 'WALLET_QUARANTINED', message: 'Wallet quarantined due to suspected key exposure.' }] };
  }

  // Not-planned routing decisions
  if (row.currency === 'nightowl' && row.nativeRoutingDecision === 'keep_on_native_chain') {
    add('KEEP_ON_NATIVE_CHAIN', 'Keep this wallet on the native chain; no Polygon transfer is planned.');
    return { status: 'not_planned', reasons };
  }
  if (row.currency === 'nightowl' && row.nativeRoutingDecision === 'exclude_from_consolidation') {
    add('EXCLUDED_FROM_CONSOLIDATION', 'This wallet is explicitly excluded from consolidation.');
    return { status: 'not_planned', reasons };
  }

  // Receiving representation
  if (row.receivingRepresentationDecision !== 'DECIDED') {
    add('RECEIVING_REPRESENTATION_UNRESOLVED', 'No approved Polygon receiving representation is recorded.');
  } else if (!sameAddress(planDestination, row.polygonReceiving?.recipient)) {
    add('DESTINATION_MISMATCH', 'The plan destination does not match the configured Polygon recipient.');
  }

  // Route evidence
  const route = row.receivingRouteVerification;
  if (row.receivingRouteVerified !== true || typeof route?.reference !== 'string' || !route.reference.trim()) {
    add('ROUTE_UNVERIFIED', 'A route verification record with a reference is required.');
  } else {
    if (!evidenceMatchesRow(route, row, planDestination)) {
      add('ROUTE_EVIDENCE_MISMATCH', 'Route evidence does not match this wallet, source chain, asset, or Polygon destination and token.');
    }
    if (!isFresh(route.timestamp, now, ROUTE_MAX_AGE_MS)) {
      add('ROUTE_EVIDENCE_STALE', 'Route evidence needs a valid UTC timestamp no more than 24 hours old.');
    }
  }

  // Local key file
  const keyStatus = checkLocalKey(row, workspaceRoot);
  if (keyStatus === 'unavailable') {
    add('LOCAL_KEY_FILE_UNAVAILABLE', 'The wallet record is missing, unreadable, or invalid.');
  } else if (keyStatus === 'mismatch') {
    add('LOCAL_KEY_RECORD_MISMATCH', 'The local wallet record does not match this source address and asset.');
  } else if (keyStatus !== 'present') {
    add('LOCAL_PRIVATE_KEY_NOT_CONFIRMED', 'The matching local wallet record has no non-empty privateKey field.');
  }

  // Balance evidence
  const amount = row.amountBaseUnits;
  const source = row.verification;
  const height = source?.blockNumber ?? source?.blockHeight;
  const validHeight = isValidHeight(height);
  if (row.verificationVerified !== true || typeof amount !== 'string' || !/^\d+$/.test(amount)
      || source?.kind !== 'rpc' || typeof source.rpc !== 'string' || !source.rpc.trim()
      || !validHeight) {
    add('BALANCE_UNVERIFIED', 'A verified base-unit balance with RPC and block or height is required.');
  } else {
    // Asset-source network enforcement
    const expectedChain = ASSET_SOURCE_NETWORKS[row.currency];
    if (!expectedChain || row.chain !== expectedChain) {
      add('BALANCE_EVIDENCE_MISMATCH', 'Balance evidence does not match this wallet, source chain, asset, destination, token contracts, or planned amount.');
    } else {
      if (!evidenceMatchesRow(source, row, planDestination) || source.amountBaseUnits !== amount) {
        add('BALANCE_EVIDENCE_MISMATCH', 'Balance evidence does not match this wallet, source chain, asset, destination, token contracts, or planned amount.');
      }
    }
    if (!isFresh(source.timestamp, now, BALANCE_MAX_AGE_MS)) {
      add('BALANCE_EVIDENCE_STALE', 'Balance evidence needs a valid UTC timestamp no more than 15 minutes old.');
    }
    if (BigInt(amount) === 0n) add('ZERO_BALANCE', 'The verified balance is zero; there is nothing to consolidate.');
  }

  return { status: reasons.length ? 'blocked' : 'ready_for_review', reasons };
}

// ---------------------------------------------------------------------------
// Row processing
// ---------------------------------------------------------------------------

function processRow(row, planDestination, now, workspaceRoot, quarantined) {
  const rep = REPRESENTATIONS[row.currency] || null;
  const recipient = rep?.recipient ?? null;
  const tokenContract = rep?.token ?? null;

  // Strip legacy fields and redact competing destinations from evidence
  const fields = { ...row };
  delete fields.transferPayload;
  delete fields.destEVMAddress;
  delete fields.receivingRecipient;
  delete fields.receivingTokenContract;
  for (const field of ['receivingRouteVerification', 'verification']) {
    const ev = fields[field];
    if (!ev || typeof ev !== 'object') continue;
    fields[field] = { ...ev };
    // Keep only the canonical Polygon recipient/token; drop everything else.
    if (!sameAddress(ev.destination, POLYGON_RECIPIENT)) delete fields[field].destination;
    const tokenOk = (ev.receivingTokenContract == null && tokenContract == null)
      || sameAddress(ev.receivingTokenContract, tokenContract);
    if (!tokenOk) delete fields[field].receivingTokenContract;
  }

  const noTransfer = row.currency === 'nightowl' && ['keep_on_native_chain', 'exclude_from_consolidation'].includes(row.nativeRoutingDecision);

  const out = {
    ...fields,
    dryRun: true,
    destinationAppliesDirectly: false,
    operation: noTransfer ? 'No transfer planned' : 'Dry-run cross-chain route review; no direct Polygon transfer',
    sourceChainPlaceholder: {
      chain: fields.chain ?? null,
      wallet: fields.sourceAddress ?? null,
      dryRun: true,
      target: null,
      ...(fields.currency === 'btc' && !noTransfer ? { signedHexPlaceholder: 'SIGNED_HEX_TBD' } : {}),
    },
    polygonReceiving: {
      chain: 'Polygon PoS',
      chainId: 137,
      recipient,
      tokenContract,
      landingForm: rep?.landing ?? 'unresolved',
      purpose: 'post_route_reference_only',
    },
    receivingRepresentationDecision: rep?.decision ?? null,
  };

  if (rep) {
    out.receivingLandingForm = rep.landing;
    out.receivingTokenSymbol = rep.symbol;
    out.receivingRepresentationRef = 'receivingRepresentations.' + row.currency;
    out.receivingRequiresCrossChainRoute = false;
    out.receivingRequiresWrappingOrBridge = false;
    out.receivingOperatorActionNeeded = false;
  }

  out.readiness = assessReadiness(out, planDestination, now, workspaceRoot, quarantined);



  return out;
}

// ---------------------------------------------------------------------------
// Plan schema validation (lightweight, no external deps)
// ---------------------------------------------------------------------------

function validatePlan(plan) {
  const errors = [];
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) errors.push('plan must be an object');
  else {
    if (typeof plan.destination !== 'string' || !plan.destination.trim()) errors.push('destination must be a non-empty string');
    if (!Array.isArray(plan.entries)) errors.push('entries must be an array');
    if (plan.btcFeeEntries != null && !Array.isArray(plan.btcFeeEntries)) errors.push('btcFeeEntries must be an array when present');
    const rows = [...(Array.isArray(plan.entries) ? plan.entries : []), ...(Array.isArray(plan.btcFeeEntries) ? plan.btcFeeEntries : [])];
    rows.forEach((r, i) => {
      if (!r || typeof r !== 'object' || Array.isArray(r)) { errors.push(`row ${i} must be an object`); return; }
      if (typeof r.currency !== 'string' || !r.currency.trim()) errors.push(`row ${i}: currency must be a non-empty string`);
      if (typeof r.chain !== 'string' || !r.chain.trim()) errors.push(`row ${i}: chain must be a non-empty string`);
      if (r.amountBaseUnits != null && (typeof r.amountBaseUnits !== 'string' || !/^\d+$/.test(r.amountBaseUnits))) errors.push(`row ${i}: amountBaseUnits must be a numeric string`);
    });
  }
  return errors;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function main() {
  const args = process.argv.slice(2);
const usage = 'Usage: bun .scripts/apply-receiving-representations.cjs --plan <path> --workspace-root <directory> [--quarantine-file <path>] [--apply] | --report-only';

let mode = null;
let planArg = null;
let workspaceArg = null;
let quarantineArg = null;
let writePlan = false;

for (let i = 0; i < args.length; i++) {
  if (args[i] === '--report-only') mode = 'report-only';
  else if (args[i] === '--plan') { mode = 'plan'; planArg = args[++i]; }
  else if (args[i] === '--workspace-root') { workspaceArg = args[++i]; }
  else if (args[i] === '--quarantine-file') { quarantineArg = args[++i]; }
  else if (args[i] === '--write' || args[i] === '--apply' || args[i] === '--update' || args[i] === '--mutate') { writePlan = true; }
}

// Load quarantine addresses
const quarantined = new Set(DEFAULT_QUARANTINED);
if (quarantineArg) {
  for (const a of loadQuarantineFile(quarantineArg)) quarantined.add(a);
}
const envQ = process.env.QUARANTINED_ADDRESSES;
if (envQ && typeof envQ === 'string' && envQ.trim()) {
  for (const a of parseQuarantineValue(envQ)) quarantined.add(a);
}

if (mode === 'report-only') {
  mkdirSync('artifacts', { recursive: true });
  const artifact = {
    destination: POLYGON_RECIPIENT,
    dryRun: true,
    destinationAppliesDirectly: false,
    representations: REPRESENTATIONS,
  };
  writeFileSync(REPRESENTATIONS_PATH, JSON.stringify(artifact, null, 2) + '\n', 'utf8');
  console.log('No wallet rows updated.');
} else if (mode === 'plan' && planArg) {
  const planPath = resolve(planArg);
  if (!workspaceArg) {
    console.error('Missing required --workspace-root <directory>.');
    process.exit(1);
  }
  const workspaceRoot = resolve(workspaceArg);

  let text;
  try {
    text = readFileSync(planPath, 'utf8');
  } catch (err) {
    console.error(`${err.code === 'ENOENT' ? 'Plan file not found' : 'Could not read plan file'}: ${planPath}`);
    process.exit(1);
  }

  let plan;
  try {
    plan = JSON.parse(text);
  } catch {
    console.error(`Invalid plan JSON: ${planPath}`);
    process.exit(1);
  }

  const schemaErrors = validatePlan(plan);
  if (schemaErrors.length) {
    console.error(`Invalid fee-consolidation plan: ${planPath}.`);
    for (const e of schemaErrors) console.error(`  - ${e}`);
    process.exit(1);
  }

  const now = Date.now();
  plan.destination = POLYGON_RECIPIENT;

  if (Array.isArray(plan.entries)) {
    plan.entries = plan.entries.map(row => processRow(row, plan.destination, now, workspaceRoot, quarantined));
  }
  if (Array.isArray(plan.btcFeeEntries)) {
    plan.btcFeeEntries = plan.btcFeeEntries.map(row => processRow(row, plan.destination, now, workspaceRoot, quarantined));
  }

  const all = [...(plan.entries || []), ...(plan.btcFeeEntries || [])];
  plan.dryRun = true;
  plan.destinationAppliesDirectly = false;
  plan.receivingRepresentations = REPRESENTATIONS;
  plan.readinessSummary = Object.fromEntries(
    ['blocked', 'ready_for_review', 'not_planned'].map(s => [s, all.filter(r => r.readiness.status === s).length])
  );
  plan.readinessCheckedAt = new Date(now).toISOString();

  // Machine-readable readiness report (always written; plan is not mutated unless --apply).
  const reportPath = planPath + '.readiness.json';
  const report = {
    checkedAt: plan.readinessCheckedAt,
    dryRun: true,
    destination: plan.destination,
    summary: plan.readinessSummary,
    rows: all.map(r => ({ currency: r.currency, chain: r.chain, status: r.readiness.status, reasons: r.readiness.reasons })),
  };
  writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', 'utf8');

  if (writePlan) {
    writeFileSync(planPath, JSON.stringify(plan, null, 2) + '\n', 'utf8');
    console.log(`Updated ${all.length} wallet rows in ${planPath} (dry-run only).`);
  } else {
    console.log(`Checked ${all.length} wallet rows (dry-run; plan not modified). Report: ${reportPath}`);
  }
  console.log('summary:', JSON.stringify(plan.readinessSummary));
} else {
  console.error(usage);
  process.exitCode = 1;
}
}

if (require.main === module) {
  main();
}

module.exports = {
  fetchBalance,
  fetchBalancePlaceholder,
  parseQuarantineValue,
  loadQuarantineFile,
  evidenceMatchesRow,
  validatePlan,
  ASSET_SOURCE_NETWORKS,
  POLYGON_RECIPIENT,
  REPRESENTATIONS,
};
