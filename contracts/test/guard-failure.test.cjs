// Negative tests for the contract guards:
// - check-tracked-files.cjs must fail on an ignored or untracked file.
// - ci-coverage.test.cjs must fail on a missing CI step, a test file missing
//   from npm test, and a missing CI summary line.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const {
  readContext,
  checkCheckScriptsHaveSteps,
  checkTestFilesListed,
  checkCheckStepsHaveSummaries,
  checkCiCommandsDefined,
} = require("./ci-coverage.test.cjs");
const { checkTrackedFiles } = require("../check-tracked-files.cjs");

function makeTempDir(t, prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function makeCoverageFixture(t, { scripts, workflow, testFiles }) {
  const root = makeTempDir(t, "ci-coverage-");
  const contractsDir = path.join(root, "contracts");
  const testDir = path.join(contractsDir, "test");
  fs.mkdirSync(testDir, { recursive: true });
  fs.mkdirSync(path.join(root, ".github", "workflows"), { recursive: true });
  fs.writeFileSync(path.join(contractsDir, "package.json"), JSON.stringify({ scripts }));
  fs.writeFileSync(path.join(root, ".github/workflows/contracts-ci.yml"), workflow);
  for (const file of testFiles) {
    fs.writeFileSync(path.join(testDir, file), "// fixture\n");
  }
  return readContext(contractsDir, root);
}

function makeTrackedFixture(t, { gitignore, tracked, extra }) {
  const root = makeTempDir(t, "tracked-files-");
  const contractsDir = path.join(root, "contracts");
  fs.mkdirSync(contractsDir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["config", "user.email", "fixture@example.test"], { cwd: root });
  execFileSync("git", ["config", "user.name", "Fixture"], { cwd: root });
  fs.writeFileSync(path.join(root, ".gitignore"), gitignore);
  fs.writeFileSync(path.join(contractsDir, tracked), "tracked\n");
  fs.writeFileSync(path.join(contractsDir, extra), "extra\n");
  execFileSync("git", ["add", ".gitignore", `contracts/${tracked}`], { cwd: root });
  execFileSync("git", ["commit", "-q", "-m", "fixture"], { cwd: root });
  return contractsDir;
}

test("tracked-file guard fails on an ignored file", (t) => {
  const contractsDir = makeTrackedFixture(t, {
    gitignore: "*\n!/.gitignore\n!/contracts/\n!/contracts/tracked.txt\n",
    tracked: "tracked.txt",
    extra: "ignored.txt",
  });
  const violations = checkTrackedFiles(contractsDir);
  assert.deepEqual(violations, [
    { kind: "IGNORED", rel: "contracts/ignored.txt" },
  ]);
});

test("tracked-file guard fails on an untracked file", (t) => {
  const contractsDir = makeTrackedFixture(t, {
    gitignore: "*\n!/.gitignore\n!/contracts/\n!/contracts/tracked.txt\n!/contracts/untracked.txt\n",
    tracked: "tracked.txt",
    extra: "untracked.txt",
  });
  const violations = checkTrackedFiles(contractsDir);
  assert.deepEqual(violations, [
    { kind: "UNTRACKED", rel: "contracts/untracked.txt" },
  ]);
});

test("coverage guard fails when a check:* script has no CI step", (t) => {
  const workflow = [
    "jobs:",
    "  cycle-tests:",
    "    steps:",
    "      - name: Run contract tests",
    "        id: contract_tests",
    "        run: npm test",
    "",
  ].join("\n");
  const context = makeCoverageFixture(t, {
    scripts: { "check:orphan": "node orphan.cjs", test: "node test/ok.test.cjs" },
    workflow,
    testFiles: ["ok.test.cjs"],
  });
  assert.throws(
    () => checkCheckScriptsHaveSteps(context),
    /CI has no step that runs "npm run check:orphan"/,
  );
});

test("coverage guard fails when a test file is missing from npm test", (t) => {
  const workflow = [
    "jobs:",
    "  cycle-tests:",
    "    steps:",
    "      - name: Run contract tests",
    "        id: contract_tests",
    "        run: npm test",
    "",
  ].join("\n");
  const context = makeCoverageFixture(t, {
    scripts: { test: "node test/listed.test.cjs" },
    workflow,
    testFiles: ["listed.test.cjs", "missing.test.cjs"],
  });
  assert.throws(
    () => checkTestFilesListed(context),
    /test\/missing\.test\.cjs is missing from the npm test script/,
  );
});

test("coverage guard fails when a CI check step has no summary line", (t) => {
  const workflow = [
    "jobs:",
    "  cycle-tests:",
    "    steps:",
    "      - name: Run contract tests",
    "        id: contract_tests",
    "        run: npm test",
    "      - name: Check orphan",
    "        id: check_orphan",
    "        run: npm run check:orphan",
    "      - name: Report contract test results",
    "        if: always()",
    "        run: |",
    "          {",
    '            echo "- Result: `${{ steps.contract_tests.outcome }}`"',
    '          } >> "$GITHUB_STEP_SUMMARY"',
    "",
  ].join("\n");
  const context = makeCoverageFixture(t, {
    scripts: { "check:orphan": "node orphan.cjs", test: "node test/ok.test.cjs" },
    workflow,
    testFiles: ["ok.test.cjs"],
  });
  assert.throws(
    () => checkCheckStepsHaveSummaries(context),
    /CI step "Check orphan" \(id check_orphan\) has no summary line/,
  );
});

test("coverage guard fails when a summary line points to a missing step id", (t) => {
  const workflow = [
    "jobs:",
    "  cycle-tests:",
    "    steps:",
    "      - name: Run contract tests",
    "        id: contract_tests",
    "        run: npm test",
    "      - name: Report contract test results",
    "        if: always()",
    "        run: |",
    "          {",
    '            echo "- Result: `${{ steps.missing_step.outcome }}`"',
    '          } >> "$GITHUB_STEP_SUMMARY"',
    "",
  ].join("\n");
  const context = makeCoverageFixture(t, {
    scripts: { test: "node test/ok.test.cjs" },
    workflow,
    testFiles: ["ok.test.cjs"],
  });
  assert.throws(
    () => checkCheckStepsHaveSummaries(context),
    /CI job "cycle-tests" summary references missing step id "missing_step"/,
  );
});

test("coverage guard fails when a CI npm command has no package.json script", (t) => {
  const workflow = [
    "jobs:",
    "  cycle-tests:",
    "    steps:",
    "      - name: Check missing",
    "        id: check_missing",
    "        run: npm run check:missing",
    "",
  ].join("\n");
  const context = makeCoverageFixture(t, {
    scripts: { test: "node test/ok.test.cjs" },
    workflow,
    testFiles: ["ok.test.cjs"],
  });
  assert.throws(
    () => checkCiCommandsDefined(context),
    /CI step "Check missing" runs "npm run check:missing", but package\.json has no script "check:missing"/,
  );
});

test("coverage guard checks every workflow job", (t) => {
  const workflow = [
    "jobs:",
    "  cycle-tests:",
    "    steps:",
    "      - name: Run contract tests",
    "        id: contract_tests",
    "        run: npm test",
    "      - name: Report contract test results",
    "        if: always()",
    "        run: |",
    "          {",
    '            echo "- Result: `${{ steps.contract_tests.outcome }}`"',
    '          } >> "$GITHUB_STEP_SUMMARY"',
    "  other-job:",
    "    steps:",
    "      - name: Check other",
    "        id: check_other",
    "        run: npm run check:other",
    "",
  ].join("\n");
  const context = makeCoverageFixture(t, {
    scripts: { "check:other": "node other.cjs", test: "node test/ok.test.cjs" },
    workflow,
    testFiles: ["ok.test.cjs"],
  });
  assert.throws(
    () => checkCheckStepsHaveSummaries(context),
    /CI job "other-job" has check steps but no GITHUB_STEP_SUMMARY step/,
  );
});
