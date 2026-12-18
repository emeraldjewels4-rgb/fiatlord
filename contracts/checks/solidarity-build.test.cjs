const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { keccak256 } = require("ethers");
const {
  RECORD,
  compileVerified,
  record,
  verifySolidarityRecord,
} = require("../build-solidarity.cjs");

test("the committed Solidarity build record matches the source and compiler output", () => {
  const committed = JSON.parse(fs.readFileSync(RECORD, "utf8"));
  const fresh = record();
  assert.deepEqual(committed, fresh);
  assert.equal(committed.contract, "Solidarity");
  assert.equal(committed.source, "contracts/Solidarity.sol");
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

test("the pinned Solidarity build record check rejects drift", () => {
  const fresh = record();
  assert.doesNotThrow(() => verifySolidarityRecord(fresh));
  assert.throws(
    () =>
      verifySolidarityRecord({
        ...fresh,
        runtimeBytecodeKeccak256: `0x${"0".repeat(64)}`,
      }),
    /does not match this source/,
  );
});
