// Meta-test: keeps contracts/package.json and the contracts CI workflow aligned.
//
// Fails when:
// - a check:* script has no CI step that runs it,
// - a file in contracts/test/ is missing from the npm test script,
// - npm test lists a test file that does not exist or lists one twice,
// - a CI check step has no line in its job summary,
// - a summary line points to a missing step id,
// - a CI npm command uses a script missing from package.json,
// - a push or pull_request path filter misses a guarded input.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function workflowJobs(workflow) {
  const lines = workflow.split(/\r?\n/);
  const start = lines.findIndex((line) => /^jobs:\s*$/.test(line));
  assert.notEqual(start, -1, "jobs section not found in contracts-ci.yml");
  const jobs = {};
  let currentJob = null;
  let currentStep = null;
  let inRunBlock = false;

  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^\S/.test(line) && line.trim() !== "") break;

    const jobMatch = line.match(/^  ([A-Za-z0-9_-]+):\s*$/);
    if (jobMatch) {
      currentJob = jobMatch[1];
      jobs[currentJob] = [];
      currentStep = null;
      inRunBlock = false;
      continue;
    }
    if (!currentJob) continue;

    const stepMatch = line.match(/^      - ([A-Za-z0-9_-]+):\s*(.*)$/);
    if (stepMatch) {
      currentStep = { name: "", id: null, run: "" };
      jobs[currentJob].push(currentStep);
      inRunBlock = false;
      applyStepKey(currentStep, stepMatch[1], stepMatch[2]);
      continue;
    }
    if (!currentStep) continue;

    const keyMatch = line.match(/^        ([A-Za-z0-9_-]+):\s*(.*)$/);
    if (keyMatch) {
      applyStepKey(currentStep, keyMatch[1], keyMatch[2]);
      continue;
    }
    if (inRunBlock && /^          /.test(line)) {
      currentStep.run += "\n" + line.trim();
    }
  }
  return jobs;

  function applyStepKey(step, key, value) {
    const trimmed = value.trim();
    if (key === "name") {
      step.name = trimmed;
      inRunBlock = false;
    } else if (key === "id") {
      step.id = trimmed;
      inRunBlock = false;
    } else if (key === "run") {
      step.run = trimmed;
      inRunBlock = /^[|>]/.test(trimmed);
    } else {
      inRunBlock = false;
    }
  }
}

const REQUIRED_WORKFLOW_PATHS = [
  "build/web/**",
  "chain/**",
  "contracts/**",
  "database/**",
  "fusion/**",
  "fusion/data/solidarity.json",
  "fusion/tools/generate_solidarity.py",
  "fusion/examples/solidarity.fusion",
  "fusion/lexer.py",
  ".gitignore",
  "database/.gitignore",
  ".github/workflows/contracts-ci.yml",
];

function workflowTriggerPaths(workflow) {
  const lines = workflow.split(/\r?\n/);
  const start = lines.findIndex((line) => /^on:\s*$/.test(line));
  assert.notEqual(start, -1, "on section not found in contracts-ci.yml");
  const events = {};
  let currentEvent = null;
  let inPaths = false;

  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^\S/.test(line) && line.trim() !== "") break;
    if (/^\s*(#.*)?$/.test(line)) continue;

    const eventMatch = line.match(/^  ([A-Za-z0-9_-]+):\s*$/);
    if (eventMatch) {
      currentEvent = eventMatch[1];
      events[currentEvent] = [];
      inPaths = false;
      continue;
    }
    if (!currentEvent) continue;

    if (/^    paths:\s*$/.test(line)) {
      inPaths = true;
      continue;
    }
    if (inPaths) {
      const pathMatch = line.match(/^      - (.+)$/);
      if (pathMatch) {
        let value = pathMatch[1].trim();
        if (/^(['"]).*\1$/.test(value)) value = value.slice(1, -1);
        events[currentEvent].push(value);
        continue;
      }
      inPaths = false;
    }
  }
  return events;
}

function checkWorkflowPathFilters({ workflow }) {
  const events = workflowTriggerPaths(workflow);
  for (const event of ["push", "pull_request"]) {
    assert.ok(
      Object.prototype.hasOwnProperty.call(events, event),
      `contracts-ci.yml has no "${event}" trigger`,
    );
    const paths = events[event];
    assert.ok(
      paths.length > 0,
      `contracts-ci.yml "${event}" trigger has no paths filter`,
    );
    for (const required of REQUIRED_WORKFLOW_PATHS) {
      assert.ok(
        paths.includes(required),
        `contracts-ci.yml "${event}" path filter is missing "${required}"`,
      );
    }
  }
}

function allSteps(jobs) {
  return Object.values(jobs).flat();
}

function runsCommand(step, command) {
  const pattern = new RegExp(
    `(^|[\\s;&|])${escapeRegex(command)}(?=$|[\\s;&|])`,
    "m",
  );
  return pattern.test(step.run);
}

function readContext(contractsDir, repoRoot) {
  const pkg = JSON.parse(fs.readFileSync(path.join(contractsDir, "package.json"), "utf8"));
  const workflow = fs.readFileSync(
    path.join(repoRoot, ".github/workflows/contracts-ci.yml"),
    "utf8",
  );
  return { contractsDir, repoRoot, pkg, workflow };
}

function checkCheckScriptsHaveSteps({ pkg, workflow }) {
  const steps = allSteps(workflowJobs(workflow));
  const checkScripts = Object.keys(pkg.scripts).filter((name) => name.startsWith("check:"));
  assert.ok(checkScripts.length > 0, "package.json has no check:* scripts");
  for (const name of checkScripts) {
    const command = `npm run ${name}`;
    assert.ok(
      steps.some((step) => runsCommand(step, command)),
      `CI has no step that runs "${command}"`,
    );
  }
}

function parseTestCommands(pkg) {
  const npmTest = pkg.scripts && pkg.scripts.test;
  assert.ok(
    typeof npmTest === "string" && npmTest.trim() !== "",
    "package.json has no test script",
  );
  const commands = npmTest
    .split(/\s*(?:&&|\|\||;)\s*/)
    .map((command) => command.trim())
    .filter(Boolean);
  assert.ok(commands.length > 0, "package.json test script has no commands");
  return commands;
}

function testFileFromCommand(command) {
  const tokens = command.split(/\s+/);
  assert.equal(
    tokens[0],
    "node",
    `npm test command "${command}" is not a node command`,
  );
  assert.equal(
    tokens.length,
    2,
    `npm test command "${command}" is not an exact "node <file>" command`,
  );
  return tokens[1];
}

function checkTestFilesListed({ contractsDir, pkg }) {
  const testDir = path.join(contractsDir, "test");
  const testFiles = fs
    .readdirSync(testDir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort();
  assert.ok(testFiles.length > 0, "contracts/test has no files");

  const listed = new Map();
  for (const command of parseTestCommands(pkg)) {
    const file = testFileFromCommand(command);
    const rel = path.posix.normalize(file.replace(/\\/g, "/"));
    assert.ok(
      !path.posix.isAbsolute(rel) && !rel.startsWith("../") && rel !== "..",
      `npm test lists test file "${file}" outside the contracts directory`,
    );
    assert.ok(
      fs.existsSync(path.join(contractsDir, ...rel.split("/"))),
      `npm test lists test file "${file}" but it does not exist`,
    );
    assert.ok(
      !listed.has(rel),
      `npm test lists test file "${file}" more than once`,
    );
    listed.set(rel, file);
  }

  for (const file of testFiles) {
    const rel = `test/${file}`;
    assert.ok(
      listed.has(rel),
      `${rel} is missing from the npm test script`,
    );
  }
}

function checkCheckStepsHaveSummaries({ workflow }) {
  const jobs = workflowJobs(workflow);
  let totalCheckSteps = 0;

  for (const [jobName, steps] of Object.entries(jobs)) {
    const reports = steps.filter((step) => step.run.includes("GITHUB_STEP_SUMMARY"));
    const summaryIds = new Set();
    for (const report of reports) {
      for (const match of report.run.matchAll(/steps\.([A-Za-z0-9_]+)\.outcome/g)) {
        summaryIds.add(match[1]);
      }
    }

    const stepIds = new Set(steps.map((step) => step.id).filter(Boolean));
    for (const id of summaryIds) {
      assert.ok(
        stepIds.has(id),
        `CI job "${jobName}" summary references missing step id "${id}"`,
      );
    }

    const checkSteps = steps.filter(
      (step) =>
        !reports.includes(step) &&
        (runsCommand(step, "npm test") ||
          /(^|[\s;&|])npm run check(?=$|[\s;&|:])/.test(step.run) ||
          /\bnpm run check:/.test(step.run)),
    );
    totalCheckSteps += checkSteps.length;
    if (checkSteps.length === 0) continue;

    assert.ok(
      reports.length > 0,
      `CI job "${jobName}" has check steps but no GITHUB_STEP_SUMMARY step`,
    );
    for (const step of checkSteps) {
      assert.ok(step.id, `CI step "${step.name}" has no id`);
      assert.ok(
        summaryIds.has(step.id),
        `CI step "${step.name}" (id ${step.id}) has no summary line`,
      );
    }
  }
  assert.ok(totalCheckSteps > 0, "CI has no check or test steps");
}

function checkCiCommandsDefined({ pkg, workflow }) {
  const scripts = pkg.scripts || {};
  for (const [jobName, steps] of Object.entries(workflowJobs(workflow))) {
    for (const step of steps) {
      for (const match of step.run.matchAll(/\bnpm run\s+([A-Za-z0-9:._-]+)/g)) {
        const script = match[1];
        assert.ok(
          Object.prototype.hasOwnProperty.call(scripts, script),
          `CI step "${step.name || jobName}" runs "npm run ${script}", but package.json has no script "${script}"`,
        );
      }
      if (/\bnpm test\b/.test(step.run)) {
        assert.ok(
          Object.prototype.hasOwnProperty.call(scripts, "test"),
          `CI step "${step.name || jobName}" runs "npm test", but package.json has no test script`,
        );
      }
    }
  }
}

if (require.main === module) {
  const context = readContext(path.resolve(__dirname, ".."), path.resolve(__dirname, "../.."));

  test("every check:* script has a CI step", () => {
    checkCheckScriptsHaveSteps(context);
  });

  test("every test file under contracts/test is listed in npm test", () => {
    checkTestFilesListed(context);
  });

  test("every CI check step has a summary line", () => {
    checkCheckStepsHaveSummaries(context);
  });

  test("every CI npm command is defined in package.json", () => {
    checkCiCommandsDefined(context);
  });

  test("every CI path filter includes the guarded inputs", () => {
    checkWorkflowPathFilters(context);
  });
}

module.exports = {
  readContext,
  workflowJobs,
  workflowTriggerPaths,
  runsCommand,
  parseTestCommands,
  checkCheckScriptsHaveSteps,
  checkTestFilesListed,
  checkCheckStepsHaveSummaries,
  checkCiCommandsDefined,
  checkWorkflowPathFilters,
};
