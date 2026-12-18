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

const REPO_ROOT = execFileSync('git', ['rev-parse', '--show-toplevel'], {
  cwd: __dirname,
  encoding: 'utf8',
}).trim();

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

function git(args) {
  return execFileSync('git', ['-C', REPO_ROOT, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function isIgnored(rel) {
  try {
    git(['check-ignore', '--quiet', '--', rel]);
    return true;
  } catch (error) {
    if (error.status === 1) return false;
    throw error;
  }
}

function isTracked(rel) {
  try {
    git(['ls-files', '--error-unmatch', '--', rel]);
    return true;
  } catch (error) {
    if (error.status === 1) return false;
    throw error;
  }
}

const files = walk(__dirname).sort();
let missing = 0;

for (const file of files) {
  const rel = path.relative(REPO_ROOT, file).split(path.sep).join('/');
  if (isIgnored(rel)) {
    console.log(`IGNORED: ${rel}`);
    missing = 1;
    continue;
  }
  if (!isTracked(rel)) {
    console.log(`UNTRACKED: ${rel}`);
    missing = 1;
    continue;
  }
  console.log(`tracked: ${rel}`);
}

if (missing) {
  console.log();
  console.log('FAIL: contracts files are ignored or untracked.');
  console.log('Add them to the root .gitignore whitelist and commit them.');
  process.exit(1);
}
