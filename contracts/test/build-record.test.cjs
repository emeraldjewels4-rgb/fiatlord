const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { keccak256 } = require("ethers");
const solc = require("solc");
const {
  PINNED_COMPILER,
  checkCompiler,
  countWarnings,
  makeRecord,
  verifyRecord,
} = require("../build-record.cjs");
const buildMetaKakoon = require("../build.cjs");
const buildSolidarity = require("../build-solidarity.cjs");
const { compileSource: compileNightOwlBridge } = require("../build-nightowl-bridge.cjs");
const { compileSource: compileRealityMine } = require("../build-reality-mine.cjs");

const metadata = {
  settings: {
    optimizer: { enabled: false, runs: 200 },
    evmVersion: "cancun",
    viaIR: false,
    metadata: { bytecodeHash: "ipfs" },
    remappings: [],
  },
};
const compiled = { metadata: JSON.stringify(metadata) };
const creation = "6000";
const runtime = "6001";
const source = "contract Sample {}\n";

function sampleRecord(overrides = {}) {
  return makeRecord({
    contract: "Sample",
    sourcePath: "contracts/Sample.sol",
    source,
    compiled,
    creation,
    runtime,
    warnings: 0,
    compiler: `${PINNED_COMPILER}+commit.test`,
    ...overrides,
  });
}

test("the shared compiler check rejects a compiler that is not 0.8.24", () => {
  assert.equal(checkCompiler(`${PINNED_COMPILER}+commit.test`), `${PINNED_COMPILER}+commit.test`);
  assert.throws(
    () => checkCompiler("0.8.25+commit.test"),
    /solc 0\.8\.25\+commit\.test is not the pinned 0\.8\.24; run npm ci/,
  );
});

test("the shared record builder fills all record fields", () => {
  const record = sampleRecord({ warnings: 2 });
  assert.equal(record.contract, "Sample");
  assert.equal(record.source, "contracts/Sample.sol");
  assert.equal(
    record.sourceSha256,
    "0x" + crypto.createHash("sha256").update(source).digest("hex"),
  );
  assert.equal(record.compiler, `${PINNED_COMPILER}+commit.test`);
  assert.deepEqual(record.settings, {
    optimizer: false,
    optimizerRuns: 200,
    evmVersion: "cancun",
    viaIR: false,
    metadataBytecodeHash: "ipfs",
    remappings: [],
  });
  assert.equal(record.creationBytecodeKeccak256, keccak256(`0x${creation}`));
  assert.equal(record.runtimeBytecodeKeccak256, keccak256(`0x${runtime}`));
  assert.equal(record.creationBytes, 2);
  assert.equal(record.runtimeBytes, 2);
  assert.equal(record.warnings, 2);
  assert.match(record.note, /Keccak-256/);
});

test("the shared warning counter skips errors and info messages", () => {
  const diagnostics = [
    { severity: "error", message: "error one" },
    { severity: "warning", message: "warning one" },
    { severity: "info", message: "info one" },
    { severity: "warning", message: "warning two" },
    { severity: "info", message: "info two" },
    { severity: "error", message: "error two" },
  ];
  assert.equal(countWarnings(diagnostics), 2);
  assert.equal(countWarnings([]), 0);
  assert.equal(countWarnings(undefined), 0);
});

test("compile paths reject errors and return only the warning count", (t) => {
  const diagnostics = [
    { severity: "error", formattedMessage: "fake error one", message: "fake error one" },
    { severity: "warning", message: "warning one" },
    { severity: "info", message: "info one" },
    { severity: "warning", message: "warning two" },
    { severity: "info", message: "info two" },
  ];
  const outputFor = (sourceName, contractName, errors) => ({
    errors,
    contracts: {
      [sourceName]: {
        [contractName]: {
          evm: {
            bytecode: { object: "6000" },
            deployedBytecode: { object: "6001" },
          },
          metadata: JSON.stringify(metadata),
        },
      },
    },
  });
  const cases = [
    {
      name: "build.cjs compile",
      sourceName: "MetaKakoon.sol",
      contractName: "MetaKakoon",
      run: () => buildMetaKakoon.compile("contract MetaKakoon {}\n"),
    },
    {
      name: "build-solidarity.cjs compile",
      sourceName: "Solidarity.sol",
      contractName: "Solidarity",
      run: () => buildSolidarity.compile("contract Solidarity {}\n"),
    },
    {
      name: "build-nightowl-bridge.cjs compileSource",
      sourceName: "NightOwlBridge.sol",
      contractName: "NightOwlBridge",
      run: () => compileNightOwlBridge(),
    },
    {
      name: "build-reality-mine.cjs compileSource",
      sourceName: "RealityMine.sol",
      contractName: "RealityMine",
      run: () => compileRealityMine(),
    },
  ];

  const originalCompile = solc.compile;
  let currentOutput;
  solc.compile = () => JSON.stringify(currentOutput);
  t.after(() => {
    solc.compile = originalCompile;
  });

  const warningOnly = diagnostics.filter((diagnostic) => diagnostic.severity !== "error");
  for (const testCase of cases) {
    currentOutput = outputFor(testCase.sourceName, testCase.contractName, diagnostics);
    assert.throws(() => testCase.run(), /fake error one/, testCase.name);

    currentOutput = outputFor(testCase.sourceName, testCase.contractName, warningOnly);
    const result = testCase.run();
    assert.equal(result.warnings, 2, `${testCase.name} must count only warnings`);
  }
});

test("the shared record verify rejects a missing record and drift", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "build-record-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const recordPath = path.join(dir, "Sample.build.json");
  const fresh = sampleRecord();
  const options = {
    recordPath,
    contract: "Sample",
    buildCommand: "npm run build:sample",
    fresh,
  };
  assert.throws(
    () => verifyRecord(options),
    /missing contracts\/Sample\.build\.json; run npm run build:sample/,
  );
  fs.writeFileSync(recordPath, JSON.stringify(fresh, null, 2));
  assert.deepEqual(verifyRecord(options), fresh);
  assert.throws(
    () =>
      verifyRecord({
        ...options,
        fresh: { ...fresh, runtimeBytecodeKeccak256: `0x${"0".repeat(64)}` },
      }),
    /recorded Sample build does not match this source/,
  );
});
