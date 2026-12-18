// Fails if any file under contracts/ is ignored or untracked.
//
//   node check-tracked-files.cjs
//
// The root .gitignore is a whitelist, so a new file under contracts/ can be
// silently ignored and never reach a clone. This walks the directory and checks
// every file (except installed node_modules). Run it before commit or push.

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const SKIP_DIRS = new Set(['node_modules', '.git']);

function walk(dir) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      files.push(...walk(path.join(dir, entry.name)));
    } else if (entry.isFile()) {
      files.push(path.join(dir, entry.name));
    }
  }
  return files;
}

function git(repoRoot, args) {
  return execFileSync('git', ['-C', repoRoot, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function isIgnored(repoRoot, rel) {
  try {
    git(repoRoot, ['check-ignore', '--quiet', '--', rel]);
    return true;
  } catch (error) {
    if (error.status === 1) return false;
    throw error;
  }
}

function isTracked(repoRoot, rel) {
  try {
    git(repoRoot, ['ls-files', '--error-unmatch', '--', rel]);
    return true;
  } catch (error) {
    if (error.status === 1) return false;
    throw error;
  }
}

function checkTrackedFiles(contractsDir = __dirname, { log = () => {} } = {}) {
  const repoRoot = git(contractsDir, ['rev-parse', '--show-toplevel']).trim();
  const files = walk(contractsDir).sort();
  const violations = [];

  for (const file of files) {
    const rel = path.relative(repoRoot, file).split(path.sep).join('/');
    if (isIgnored(repoRoot, rel)) {
      log(`IGNORED: ${rel}`);
      violations.push({ kind: 'IGNORED', rel });
      continue;
    }
    if (!isTracked(repoRoot, rel)) {
      log(`UNTRACKED: ${rel}`);
      violations.push({ kind: 'UNTRACKED', rel });
      continue;
    }
    log(`tracked: ${rel}`);
  }
  return violations;
}

if (require.main === module) {
  const violations = checkTrackedFiles(__dirname, { log: console.log });
  if (violations.length) {
    console.log();
    console.log('FAIL: contracts files are ignored or untracked.');
    console.log('Add them to the root .gitignore whitelist and commit them.');
    process.exit(1);
  }
}

module.exports = {
  walk,
  checkTrackedFiles,
};
