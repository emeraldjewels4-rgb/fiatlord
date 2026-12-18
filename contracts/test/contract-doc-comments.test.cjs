// Guard for contract doc comments and hard-coded build hashes.
//
// Every contract declaration in contracts/*.sol must have a doc comment that
// names <Contract>.build.json as its build record. Contract sources must not
// contain a 64-character hex hash, except entries on the allowlist that are
// signature constants, not build hashes.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const CONTRACTS_DIR = path.resolve(__dirname, "..");

// Lowercase 64-hex literals that are allowed because they are not build hashes.
const ALLOWED_HASHES = new Map([
  [
    "NightOwlBridge.sol",
    new Map([
      [
        "0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0",
        "SECP256K1N_HALF, the secp256k1 curve order half, not a build hash",
      ],
    ]),
  ],
]);

function contractFiles() {
  return fs
    .readdirSync(CONTRACTS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".sol"))
    .map((entry) => entry.name)
    .sort();
}

function contractDeclarations(source) {
  const lines = source.split(/\r?\n/);
  const declarations = [];
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^\s*contract\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(lines[index]);
    if (!match) continue;
    declarations.push({ name: match[1], line: index + 1 });
  }
  return declarations;
}

function docCommentText(source) {
  const docLines = [];
  let inBlock = false;
  for (const line of source.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("/**")) {
      docLines.push(trimmed);
      inBlock = !trimmed.includes("*/");
    } else if (inBlock) {
      docLines.push(trimmed);
      if (trimmed.includes("*/")) inBlock = false;
    } else if (trimmed.startsWith("///")) {
      docLines.push(trimmed);
    }
  }
  return docLines.join("\n");
}

test("every contract doc comment names its .build.json record", () => {
  const files = contractFiles();
  assert.ok(files.length > 0, "contracts/ has no .sol files");

  for (const file of files) {
    const source = fs.readFileSync(path.join(CONTRACTS_DIR, file), "utf8");
    const declarations = contractDeclarations(source);
    assert.ok(declarations.length > 0, `${file} has no contract declaration`);
    const docs = docCommentText(source);

    for (const declaration of declarations) {
      const recordName = `${declaration.name}.build.json`;
      assert.ok(
        docs.includes(recordName),
        `${file}:${declaration.line}: contract doc comment must name ${recordName}`,
      );
      assert.ok(
        fs.existsSync(path.join(CONTRACTS_DIR, recordName)),
        `${file}:${declaration.line}: missing ${recordName}`,
      );
    }
  }
});

test("contract sources have no hard-coded 64-character hashes", () => {
  const seenAllowed = new Set();
  const failures = [];

  for (const file of contractFiles()) {
    const source = fs.readFileSync(path.join(CONTRACTS_DIR, file), "utf8");
    const lines = source.split(/\r?\n/);
    const allowed = ALLOWED_HASHES.get(file);

    for (let index = 0; index < lines.length; index += 1) {
      const matches = lines[index].match(/\b(?:0x)?[0-9a-fA-F]{64}\b/g) || [];
      for (const literal of matches) {
        const normalized = literal.toLowerCase();
        if (allowed && allowed.has(normalized)) {
          seenAllowed.add(`${file}:${normalized}`);
        } else {
          failures.push(`${file}:${index + 1}: hard-coded 64-character hash ${literal}`);
        }
      }
    }
  }

  assert.deepEqual(
    failures,
    [],
    `hard-coded 64-character hashes found:\n${failures.join("\n")}`,
  );

  for (const [file, allowed] of ALLOWED_HASHES) {
    for (const literal of allowed.keys()) {
      assert.ok(
        seenAllowed.has(`${file}:${literal}`),
        `allowlist entry ${file}:${literal} is not present in the source; remove it`,
      );
    }
  }
});
