// Recompiles AssetToken.sol with the pinned compiler and records its hashes.
//
//   node build-asset-token.cjs           regenerate AssetToken.build.json
//   node build-asset-token.cjs --check   fail if the committed record drifts
//
// This is separate from the other build scripts so AssetToken keeps its own
// pinned build record. The deployer checks this record before any broadcast.

const fs = require('node:fs');
const path = require('node:path');
const solc = require('solc');
const {
  countWarnings,
  makeRecord,
  verifyRecord: verifyBuildRecord,
} = require('./build-record.cjs');

const SOURCE = path.join(__dirname, 'AssetToken.sol');
const RECORD = path.join(__dirname, 'AssetToken.build.json');
const MAX_RUNTIME_BYTES = 24576; // EIP-170 deployed code size limit

function compileSource() {
  const source = fs.readFileSync(SOURCE, 'utf8');
  const input = {
    language: 'Solidity',
    sources: { 'AssetToken.sol': { content: source } },
    settings: {
      optimizer: { enabled: false, runs: 200 },
      outputSelection: {
        '*': {
          '*': ['evm.bytecode.object', 'evm.deployedBytecode.object', 'metadata', 'abi'],
        },
      },
    },
  };
  const out = JSON.parse(solc.compile(JSON.stringify(input)));
  const errors = (out.errors || []).filter((error) => error.severity === 'error');
  if (errors.length) {
    throw new Error(errors.map((error) => error.formattedMessage).join('\n'));
  }
  const compiled = out.contracts['AssetToken.sol'].AssetToken;
  const creation = compiled.evm.bytecode.object;
  const runtime = compiled.evm.deployedBytecode.object;
  if (!creation || !runtime) throw new Error('compiler returned no bytecode');
  const runtimeBytes = runtime.length / 2;
  if (runtimeBytes > MAX_RUNTIME_BYTES) {
    throw new Error(
      `runtime bytecode is ${runtimeBytes} bytes, above the EIP-170 limit of ${MAX_RUNTIME_BYTES}`,
    );
  }
  return { source, compiled, creation, runtime, warnings: countWarnings(out.errors) };
}

function makeRecordFrom({ source, compiled, creation, runtime, warnings }) {
  return makeRecord({
    contract: 'AssetToken',
    sourcePath: 'contracts/AssetToken.sol',
    source,
    compiled,
    creation,
    runtime,
    warnings,
  });
}

function record() {
  return makeRecordFrom(compileSource());
}

function verifyRecord(fresh = record()) {
  return verifyBuildRecord({
    recordPath: RECORD,
    contract: 'AssetToken',
    buildCommand: 'npm run build:asset-token',
    fresh,
  });
}

function compileVerified() {
  const fresh = compileSource();
  const freshRecord = makeRecordFrom(fresh);
  const committed = verifyRecord(freshRecord);
  return { ...fresh, record: committed };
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

  verifyRecord(fresh);
  console.log('recorded AssetToken build matches');
  console.log(`  ${fresh.creationBytecodeKeccak256}`);
  console.log(`  ${fresh.runtimeBytecodeKeccak256}`);
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(error && error.message ? error.message : error);
    process.exit(1);
  }
}

module.exports = {
  SOURCE,
  RECORD,
  compileSource,
  record,
  verifyRecord,
  compileVerified,
};
