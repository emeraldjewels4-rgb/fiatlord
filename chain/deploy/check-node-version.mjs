#!/usr/bin/env node
/**
 * Check the release version of running Loveriver Entangle nodes.
 *
 * An HTTP target reads GET /api/status directly. An SSH target runs curl on
 * that host against the loopback API, then reads the JSON here.
 *
 * Usage:
 *   node chain/deploy/check-node-version.mjs [options] <target>...
 *
 * Targets:
 *   http://127.0.0.1:8545                 Local node, or a forwarded API
 *   ssh://deploy@miner-1.example          SSH host, loopback API port 8545
 *   ssh://deploy@rpc-1.example:2222       SSH host on a custom SSH port
 *   deploy@miner-2.example                Same as ssh://deploy@miner-2.example
 *
 * Options:
 *   --expected-version VER   Version that must run (default: 0.3.0)
 *   --remote-url URL         API URL used on SSH targets (default: http://127.0.0.1:8545)
 *   --timeout-ms MS          Request timeout (default: 10000)
 *   --chain-id ID            Chain id that must answer (default: loveriver-entangle-1)
 *   --genesis HASH           Genesis hash that must answer (default: shipped config)
 *   -h, --help               Show this help
 *
 * Exits 0 only when every target answers with the expected version, chain id
 * and genesis hash. Exits 1 when any target is old, wrong or unreachable.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const DEFAULTS = {
  expectedVersion: "0.3.0",
  remoteUrl: "http://127.0.0.1:8545",
  timeoutMs: 10000,
  chainId: "loveriver-entangle-1",
  genesisHash: "00000068fa191006eb7d83d2c3076bb74d261958737a1f6bb73a4e6b352ebb4a",
  forkHeight: 172800,
};

function usage() {
  const lines = [
    "Check the release version of running Loveriver Entangle nodes.",
    "",
    "Usage: node chain/deploy/check-node-version.mjs [options] <target>...",
    "",
    "Targets:",
    "  http://127.0.0.1:8545              Local node, or a forwarded API",
    "  ssh://deploy@host                  SSH host, loopback API port 8545",
    "  ssh://deploy@host:2222             SSH host on a custom SSH port",
    "  deploy@host                        Same as ssh://deploy@host",
    "",
    "Options:",
    `  --expected-version VER   Version that must run (default: ${DEFAULTS.expectedVersion})`,
    `  --remote-url URL         API URL on SSH targets (default: ${DEFAULTS.remoteUrl})`,
    `  --timeout-ms MS          Request timeout (default: ${DEFAULTS.timeoutMs})`,
    `  --chain-id ID            Chain id that must answer (default: ${DEFAULTS.chainId})`,
    "  --genesis HASH           Genesis hash that must answer",
    "  -h, --help               Show this help",
  ];
  process.stdout.write(`${lines.join("\n")}\n`);
}

function parseArgs(argv) {
  const options = { ...DEFAULTS };
  const targets = [];

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "-h" || arg === "--help") return { help: true };
    if (arg.startsWith("--")) {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error(`${arg} needs a value`);
      }
      index += 1;
      switch (arg) {
        case "--expected-version":
          options.expectedVersion = value;
          break;
        case "--remote-url":
          options.remoteUrl = value;
          break;
        case "--timeout-ms": {
          const parsed = Number(value);
          if (!Number.isInteger(parsed) || parsed < 500) {
            throw new Error("--timeout-ms must be an integer of at least 500");
          }
          options.timeoutMs = parsed;
          break;
        }
        case "--chain-id":
          options.chainId = value;
          break;
        case "--genesis":
          options.genesisHash = value;
          break;
        default:
          throw new Error(`unknown option: ${arg}`);
      }
      continue;
    }
    targets.push(arg);
  }

  const remote = new URL(options.remoteUrl);
  if (remote.protocol !== "http:" && remote.protocol !== "https:") {
    throw new Error("--remote-url must start with http:// or https://");
  }
  if (!/^https?:\/\/[A-Za-z0-9._~:/\[\]-]+$/.test(options.remoteUrl)) {
    throw new Error("--remote-url has characters that are not safe for a remote shell");
  }
  if (options.expectedVersion.length === 0) {
    throw new Error("--expected-version must not be empty");
  }
  if (targets.length === 0) {
    throw new Error("give at least one HTTP or SSH target");
  }
  return { options, targets };
}

function apiUrl(base) {
  return `${base.replace(/\/+$/, "")}/api/status`;
}

async function fetchHttp(target, timeoutMs) {
  const response = await fetch(apiUrl(target), {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = await response.text();
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}: ${body.slice(0, 160)}`);
  }
  return JSON.parse(body);
}

function doubleQuote(value) {
  return `"${value}"`;
}

function parseSshTarget(target) {
  if (target.startsWith("ssh://")) {
    const url = new URL(target);
    if (url.protocol !== "ssh:" || url.hostname.length === 0) {
      throw new Error("invalid ssh target");
    }
    const host = url.hostname.includes(":")
      ? `[${url.hostname}]`
      : url.hostname;
    const user = url.username ? `${decodeURIComponent(url.username)}@` : "";
    const port = url.port ? Number(url.port) : null;
    if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65535)) {
      throw new Error("invalid SSH port");
    }
    return { destination: `${user}${host}`, port };
  }
  if (target.includes("/") || target.startsWith("-")) {
    throw new Error("target must be an http(s) URL or an SSH host");
  }
  return { destination: target, port: null };
}

async function fetchSsh(target, options) {
  const { destination, port } = parseSshTarget(target);
  const timeoutSeconds = Math.max(1, Math.ceil(options.timeoutMs / 1000));
  const args = [
    "-o",
    "BatchMode=yes",
    "-o",
    `ConnectTimeout=${timeoutSeconds}`,
  ];
  if (port !== null) args.push("-p", String(port));
  const remoteCommand =
    `curl -fsS --max-time ${timeoutSeconds} ${doubleQuote(apiUrl(options.remoteUrl))}`;
  args.push(destination, remoteCommand);

  const { stdout } = await execFileAsync("ssh", args, {
    timeout: options.timeoutMs + 5000,
    maxBuffer: 1024 * 1024,
    encoding: "utf8",
  });
  return JSON.parse(stdout);
}

function describe(status, options) {
  if (typeof status !== "object" || status === null || Array.isArray(status)) {
    return ["response is not a JSON object"];
  }
  const problems = [];
  if (status.version !== options.expectedVersion) {
    const got = status.version === undefined ? "missing" : JSON.stringify(status.version);
    problems.push(`version ${got}, expected ${JSON.stringify(options.expectedVersion)}`);
  }
  if (status.chainId !== options.chainId) {
    problems.push(`chainId ${JSON.stringify(status.chainId)}, expected ${JSON.stringify(options.chainId)}`);
  }
  if (status.genesisHash !== options.genesisHash) {
    problems.push("genesis hash does not match");
  }
  if (!Number.isInteger(status.height) || status.height < 0) {
    problems.push("height is not a block height");
  }
  return problems;
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`error: ${error.message}\n`);
    process.stderr.write("Run with --help for usage.\n");
    return 2;
  }
  if (parsed.help) {
    usage();
    return 0;
  }

  const { options, targets } = parsed;
  let failed = 0;

  for (const target of targets) {
    let status;
    try {
      if (target.startsWith("http://") || target.startsWith("https://")) {
        status = await fetchHttp(target, options.timeoutMs);
      } else {
        status = await fetchSsh(target, options);
      }
    } catch (error) {
      failed += 1;
      const reason = error instanceof Error ? error.message.split("\n")[0] : String(error);
      process.stdout.write(`FAIL  ${target}  unreachable: ${reason}\n`);
      continue;
    }

    const problems = describe(status, options);
    if (problems.length > 0) {
      failed += 1;
      process.stdout.write(`FAIL  ${target}  ${problems.join("; ")}\n`);
      continue;
    }

    const blocksLeft = options.forkHeight - status.height;
    const forkNote =
      blocksLeft > 0
        ? `blocks_to_fork=${blocksLeft}`
        : `fork_height_reached=${options.forkHeight}`;
    process.stdout.write(
      `PASS  ${target}  version=${status.version}  height=${status.height}  ${forkNote}\n`,
    );
  }

  const passed = targets.length - failed;
  process.stdout.write(`\n${passed}/${targets.length} node(s) run version ${options.expectedVersion}.\n`);
  return failed === 0 ? 0 : 1;
}

process.exitCode = await main();
