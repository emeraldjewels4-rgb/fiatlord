// Recompiles MetaKakoon.sol with the pinned compiler and records the hashes the
// plan's Phase 3 gate compares a deployment against.
//
//   node build.cjs           regenerate MetaKakoon.build.json
//   node build.cjs --check   fail if the committed record no longer matches the
//
// `npm run build` and `npm run check` wrap the two modes. Only the solc pinned in
// package.json is used, so a clean checkout reproduces the same digests.
//
// Both digests are keccak256 over the decoded bytecode, CBOR metadata trailer
// included: any change to the source or to the compiler settings moves them.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const solc = require('solc');
const { keccak256 } = require('ethers');

const ROOT = __dirname;
const SOURCE = path.join(ROOT, 'MetaKakoon.sol');
const RECORD = path.join(ROOT, 'MetaKakoon.build.json');

const NOTE =
  'Keccak-256 over the decoded creation and runtime bytecode, including the CBOR ' +
  'metadata trailer. Any change to source or settings moves both digests, so compare ' +
  'them before relying on a deployment.';

function countWarnings(diagnostics) {
  return (diagnostics || []).filter(
    (diagnostic) => diagnostic.severity === 'warning',
  ).length;
}

function compile(source) {
  const input = {
    language: 'Solidity',
    sources: { 'MetaKakoon.sol': { content: source } },
    settings: {
      optimizer: { enabled: false, runs: 200 },
      outputSelection: { '*': { '*': ['evm.bytecode.object', 'evm.deployedBytecode.object', 'metadata', 'abi'] } }
    }
  };
  const out = JSON.parse(solc.compile(JSON.stringify(input)));
  const errors = (out.errors || []).filter((e) => e.severity === 'error');
  if (errors.length) {
    throw new Error(errors.map((e) => e.formattedMessage).join('\n'));
  }
  const compiled = out.contracts['MetaKakoon.sol'].MetaKakoon;
  const creation = compiled.evm.bytecode.object;
  const runtime = compiled.evm.deployedBytecode.object;
  if (!creation || !runtime) throw new Error('compiler returned no bytecode');
  return { compiled, creation, runtime, warnings: countWarnings(out.errors) };
}

function record() {
  const source = fs.readFileSync(SOURCE, 'utf8');
  const { compiled, creation, runtime, warnings } = compile(source);
  const metadata = JSON.parse(compiled.metadata);
  const compiler = solc.version();
  if (!compiler.startsWith('0.8.24')) {
    throw new Error(`solc ${compiler} is not the pinned 0.8.24; run npm ci`);
  }
  return {
    contract: 'MetaKakoon',
    source: 'contracts/MetaKakoon.sol',
    sourceSha256: '0x' + crypto.createHash('sha256').update(source).digest('hex'),
    compiler,
    settings: {
      optimizer: metadata.settings.optimizer.enabled,
      optimizerRuns: metadata.settings.optimizer.runs,
      evmVersion: metadata.settings.evmVersion,
      viaIR: metadata.settings.viaIR || false,
      metadataBytecodeHash: metadata.settings.metadata.bytecodeHash,
      remappings: metadata.settings.remappings || []
    },
    creationBytecodeKeccak256: keccak256('0x' + creation),
    runtimeBytecodeKeccak256: keccak256('0x' + runtime),
    creationBytes: creation.length / 2,
    runtimeBytes: runtime.length / 2,
    warnings,
    note: NOTE
  };
}

function main() {
  const check = process.argv.includes('--check');
  const fresh = record();

  if (!check) {
    fs.writeFileSync(RECORD, JSON.stringify(fresh, null, 2) + '\n');
    console.log(`wrote ${path.relative(process.cwd(), RECORD)}`);
    for (const key of ['creationBytecodeKeccak256', 'runtimeBytecodeKeccak256', 'sourceSha256']) {
      console.log(`  ${key}: ${fresh[key]}`);
    }
    return;
  }

  if (!fs.existsSync(RECORD)) {
    console.error(`missing ${path.relative(process.cwd(), RECORD)}; run npm run build`);
    process.exit(1);
  }

  const committed = JSON.parse(fs.readFileSync(RECORD, 'utf8'));
  const differing = [...new Set([...Object.keys(committed), ...Object.keys(fresh)])].filter(
    (key) => JSON.stringify(committed[key]) !== JSON.stringify(fresh[key])
  );

  if (differing.length) {
    console.error('recorded build does not match this source:');
    for (const key of differing) {
      console.error(`  ${key}`);
      console.error(`    committed: ${JSON.stringify(committed[key])}`);
      console.error(`    rebuilt:   ${JSON.stringify(fresh[key])}`);
    }
    console.error('run npm run build and review the diff before relying on a deployment');
    process.exit(1);
  }

  console.log('recorded build matches');
  console.log(`  ${fresh.creationBytecodeKeccak256}`);
  console.log(`  ${fresh.runtimeBytecodeKeccak256}`);
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error(err && err.message ? err.message : err);
    process.exit(1);
  }
}

module.exports = {
  countWarnings,
};
