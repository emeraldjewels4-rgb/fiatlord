// Shared build-record helpers for the contract build scripts.
//
// Every contract keeps its own pinned .build.json record, but the record
// fields, pinned compiler check and drift check live here so the scripts
// cannot drift apart.

const fs = require('node:fs');
const crypto = require('node:crypto');
const solc = require('solc');
const { keccak256 } = require('ethers');

const PINNED_COMPILER = '0.8.24';

const NOTE =
  'Keccak-256 over the decoded creation and runtime bytecode, including the CBOR ' +
  'metadata trailer. Any change to source or settings moves both digests, so compare ' +
  'them before relying on a deployment.';

function countWarnings(diagnostics) {
  return (diagnostics || []).filter(
    (diagnostic) => diagnostic.severity === 'warning',
  ).length;
}

function checkCompiler(compiler = solc.version()) {
  if (!compiler.startsWith(PINNED_COMPILER)) {
    throw new Error(`solc ${compiler} is not the pinned ${PINNED_COMPILER}; run npm ci`);
  }
  return compiler;
}

function makeRecord({
  contract,
  sourcePath,
  source,
  compiled,
  creation,
  runtime,
  warnings,
  compiler = solc.version(),
}) {
  const pinned = checkCompiler(compiler);
  const metadata = JSON.parse(compiled.metadata);
  return {
    contract,
    source: sourcePath,
    sourceSha256: '0x' + crypto.createHash('sha256').update(source).digest('hex'),
    compiler: pinned,
    settings: {
      optimizer: metadata.settings.optimizer.enabled,
      optimizerRuns: metadata.settings.optimizer.runs,
      evmVersion: metadata.settings.evmVersion,
      viaIR: metadata.settings.viaIR || false,
      metadataBytecodeHash: metadata.settings.metadata.bytecodeHash,
      remappings: metadata.settings.remappings || [],
    },
    creationBytecodeKeccak256: keccak256('0x' + creation),
    runtimeBytecodeKeccak256: keccak256('0x' + runtime),
    creationBytes: creation.length / 2,
    runtimeBytes: runtime.length / 2,
    warnings,
    note: NOTE,
  };
}

function verifyRecord({ recordPath, contract, buildCommand, fresh }) {
  if (!fs.existsSync(recordPath)) {
    throw new Error(`missing contracts/${contract}.build.json; run ${buildCommand}`);
  }
  const committed = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
  const differing = [...new Set([...Object.keys(committed), ...Object.keys(fresh)])].filter(
    (key) => JSON.stringify(committed[key]) !== JSON.stringify(fresh[key]),
  );
  if (differing.length) {
    const details = differing
      .map(
        (key) =>
          `  ${key}\n    committed: ${JSON.stringify(committed[key])}\n    rebuilt:   ${JSON.stringify(fresh[key])}`,
      )
      .join('\n');
    throw new Error(
      `recorded ${contract} build does not match this source:\n${details}\n` +
        `run ${buildCommand} and review the diff before relying on a deployment`,
    );
  }
  return committed;
}

module.exports = {
  PINNED_COMPILER,
  NOTE,
  countWarnings,
  checkCompiler,
  makeRecord,
  verifyRecord,
};
