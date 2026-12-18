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
const solc = require('solc');
const {
  countWarnings,
  makeRecord,
  verifyRecord,
} = require('./build-record.cjs');

const ROOT = __dirname;
const SOURCE = path.join(ROOT, 'MetaKakoon.sol');
const RECORD = path.join(ROOT, 'MetaKakoon.build.json');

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
  return makeRecord({
    contract: 'MetaKakoon',
    sourcePath: 'contracts/MetaKakoon.sol',
    source,
    compiled,
    creation,
    runtime,
    warnings,
  });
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

  verifyRecord({
    recordPath: RECORD,
    contract: 'MetaKakoon',
    buildCommand: 'npm run build',
    fresh,
  });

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
  compile,
  countWarnings,
};
