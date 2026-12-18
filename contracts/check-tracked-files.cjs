// Fails if any file under the guarded whitelist directories is ignored or
// untracked.
//
//   node check-tracked-files.cjs
//
// The root .gitignore is a whitelist, so a new source file can be silently
// ignored and never reach a clone. This walks contracts/, build/web/, fusion/,
// chain/ and database/ and fails on ignored or untracked files, except known
// local-only paths that the ignore files exclude on purpose. Run it before
// commit or push.

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const GUARDED_DIRS = ['contracts', 'build/web', 'fusion', 'chain', 'database'];

const SKIP_DIR_NAMES = new Set(['node_modules', '.git', '__pycache__']);
const SKIP_DIR_PATTERNS = [
  /^fusion\/native\/managed\/[^/]+\/(bin|obj)$/,
  /^chain\/(data|keys|fee-wallets|deploy\/keys)$/,
  /^database\/(?:.+\/)?dist$/,
];
const SKIP_FILE_PATTERNS = [
  /\.pyc$/,
  /^chain\/\.env$/,
  /^chain\/[^/]+\.log$/,
  /^database\/deploy\/secrets\.env$/,
];

function toPosix(rel) {
  return rel.split(path.sep).join('/');
}

function walk(dir, repoRoot = dir, files = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = toPosix(path.relative(repoRoot, full));
    if (entry.isDirectory()) {
      if (SKIP_DIR_NAMES.has(entry.name)) continue;
      if (SKIP_DIR_PATTERNS.some((pattern) => pattern.test(rel))) continue;
      walk(full, repoRoot, files);
    } else if (entry.isFile()) {
      if (SKIP_FILE_PATTERNS.some((pattern) => pattern.test(rel))) continue;
      files.push(full);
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

function checkTrackedFiles(repoRoot, { log = () => {}, dirs = GUARDED_DIRS } = {}) {
  const root = git(repoRoot, ['rev-parse', '--show-toplevel']).trim();
  const files = [];
  for (const dir of dirs) {
    const full = path.join(root, ...dir.split('/'));
    if (fs.existsSync(full) && fs.statSync(full).isDirectory()) {
      files.push(...walk(full, root));
    }
  }
  files.sort();
  const violations = [];

  for (const file of files) {
    const rel = toPosix(path.relative(root, file));
    if (isIgnored(root, rel)) {
      log(`IGNORED: ${rel}`);
      violations.push({ kind: 'IGNORED', rel });
      continue;
    }
    if (!isTracked(root, rel)) {
      log(`UNTRACKED: ${rel}`);
      violations.push({ kind: 'UNTRACKED', rel });
      continue;
    }
    log(`tracked: ${rel}`);
  }
  return violations;
}

function findRepoRoot(dir = __dirname) {
  return execFileSync('git', ['rev-parse', '--show-toplevel'], {
    cwd: dir,
    encoding: 'utf8',
  }).trim();
}

if (require.main === module) {
  const violations = checkTrackedFiles(findRepoRoot(), { log: console.log });
  if (violations.length) {
    console.log();
    console.log('FAIL: guarded files are ignored or untracked.');
    console.log('Add them to the root .gitignore whitelist and commit them.');
    process.exit(1);
  }
}

module.exports = {
  GUARDED_DIRS,
  walk,
  checkTrackedFiles,
  findRepoRoot,
};
