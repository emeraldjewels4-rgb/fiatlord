const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { keccak256 } = require("ethers");
const {
  RECORD,
  MAX_RUNTIME_BYTES,
  checkRuntimeSize,
  compileVerified,
  record,
  verifyRecord,
} = require("../build-monero-evaluation.cjs");

test("the committed MoneroEvaluation build record matches the source and compiler output", () => {
  const committed = JSON.parse(fs.readFileSync(RECORD, "utf8"));
  const fresh = record();
  assert.deepEqual(committed, fresh);
  assert.equal(committed.contract, "MoneroEvaluation");
  assert.equal(committed.source, "contracts/MoneroEvaluation.sol");
  assert.match(committed.compiler, /^0\.8\.24/);
  assert.match(committed.sourceSha256, /^0x[0-9a-f]{64}$/);
  assert.match(committed.creationBytecodeKeccak256, /^0x[0-9a-f]{64}$/);
  assert.match(committed.runtimeBytecodeKeccak256, /^0x[0-9a-f]{64}$/);
  assert.ok(committed.runtimeBytes <= 24576);

  const compiled = compileVerified();
  assert.equal(keccak256(`0x${compiled.creation}`), committed.creationBytecodeKeccak256);
  assert.equal(keccak256(`0x${compiled.runtime}`), committed.runtimeBytecodeKeccak256);
  assert.equal(compiled.creation.length / 2, committed.creationBytes);
  assert.equal(compiled.runtime.length / 2, committed.runtimeBytes);
});

test("the pinned MoneroEvaluation build record check rejects drift", () => {
  const fresh = record();
  assert.doesNotThrow(() => verifyRecord(fresh));
  assert.throws(
    () =>
      verifyRecord({
        ...fresh,
        runtimeBytecodeKeccak256: `0x${"0".repeat(64)}`,
      }),
    /does not match this source/,
  );
});

test("the MoneroEvaluation build rejects runtime bytecode above the EIP-170 limit", () => {
  assert.doesNotThrow(() => checkRuntimeSize(MAX_RUNTIME_BYTES));
  assert.throws(
    () => checkRuntimeSize(MAX_RUNTIME_BYTES + 1),
    /runtime bytecode is 24577 bytes, above the EIP-170 limit of 24576/,
  );
});
