// Negative tests for the contract guards:
// - check-tracked-files.cjs must fail on an ignored or untracked file.
// - ci-coverage.test.cjs must fail on a missing CI step, a test file missing
//   from npm test, a test file listed but absent or listed twice, a missing CI
//   summary line, and a path filter that misses a guarded input.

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
  checkWorkflowPathFilters,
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

function whitelistFor(rels) {
  const lines = ["*", "!/.gitignore"];
  for (const rel of rels) {
    const parts = rel.split("/");
    for (let index = 1; index < parts.length; index += 1) {
      lines.push(`!/${parts.slice(0, index).join("/")}/`);
    }
    lines.push(`!/${rel}`);
  }
  return [...new Set(lines)].join("\n") + "\n";
}

function makeTrackedFixture(t, { tracked = {}, untracked = [], ignored = [] }) {
  const root = makeTempDir(t, "tracked-files-");
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["config", "user.email", "fixture@example.test"], { cwd: root });
  execFileSync("git", ["config", "user.name", "Fixture"], { cwd: root });
  const trackedPaths = Object.keys(tracked);
  fs.writeFileSync(path.join(root, ".gitignore"), whitelistFor([...trackedPaths, ...untracked]));
  function write(rel, content) {
    const full = path.join(root, ...rel.split("/"));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  for (const [rel, content] of Object.entries(tracked)) write(rel, content);
  for (const rel of untracked) write(rel, "untracked\n");
  for (const rel of ignored) write(rel, "ignored\n");
  execFileSync("git", ["add", ".gitignore", ...trackedPaths], { cwd: root });
  execFileSync("git", ["commit", "-q", "-m", "fixture"], { cwd: root });
  return root;
}

test("tracked-file guard fails on an ignored file", (t) => {
  const root = makeTrackedFixture(t, {
    tracked: { "contracts/tracked.txt": "tracked\n" },
    ignored: ["contracts/ignored.txt"],
  });
  const violations = checkTrackedFiles(root);
  assert.deepEqual(violations, [
    { kind: "IGNORED", rel: "contracts/ignored.txt" },
  ]);
});

test("tracked-file guard fails on an untracked file", (t) => {
  const root = makeTrackedFixture(t, {
    tracked: { "contracts/tracked.txt": "tracked\n" },
    untracked: ["contracts/untracked.txt"],
  });
  const violations = checkTrackedFiles(root);
  assert.deepEqual(violations, [
    { kind: "UNTRACKED", rel: "contracts/untracked.txt" },
  ]);
});

for (const dir of ["build/web", "fusion", "chain", "database"]) {
  test(`tracked-file guard fails on ignored and untracked files under ${dir}`, (t) => {
    const root = makeTrackedFixture(t, {
      tracked: { [`${dir}/tracked.txt`]: "tracked\n" },
      untracked: [`${dir}/untracked.txt`],
      ignored: [`${dir}/ignored.txt`],
    });
    const violations = checkTrackedFiles(root);
    assert.deepEqual(violations, [
      { kind: "IGNORED", rel: `${dir}/ignored.txt` },
      { kind: "UNTRACKED", rel: `${dir}/untracked.txt` },
    ]);
  });
}

test("tracked-file guard allows known local-only ignored paths", (t) => {
  const root = makeTrackedFixture(t, {
    tracked: {
      "contracts/tracked.txt": "tracked\n",
      "build/web/tracked.html": "tracked\n",
      "fusion/tracked.py": "tracked\n",
      "chain/tracked.ts": "tracked\n",
      "database/tracked.py": "tracked\n",
    },
    ignored: [
      "contracts/node_modules/pkg/index.js",
      "fusion/__pycache__/cached.pyc",
      "fusion/tools/__pycache__/cached.pyc",
      "fusion/module.pyc",
      "fusion/native/managed/CSharp/bin/Debug/Fusion.dll",
      "fusion/native/managed/CSharp/obj/Debug/project.assets.json",
      "chain/node_modules/pkg/index.js",
      "chain/data/db.json",
      "chain/keys/generated/wallet.json",
      "chain/fee-wallets/fee.json",
      "chain/deploy/keys/key.json",
      "chain/.env",
      "chain/debug.log",
      "database/deploy/__pycache__/cached.pyc",
      "database/deploy/secrets.env",
      "database/dist/bundle.js",
    ],
  });
  assert.deepEqual(checkTrackedFiles(root), []);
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

test("coverage guard fails when npm test lists a test file that does not exist", (t) => {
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
    scripts: { test: "node test/ghost.test.cjs && node test/ok.test.cjs" },
    workflow,
    testFiles: ["ok.test.cjs"],
  });
  assert.throws(
    () => checkTestFilesListed(context),
    /npm test lists test file "test\/ghost\.test\.cjs" but it does not exist/,
  );
});

test("coverage guard fails when npm test lists a test file twice", (t) => {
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
    scripts: { test: "node test/ok.test.cjs && node test/ok.test.cjs" },
    workflow,
    testFiles: ["ok.test.cjs"],
  });
  assert.throws(
    () => checkTestFilesListed(context),
    /npm test lists test file "test\/ok\.test\.cjs" more than once/,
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

test("coverage guard fails when a path filter misses fusion/lexer.py", (t) => {
  const workflow = [
    "on:",
    "  push:",
    "    paths:",
    "      - 'contracts/**'",
    "      - 'fusion/data/solidarity.json'",
    "      - 'fusion/tools/generate_solidarity.py'",
    "      - 'fusion/examples/solidarity.fusion'",
    "      - '.gitignore'",
    "      - 'database/.gitignore'",
    "      - '.github/workflows/contracts-ci.yml'",
    "  pull_request:",
    "    paths:",
    "      - 'contracts/**'",
    "      - 'fusion/data/solidarity.json'",
    "      - 'fusion/tools/generate_solidarity.py'",
    "      - 'fusion/examples/solidarity.fusion'",
    "      - 'fusion/lexer.py'",
    "      - '.gitignore'",
    "      - 'database/.gitignore'",
    "      - '.github/workflows/contracts-ci.yml'",
    "jobs:",
    "  cycle-tests:",
    "    steps:",
    "      - name: Run contract tests",
    "        id: contract_tests",
    "        run: npm test",
    "",
  ].join("\n");
  const context = makeCoverageFixture(t, {
    scripts: { test: "node test/ok.test.cjs" },
    workflow,
    testFiles: ["ok.test.cjs"],
  });
  assert.throws(
    () => checkWorkflowPathFilters(context),
    /contracts-ci\.yml "push" path filter is missing "fusion\/lexer\.py"/,
  );
});

test("coverage guard fails when a path filter misses a .gitignore file", (t) => {
  const workflow = [
    "on:",
    "  push:",
    "    paths:",
    "      - 'contracts/**'",
    "      - 'fusion/data/solidarity.json'",
    "      - 'fusion/tools/generate_solidarity.py'",
    "      - 'fusion/examples/solidarity.fusion'",
    "      - 'fusion/lexer.py'",
    "      - '.gitignore'",
    "      - 'database/.gitignore'",
    "      - '.github/workflows/contracts-ci.yml'",
    "  pull_request:",
    "    paths:",
    "      - 'contracts/**'",
    "      - 'fusion/data/solidarity.json'",
    "      - 'fusion/tools/generate_solidarity.py'",
    "      - 'fusion/examples/solidarity.fusion'",
    "      - 'fusion/lexer.py'",
    "      - '.gitignore'",
    "      - '.github/workflows/contracts-ci.yml'",
    "jobs:",
    "  cycle-tests:",
    "    steps:",
    "      - name: Run contract tests",
    "        id: contract_tests",
    "        run: npm test",
    "",
  ].join("\n");
  const context = makeCoverageFixture(t, {
    scripts: { test: "node test/ok.test.cjs" },
    workflow,
    testFiles: ["ok.test.cjs"],
  });
  assert.throws(
    () => checkWorkflowPathFilters(context),
    /contracts-ci\.yml "pull_request" path filter is missing "database\/\.gitignore"/,
  );
});

test("coverage guard fails when a path filter misses a glossary input", (t) => {
  const workflow = [
    "on:",
    "  push:",
    "    paths:",
    "      - 'contracts/**'",
    "      - 'fusion/lexer.py'",
    "      - '.gitignore'",
    "      - 'database/.gitignore'",
    "      - '.github/workflows/contracts-ci.yml'",
    "  pull_request:",
    "    paths:",
    "      - 'contracts/**'",
    "      - 'fusion/data/solidarity.json'",
    "      - 'fusion/tools/generate_solidarity.py'",
    "      - 'fusion/examples/solidarity.fusion'",
    "      - 'fusion/lexer.py'",
    "      - '.gitignore'",
    "      - 'database/.gitignore'",
    "      - '.github/workflows/contracts-ci.yml'",
    "jobs:",
    "  cycle-tests:",
    "    steps:",
    "      - name: Run contract tests",
    "        id: contract_tests",
    "        run: npm test",
    "",
  ].join("\n");
  const context = makeCoverageFixture(t, {
    scripts: { test: "node test/ok.test.cjs" },
    workflow,
    testFiles: ["ok.test.cjs"],
  });
  assert.throws(
    () => checkWorkflowPathFilters(context),
    /contracts-ci\.yml "push" path filter is missing "fusion\/data\/solidarity\.json"/,
  );
});

test("coverage guard fails when a path filter misses the workflow file", (t) => {
  const workflow = [
    "on:",
    "  push:",
    "    paths:",
    "      - 'contracts/**'",
    "      - 'fusion/data/solidarity.json'",
    "      - 'fusion/tools/generate_solidarity.py'",
    "      - 'fusion/examples/solidarity.fusion'",
    "      - 'fusion/lexer.py'",
    "      - '.gitignore'",
    "      - 'database/.gitignore'",
    "      - '.github/workflows/contracts-ci.yml'",
    "  pull_request:",
    "    paths:",
    "      - 'contracts/**'",
    "      - 'fusion/data/solidarity.json'",
    "      - 'fusion/tools/generate_solidarity.py'",
    "      - 'fusion/examples/solidarity.fusion'",
    "      - 'fusion/lexer.py'",
    "      - '.gitignore'",
    "      - 'database/.gitignore'",
    "jobs:",
    "  cycle-tests:",
    "    steps:",
    "      - name: Run contract tests",
    "        id: contract_tests",
    "        run: npm test",
    "",
  ].join("\n");
  const context = makeCoverageFixture(t, {
    scripts: { test: "node test/ok.test.cjs" },
    workflow,
    testFiles: ["ok.test.cjs"],
  });
  assert.throws(
    () => checkWorkflowPathFilters(context),
    /contracts-ci\.yml "pull_request" path filter is missing "\.github\/workflows\/contracts-ci\.yml"/,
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
