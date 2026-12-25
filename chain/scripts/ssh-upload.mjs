#!/usr/bin/env node
// Upload local files to a remote host with ssh2 SFTP, then optionally run one
// command over SSH.
//
// Connection values come from project secrets or the environment. No secret
// value is printed, and the script exits before connecting when a required
// value is missing.
//
// Environment variables:
//   SSH_HOST                  required
//   SSH_PORT                  optional, default 22
//   SSH_USER                  required
//   SSH_PRIVATE_KEY_PATH      path to an unencrypted or passphrase-protected key
//   SSH_PRIVATE_KEY           private key text (alternative to the path)
//   SSH_PASSWORD              password (used only when no key is set)
//   SSH_KEY_PASSPHRASE        optional passphrase for SSH_PRIVATE_KEY(_PATH)
//   SSH_READY_TIMEOUT_MS      optional, default 15000
//
// Run:
//   node scripts/ssh-upload.mjs --local <file-or-dir> --remote <path> [--exec <command>] [--dry-run]
//   node scripts/ssh-upload.mjs --exec <command> [--dry-run]

import { lstat, readFile, readdir } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ssh2 from "ssh2";

const { Client, utils } = ssh2;

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const CHAIN_DIR = resolve(SCRIPT_DIR, "..");
const REPO_ROOT = resolve(CHAIN_DIR, "..");
const DEFAULT_PORT = 22;
const DEFAULT_READY_TIMEOUT_MS = 15_000;

function usage() {
  return [
    "Upload a local file or directory to a remote host over SFTP, then optionally run one command.",
    "",
    "Usage:",
    "  node scripts/ssh-upload.mjs --local <file-or-dir> --remote <path> [--exec <command>] [--dry-run]",
    "  node scripts/ssh-upload.mjs --exec <command> [--dry-run]",
    "",
    "Options:",
    "  --local PATH     Local file or directory. A directory's contents are uploaded into --remote.",
    "  --remote PATH    Remote file path for one file, or remote directory for a local directory.",
    "  --exec COMMAND   Run one command over SSH after the upload.",
    "  --dry-run        Validate values and print the plan without connecting.",
    "  -h, --help       Show this help.",
    "",
    "Connection values come from environment variables (project secrets):",
    "  SSH_HOST, SSH_PORT, SSH_USER, SSH_PRIVATE_KEY_PATH, SSH_PRIVATE_KEY,",
    "  SSH_PASSWORD, SSH_KEY_PASSPHRASE, SSH_READY_TIMEOUT_MS",
    "",
  ].join("\n");
}

function fail(message) {
  throw new Error(message);
}

function parseArgs(argv) {
  const options = {
    local: undefined,
    remote: undefined,
    exec: undefined,
    dryRun: false,
    help: false,
  };

  const valueAfter = (index, flag) => {
    const value = argv[index + 1];
    if (value === undefined || value === "") fail(`${flag} needs a value`);
    return value;
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "-h" || arg === "--help") {
      options.help = true;
    } else if (arg === "--dry-run") {
      options.dryRun = true;
    } else if (arg === "--local") {
      options.local = valueAfter(index, arg);
      index += 1;
    } else if (arg === "--remote") {
      options.remote = valueAfter(index, arg);
      index += 1;
    } else if (arg === "--exec") {
      options.exec = valueAfter(index, arg);
      index += 1;
    } else {
      fail(`unknown option: ${arg}`);
    }
  }

  if (options.help) return options;
  if (options.local && !options.remote) fail("--local needs --remote");
  if (!options.local && options.remote) fail("--remote needs --local");
  if (!options.local && !options.exec) fail("provide --local with --remote, --exec, or both");
  return options;
}

function requiredEnv(env, name) {
  const value = (env[name] ?? "").trim();
  if (!value) fail(`missing required setting ${name}`);
  return value;
}

function parsePort(raw) {
  const value = (raw ?? "").trim();
  if (!value) return DEFAULT_PORT;
  if (!/^\d+$/.test(value)) fail("SSH_PORT must be an integer between 1 and 65535");
  const port = Number(value);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    fail("SSH_PORT must be an integer between 1 and 65535");
  }
  return port;
}

function parseReadyTimeout(raw) {
  const value = (raw ?? "").trim();
  if (!value) return DEFAULT_READY_TIMEOUT_MS;
  if (!/^\d+$/.test(value)) fail("SSH_READY_TIMEOUT_MS must be a positive integer");
  const timeout = Number(value);
  if (!Number.isSafeInteger(timeout) || timeout < 1) {
    fail("SSH_READY_TIMEOUT_MS must be a positive integer");
  }
  return timeout;
}

function normalizeKeyText(value) {
  const trimmed = value.trim();
  const withNewlines = trimmed.includes("\n") ? trimmed : trimmed.replace(/\\n/g, "\n");
  return withNewlines.endsWith("\n") ? withNewlines : `${withNewlines}\n`;
}

function validatePrivateKey(privateKey, passphrase) {
  const parsed = utils.parseKey(privateKey, passphrase);
  if (parsed instanceof Error) {
    fail("SSH private key is not valid; check the key and SSH_KEY_PASSPHRASE");
  }
}

async function resolveKeyPath(rawPath) {
  const candidates = isAbsolute(rawPath)
    ? [rawPath]
    : [resolve(process.cwd(), rawPath), resolve(REPO_ROOT, rawPath), resolve(CHAIN_DIR, rawPath)];
  const seen = new Set();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    try {
      const stats = await lstat(candidate);
      if (stats.isFile()) return candidate;
    } catch (error) {
      if (error.code !== "ENOENT") fail("cannot read SSH_PRIVATE_KEY_PATH");
    }
  }
  fail("SSH_PRIVATE_KEY_PATH does not point to a readable file");
}

async function loadAuth(env) {
  const passphraseValue = env.SSH_KEY_PASSPHRASE;
  const passphrase = passphraseValue && passphraseValue.length > 0 ? passphraseValue : undefined;

  const inlineKey = (env.SSH_PRIVATE_KEY ?? "").trim();
  if (inlineKey) {
    const privateKey = normalizeKeyText(inlineKey);
    validatePrivateKey(privateKey, passphrase);
    return {
      method: "private key (SSH_PRIVATE_KEY)",
      privateKey,
      ...(passphrase === undefined ? {} : { passphrase }),
    };
  }

  const keyPath = (env.SSH_PRIVATE_KEY_PATH ?? "").trim();
  if (keyPath) {
    const path = await resolveKeyPath(keyPath);
    let privateKey;
    try {
      privateKey = await readFile(path);
    } catch {
      fail("cannot read SSH_PRIVATE_KEY_PATH");
    }
    validatePrivateKey(privateKey, passphrase);
    return {
      method: "private key (SSH_PRIVATE_KEY_PATH)",
      privateKey,
      ...(passphrase === undefined ? {} : { passphrase }),
    };
  }

  const password = env.SSH_PASSWORD;
  if (typeof password === "string" && password.length > 0) {
    return { method: "password (SSH_PASSWORD)", password };
  }

  fail("missing SSH login secret: set SSH_PRIVATE_KEY_PATH, SSH_PRIVATE_KEY, or SSH_PASSWORD");
}

async function loadConnection(env) {
  const host = requiredEnv(env, "SSH_HOST");
  const username = requiredEnv(env, "SSH_USER");
  const port = parsePort(env.SSH_PORT);
  const readyTimeout = parseReadyTimeout(env.SSH_READY_TIMEOUT_MS);
  const auth = await loadAuth(env);
  return { host, port, username, readyTimeout, auth };
}

async function collectUploads(localPath) {
  const root = resolve(localPath);
  let rootStats;
  try {
    rootStats = await lstat(root);
  } catch {
    fail(`local path not found: ${localPath}`);
  }
  if (rootStats.isSymbolicLink()) fail(`local symlinks are not supported: ${localPath}`);

  if (rootStats.isFile()) {
    return {
      kind: "file",
      root,
      directories: [],
      files: [
        {
          localPath: root,
          remoteRelative: basename(root),
          size: rootStats.size,
          mode: rootStats.mode & 0o777,
        },
      ],
    };
  }
  if (!rootStats.isDirectory()) {
    fail(`local path must be a regular file or directory: ${localPath}`);
  }

  const directories = [];
  const files = [];
  async function walk(directory, relativeDirectory) {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const local = join(directory, entry.name);
      const stats = await lstat(local);
      const remoteRelative = relativeDirectory
        ? posix.join(relativeDirectory, entry.name)
        : entry.name;
      if (stats.isSymbolicLink()) fail(`local symlinks are not supported: ${local}`);
      if (stats.isDirectory()) {
        directories.push({
          localPath: local,
          remoteRelative,
          mode: stats.mode & 0o777,
        });
        await walk(local, remoteRelative);
      } else if (stats.isFile()) {
        files.push({
          localPath: local,
          remoteRelative,
          size: stats.size,
          mode: stats.mode & 0o777,
        });
      } else {
        fail(`unsupported local file type: ${local}`);
      }
    }
  }
  await walk(root, "");

  return { kind: "directory", root, directories, files };
}

function normalizeRemotePath(raw) {
  const value = raw.trim();
  if (!value) fail("remote path is empty");
  if (/[\0\r\n]/.test(value)) fail("remote path must be one line");
  const normalized = posix.normalize(value.replace(/\\/g, "/"));
  if (normalized.length > 1) return normalized.replace(/\/+$/, "");
  return normalized;
}

function remoteFilePath(remoteRaw, localRoot) {
  const remote = normalizeRemotePath(remoteRaw);
  return remoteRaw.trim().endsWith("/") ? posix.join(remote, basename(localRoot)) : remote;
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let value = bytes / 1024;
  let unit = units[0];
  for (let index = 1; index < units.length && value >= 1024; index += 1) {
    value /= 1024;
    unit = units[index];
  }
  return `${value.toFixed(value >= 10 ? 1 : 2)} ${unit}`;
}

function connectSsh(config) {
  return new Promise((resolveConnection, rejectConnection) => {
    const conn = new Client();
    let settled = false;
    const failConnection = (error) => {
      if (settled) return;
      settled = true;
      try {
        conn.end();
      } catch {
        // The socket is already gone.
      }
      rejectConnection(new Error(`SSH connection failed: ${error.message}`));
    };

    conn.once("ready", () => {
      if (settled) return;
      settled = true;
      resolveConnection(conn);
    });
    conn.on("error", failConnection);

    if (config.auth.password !== undefined) {
      const password = config.auth.password;
      conn.on("keyboard-interactive", (_name, _instructions, _lang, prompts, finish) => {
        finish(prompts.map(() => password));
      });
    }

    const connectOptions = {
      host: config.host,
      port: config.port,
      username: config.username,
      readyTimeout: config.readyTimeout,
    };
    if (config.auth.privateKey !== undefined) {
      connectOptions.privateKey = config.auth.privateKey;
      if (config.auth.passphrase !== undefined) connectOptions.passphrase = config.auth.passphrase;
    } else {
      connectOptions.password = config.auth.password;
      connectOptions.tryKeyboard = true;
    }
    conn.connect(connectOptions);
  });
}

async function closeSsh(conn) {
  await new Promise((resolveClose) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolveClose();
    };
    conn.once("close", finish);
    try {
      conn.end();
    } catch {
      finish();
    }
    const timer = setTimeout(finish, 2000);
    if (typeof timer.unref === "function") timer.unref();
  });
}

function openSftp(conn) {
  return new Promise((resolveSftp, rejectSftp) => {
    conn.sftp((error, sftp) => {
      if (error) rejectSftp(new Error(`SFTP session failed: ${error.message}`));
      else resolveSftp(sftp);
    });
  });
}

function sftpStat(sftp, remotePath) {
  return new Promise((resolveStat, rejectStat) => {
    sftp.stat(remotePath, (error, stats) => {
      if (!error) return resolveStat(stats);
      if (error.code === 2) return resolveStat(null);
      rejectStat(new Error(`cannot check remote path ${remotePath}: ${error.message}`));
    });
  });
}

function sftpMkdir(sftp, remotePath, mode) {
  return new Promise((resolveMkdir, rejectMkdir) => {
    sftp.mkdir(remotePath, { mode }, (error) => {
      if (error) rejectMkdir(error);
      else resolveMkdir();
    });
  });
}

async function ensureRemoteDir(sftp, remoteDirectory) {
  if (remoteDirectory === "" || remoteDirectory === "." || remoteDirectory === "/") return;
  const absolute = remoteDirectory.startsWith("/");
  const parts = remoteDirectory.split("/").filter(Boolean);
  let current = absolute ? "/" : "";
  for (const part of parts) {
    current = current === "" ? part : current === "/" ? `/${part}` : `${current}/${part}`;
    const existing = await sftpStat(sftp, current);
    if (existing) {
      if (!existing.isDirectory()) fail(`remote path is not a directory: ${current}`);
      continue;
    }
    try {
      await sftpMkdir(sftp, current, 0o755);
    } catch (error) {
      const again = await sftpStat(sftp, current);
      if (again && again.isDirectory()) continue;
      fail(`cannot create remote directory ${current}: ${error.message}`);
    }
  }
}

function sftpFastPut(sftp, localPath, remotePath, mode) {
  return new Promise((resolvePut, rejectPut) => {
    sftp.fastPut(localPath, remotePath, { mode }, (error) => {
      if (error) rejectPut(error);
      else resolvePut();
    });
  });
}

async function uploadPlan(sftp, plan, remoteDirectory, remoteFile) {
  if (plan.kind === "file") {
    const target = remoteFile;
    const parent = posix.dirname(target);
    await ensureRemoteDir(sftp, parent);
    const file = plan.files[0];
    try {
      await sftpFastPut(sftp, file.localPath, target, file.mode);
    } catch (error) {
      fail(`upload failed for ${file.localPath}: ${error.message}`);
    }
    return { files: 1, directories: 0, target };
  }

  const root = remoteDirectory;
  await ensureRemoteDir(sftp, root);
  for (const directory of plan.directories) {
    await ensureRemoteDir(sftp, posix.join(root, directory.remoteRelative));
  }
  for (const file of plan.files) {
    const target = posix.join(root, file.remoteRelative);
    try {
      await sftpFastPut(sftp, file.localPath, target, file.mode);
    } catch (error) {
      fail(`upload failed for ${file.localPath}: ${error.message}`);
    }
  }
  return { files: plan.files.length, directories: plan.directories.length, target: root };
}

function runRemoteCommand(conn, command) {
  return new Promise((resolveCommand, rejectCommand) => {
    conn.exec(command, (error, stream) => {
      if (error) return rejectCommand(new Error(`remote command did not start: ${error.message}`));
      stream
        .on("close", (code, signal) => {
          if (code === 0) resolveCommand();
          else if (signal) rejectCommand(new Error(`remote command ended on signal ${signal}`));
          else rejectCommand(new Error(`remote command exited with code ${code}`));
        })
        .on("data", (data) => process.stdout.write(data))
        .stderr.on("data", (data) => process.stderr.write(data));
    });
  });
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(usage());
    return;
  }

  const config = await loadConnection(process.env);
  const plan = options.local ? await collectUploads(options.local) : null;
  const remoteDirectory =
    plan && plan.kind === "directory" ? normalizeRemotePath(options.remote) : null;
  const remoteFile =
    plan && plan.kind === "file" ? remoteFilePath(options.remote, plan.root) : null;
  const totalFiles = plan ? plan.files.length : 0;
  const totalDirectories = plan ? plan.directories.length : 0;
  const totalBytes = plan ? plan.files.reduce((sum, file) => sum + file.size, 0) : 0;
  const fileWord = totalFiles === 1 ? "file" : "files";
  const directoryWord = totalDirectories === 1 ? "directory" : "directories";
  const target = `${config.username}@${config.host}:${config.port}`;

  if (options.dryRun) {
    console.log(`target   ${target}`);
    console.log(`login    ${config.auth.method}`);
    if (plan) {
      const destination =
        plan.kind === "directory"
          ? `${remoteDirectory} (${totalDirectories} ${directoryWord})`
          : remoteFile;
      console.log(
        `upload   ${totalFiles} ${fileWord}, ${formatBytes(totalBytes)} -> ${destination}`,
      );
    }
    if (options.exec) console.log("exec     yes (1 command)");
    console.log("dry run  no connection made");
    return;
  }

  let conn;
  try {
    conn = await connectSsh(config);
    console.log(`connected to ${target}`);
    if (plan) {
      const sftp = await openSftp(conn);
      const result = await uploadPlan(sftp, plan, remoteDirectory, remoteFile);
      console.log(
        `uploaded ${result.files} ${fileWord} (${formatBytes(totalBytes)}) to ${result.target}`,
      );
    }
    if (options.exec) {
      console.log("running remote command");
      await runRemoteCommand(conn, options.exec);
    }
    console.log("done");
  } finally {
    if (conn) await closeSsh(conn);
  }
}

main().catch((error) => {
  console.error(`ssh-upload: ${error.message}`);
  process.exitCode = 1;
});
