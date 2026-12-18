const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { keccak256 } = require("ethers");
const {
  RECORD,
  countWarnings: countNightOwlWarnings,
  compileVerified,
  record,
  verifyRecord,
} = require("../build-nightowl-bridge.cjs");
const { countWarnings: countSolidarityWarnings } = require("../build-solidarity.cjs");
const { countWarnings: countMetaKakoonWarnings } = require("../build.cjs");

test("the committed NightOwlBridge build record matches the source and compiler output", () => {
  const committed = JSON.parse(fs.readFileSync(RECORD, "utf8"));
  const fresh = record();
  assert.deepEqual(committed, fresh);
  assert.equal(committed.contract, "NightOwlBridge");
  assert.equal(committed.source, "contracts/NightOwlBridge.sol");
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

test("the warning counter skips errors and info messages", () => {
  const diagnostics = [
    { severity: "error", message: "error one" },
    { severity: "warning", message: "warning one" },
    { severity: "info", message: "info one" },
    { severity: "warning", message: "warning two" },
    { severity: "info", message: "info two" },
    { severity: "error", message: "error two" },
  ];
  const counters = [
    ["build-nightowl-bridge.cjs", countNightOwlWarnings],
    ["build-solidarity.cjs", countSolidarityWarnings],
    ["build.cjs", countMetaKakoonWarnings],
  ];
  for (const [script, countWarnings] of counters) {
    assert.equal(countWarnings(diagnostics), 2, `${script} must count only warnings`);
    assert.equal(countWarnings([]), 0, `${script} must count zero for no diagnostics`);
    assert.equal(countWarnings(undefined), 0, `${script} must count zero for missing diagnostics`);
  }
});

test("the pinned build record check rejects drift", () => {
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
