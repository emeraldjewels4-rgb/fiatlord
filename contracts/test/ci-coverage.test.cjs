// Meta-test: keeps contracts/package.json and the contracts CI workflow aligned.
//
// Fails when:
// - a check:* script has no CI step that runs it,
// - a file in contracts/test/ is missing from the npm test script,
// - a CI check step has no line in the job summary.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const CONTRACTS_DIR = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(CONTRACTS_DIR, "..");
const pkg = JSON.parse(fs.readFileSync(path.join(CONTRACTS_DIR, "package.json"), "utf8"));
const workflow = fs.readFileSync(
  path.join(REPO_ROOT, ".github/workflows/contracts-ci.yml"),
  "utf8",
);

function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function cycleJobSteps() {
  const lines = workflow.split(/\r?\n/);
  const start = lines.findIndex((line) => /^  cycle-tests:\s*$/.test(line));
  assert.notEqual(start, -1, "cycle-tests job not found in contracts-ci.yml");
  const end = lines.findIndex(
    (line, index) => index > start && /^  [A-Za-z0-9_-]+:\s*$/.test(line),
  );
  const section = lines.slice(start + 1, end === -1 ? undefined : end);
  const steps = [];
  let current = null;
  for (const line of section) {
    const stepStart = line.match(/^      - name:\s*(.*)$/);
    if (stepStart) {
      current = { name: stepStart[1].trim(), id: null, run: "" };
      steps.push(current);
      continue;
    }
    if (!current) continue;
    const idMatch = line.match(/^        id:\s*(\S+)\s*$/);
    if (idMatch) {
      current.id = idMatch[1];
      continue;
    }
    const runMatch = line.match(/^        run:\s*(.*)$/);
    if (runMatch) {
      current.run = runMatch[1].trim();
      continue;
    }
    current.run += "\n" + line.trim();
  }
  return steps;
}

function runsCommand(step, command) {
  const pattern = new RegExp(
    `(^|[\\s;&|])${escapeRegex(command)}(?=$|[\\s;&|])`,
    "m",
  );
  return pattern.test(step.run);
}

test("every check:* script has a CI step", () => {
  const steps = cycleJobSteps();
  const checkScripts = Object.keys(pkg.scripts).filter((name) => name.startsWith("check:"));
  assert.ok(checkScripts.length > 0, "package.json has no check:* scripts");
  for (const name of checkScripts) {
    const command = `npm run ${name}`;
    assert.ok(
      steps.some((step) => runsCommand(step, command)),
      `CI has no step that runs "${command}"`,
    );
  }
});

test("every test file under contracts/test is listed in npm test", () => {
  const testDir = path.join(CONTRACTS_DIR, "test");
  const testFiles = fs
    .readdirSync(testDir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort();
  assert.ok(testFiles.length > 0, "contracts/test has no files");
  const npmTest = pkg.scripts.test || "";
  for (const file of testFiles) {
    assert.ok(
      npmTest.includes(`test/${file}`),
      `test/${file} is missing from the npm test script`,
    );
  }
});

test("every CI check step has a summary line", () => {
  const steps = cycleJobSteps();
  const report = steps.find((step) => step.run.includes("GITHUB_STEP_SUMMARY"));
  assert.ok(report, "CI has no step that writes GITHUB_STEP_SUMMARY");
  const summaryIds = new Set(
    [...report.run.matchAll(/steps\.([A-Za-z0-9_]+)\.outcome/g)].map((match) => match[1]),
  );

  const checkSteps = steps.filter(
    (step) =>
      step !== report &&
      (runsCommand(step, "npm test") ||
        /(^|[\s;&|])npm run check(?=$|[\s;&|:])/.test(step.run) ||
        /\bnpm run check:/.test(step.run)),
  );
  assert.ok(checkSteps.length > 0, "CI has no check or test steps");
  for (const step of checkSteps) {
    assert.ok(step.id, `CI step "${step.name}" has no id`);
    assert.ok(
      summaryIds.has(step.id),
      `CI step "${step.name}" (id ${step.id}) has no summary line`,
    );
  }
});
