#!/usr/bin/env node
// Connect to a remote host over SSH (ssh2) and run one command or open a shell.
//
// Connection values come from project secrets or the environment. No secret
// value is printed, and the script exits before connecting when a required
// value is missing.
//
// Environment variables (prefix with WIN_ or LINUX_ to target a specific server):
//   SSH_HOST                  required
//   SSH_PORT                  optional, default 22
//   SSH_USER                  required
//   SSH_PRIVATE_KEY_PATH      path to an unencrypted or passphrase-protected key
//   SSH_PRIVATE_KEY           private key text (alternative to the path)
//   SSH_PASSWORD              password (used only when no key is set)
//   SSH_KEY_PASSPHRASE        optional passphrase for SSH_PRIVATE_KEY(_PATH)
//   SSH_READY_TIMEOUT_MS      optional, default 15000
//
// You can also set WIN_SSH_HOST, WIN_SSH_USER, etc. or LINUX_SSH_HOST, LINUX_SSH_USER, etc.
// and select with --profile windows|linux.
//
// Run:
//   node scripts/ssh-connect.mjs --exec "command" [--profile windows|linux]
//   node scripts/ssh-connect.mjs --shell [--profile windows|linux]
//   node scripts/ssh-connect.mjs --exec "command" --dry-run

import { readFile } from "node:fs/promises";
import { isAbsolute, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import ssh2 from "ssh2";

const { Client } = ssh2;

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const CHAIN_DIR = resolve(SCRIPT_DIR, "..");
const REPO_ROOT = resolve(CHAIN_DIR, "..");
const DEFAULT_PORT = 22;
const DEFAULT_READY_TIMEOUT_MS = 15_000;

const PROFILES = {
  windows: "WIN_",
  linux: "LINUX_",
  default: "",
};

function usage() {
  return [
    "Connect to a remote host over SSH and run a command or open a shell.",
    "",
    "Usage:",
    "  node scripts/ssh-connect.mjs --exec COMMAND [--profile windows|linux] [--dry-run]",
    "  node scripts/ssh-connect.mjs --shell [--profile windows|linux] [--dry-run]",
    "",
    "Options:",
    "  --exec COMMAND    Run one command over SSH.",
    "  --shell           Open an interactive shell session.",
    "  --profile NAME    Use WIN_ or LINUX_ prefixed env vars (default: SSH_).",
    "  --dry-run         Validate values and print the plan without connecting.",
    "  -h, --help        Show help.",
    "",
    "Connection values come from environment variables (project secrets):",
    "  SSH_HOST, SSH_PORT, SSH_USER, SSH_PRIVATE_KEY_PATH, SSH_PRIVATE_KEY,",
    "  SSH_PASSWORD, SSH_KEY_PASSPHRASE, SSH_READY_TIMEOUT_MS",
    "  (or WIN_* / LINUX_* variants with --profile)",
    "",
  ].join("\n");
}

function fail(message) {
  throw new Error(message);
}

function parseArgs(argv) {
  const options = {
    exec: undefined,
    shell: false,
    profile: "default",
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
    } else if (arg === "--shell") {
      options.shell = true;
    } else if (arg === "--exec") {
      options.exec = valueAfter(index, arg);
      index += 1;
    } else if (arg === "--profile") {
      options.profile = valueAfter(index, arg);
      index += 1;
    } else {
      fail(`unknown option: ${arg}`);
    }
  }
  if (options.help) return options;
  if (!options.exec && !options.shell) fail("provide --exec COMMAND or --shell");
  if (options.exec && options.shell) fail("use --exec or --shell, not both");
  if (!(options.profile in PROFILES)) fail(`unknown profile: ${options.profile} (use windows, linux, or default)`);
  return options;
}

function prefixed(env, prefix, name) {
  if (prefix) {
    const prefixed = env[`${prefix}${name}`];
    if (prefixed !== undefined && prefixed.trim() !== "") return prefixed;
  }
  return env[name];
}

function requiredEnv(env, prefix, name) {
  const value = (prefixed(env, prefix, name) ?? "").trim();
  if (!value) fail(`missing required setting ${prefix}${name}`);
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

async function resolveKeyPath(rawPath) {
  const candidates = isAbsolute(rawPath)
    ? [rawPath]
    : [resolve(process.cwd(), rawPath), resolve(REPO_ROOT, rawPath), resolve(CHAIN_DIR, rawPath)];
  const seen = new Set();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    try {
      const { lstat } = await import("node:fs/promises");
      const stats = await lstat(candidate);
      if (stats.isFile()) return candidate;
    } catch (error) {
      if (error.code !== "ENOENT") fail("cannot read SSH_PRIVATE_KEY_PATH");
    }
  }
  fail("SSH_PRIVATE_KEY_PATH does not point to a readable file");
}

async function loadAuth(env, prefix) {
  const passphraseValue = prefixed(env, prefix, "SSH_KEY_PASSPHRASE");
  const passphrase = passphraseValue && passphraseValue.length > 0 ? passphraseValue : undefined;

  const inlineKey = (prefixed(env, prefix, "SSH_PRIVATE_KEY") ?? "").trim();
  if (inlineKey) {
    const privateKey = normalizeKeyText(inlineKey);
    return {
      method: "private key (SSH_PRIVATE_KEY)",
      privateKey,
      ...(passphrase === undefined ? {} : { passphrase }),
    };
  }

  const keyPath = (prefixed(env, prefix, "SSH_PRIVATE_KEY_PATH") ?? "").trim();
  if (keyPath) {
    const path = await resolveKeyPath(keyPath);
    let privateKey;
    try {
      privateKey = await readFile(path);
    } catch {
      fail("cannot read SSH_PRIVATE_KEY_PATH");
    }
    return {
      method: "private key (SSH_PRIVATE_KEY_PATH)",
      privateKey,
      ...(passphrase === undefined ? {} : { passphrase }),
    };
  }

  const password = prefixed(env, prefix, "SSH_PASSWORD");
  if (typeof password === "string" && password.length > 0) {
    return { method: "password (SSH_PASSWORD)", password };
  }

  fail("missing SSH login secret: set SSH_PRIVATE_KEY_PATH, SSH_PRIVATE_KEY, or SSH_PASSWORD");
}

async function loadConnection(env, prefix) {
  const host = requiredEnv(env, prefix, "SSH_HOST");
  const username = requiredEnv(env, prefix, "SSH_USER");
  const port = parsePort(prefixed(env, prefix, "SSH_PORT"));
  const readyTimeout = parseReadyTimeout(prefixed(env, prefix, "SSH_READY_TIMEOUT_MS"));
  const auth = await loadAuth(env, prefix);
  return { host, port, username, readyTimeout, auth };
}

function connectSsh(config) {
  return new Promise((resolveConnection, rejectConnection) => {
    const conn = new Client();
    let settled = false;
    const failConnection = (error) => {
      if (settled) return;
      settled = true;
      try { conn.end(); } catch {}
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
    const finish = () => { if (done) return; done = true; resolveClose(); };
    conn.once("close", finish);
    try { conn.end(); } catch { finish(); }
    const timer = setTimeout(finish, 2000);
    if (typeof timer.unref === "function") timer.unref();
  });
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

function openShell(conn) {
  return new Promise((resolveShell, rejectShell) => {
    conn.shell((error, stream) => {
      if (error) return rejectShell(new Error(`shell did not start: ${error.message}`));
      process.stdin.pipe(stream);
      stream.pipe(process.stdout);
      stream.stderr.pipe(process.stderr);
      stream.on("close", () => {
        process.stdin.unpipe(stream);
        resolveShell();
      });
    });
  });
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(usage());
    return;
  }

  const prefix = PROFILES[options.profile];
  const config = await loadConnection(process.env, prefix);
  const target = `${config.username}@${config.host}:${config.port}`;

  if (options.dryRun) {
    console.log(`target   ${target}`);
    console.log(`login    ${config.auth.method}`);
    if (options.exec) console.log(`exec     ${options.exec}`);
    if (options.shell) console.log("shell    interactive");
    console.log("dry run  no connection made");
    return;
  }

  let conn;
  try {
    conn = await connectSsh(config);
    console.log(`connected to ${target}`);
    if (options.exec) {
      console.log("running remote command");
      await runRemoteCommand(conn, options.exec);
    }
    if (options.shell) {
      console.log("opening interactive shell (Ctrl+D to exit)");
      await openShell(conn);
    }
    console.log("done");
  } finally {
    if (conn) await closeSsh(conn);
  }
}

main().catch((error) => {
  console.error(`ssh-connect: ${error.message}`);
  process.exitCode = 1;
});
