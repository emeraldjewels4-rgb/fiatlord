// Recompiles Solidarity.sol with the pinned compiler and records its hashes.
//
//   node build-solidarity.cjs           regenerate Solidarity.build.json
//   node build-solidarity.cjs --check   fail if the committed record drifts
//
// This is separate from build.cjs so the MetaKakoon record stays untouched.

const fs = require('node:fs');
const path = require('node:path');
const solc = require('solc');
const {
  countWarnings,
  makeRecord,
  verifyRecord,
} = require('./build-record.cjs');

const ROOT = __dirname;
const SOURCE = path.join(ROOT, 'Solidarity.sol');
const RECORD = path.join(ROOT, 'Solidarity.build.json');
const MAX_RUNTIME_BYTES = 24576; // EIP-170 deployed code size limit

function compile(source) {
  const input = {
    language: 'Solidity',
    sources: { 'Solidarity.sol': { content: source } },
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
  const compiled = out.contracts['Solidarity.sol'].Solidarity;
  const creation = compiled.evm.bytecode.object;
  const runtime = compiled.evm.deployedBytecode.object;
  if (!creation || !runtime) throw new Error('compiler returned no bytecode');
  const runtimeBytes = runtime.length / 2;
  if (runtimeBytes > MAX_RUNTIME_BYTES) {
    throw new Error(
      `runtime bytecode is ${runtimeBytes} bytes, above the EIP-170 limit of ${MAX_RUNTIME_BYTES}`
    );
  }
  return { compiled, creation, runtime, warnings: countWarnings(out.errors) };
}

function record() {
  const source = fs.readFileSync(SOURCE, 'utf8');
  const { compiled, creation, runtime, warnings } = compile(source);
  return makeRecord({
    contract: 'Solidarity',
    sourcePath: 'contracts/Solidarity.sol',
    source,
    compiled,
    creation,
    runtime,
    warnings,
  });
}

function verifySolidarityRecord(fresh = record()) {
  return verifyRecord({
    recordPath: RECORD,
    contract: 'Solidarity',
    buildCommand: 'npm run build:solidarity',
    fresh,
  });
}

function compileVerified() {
  const fresh = record();
  const committed = verifySolidarityRecord(fresh);
  const source = fs.readFileSync(SOURCE, 'utf8');
  const { creation, runtime } = compile(source);
  return { creation, runtime, record: committed };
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

  verifySolidarityRecord(fresh);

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
  SOURCE,
  RECORD,
  compile,
  countWarnings,
  record,
  verifySolidarityRecord,
  compileVerified,
};
