#!/usr/bin/env node
// Restore the newest chain backup into a temporary directory, start a temporary
// follower node on free loopback ports, and prove it reaches the seed tip with
// the same chain ID, genesis, head, supply and account balances.
//
// Usage:
//   node chain/scripts/recovery-drill.mjs --chain ember|tide [options]
//
// Options:
//   --chain NAME            ember or tide (required)
//   --archive FILE          explicit backup archive (plain .tar.gz or encrypted .bak)
//   --latest                use the newest archive (default when --archive is absent)
//   --backup-dir DIR        local archive dir (default /var/backups/loveriver-<chain>)
//   --offsite-dir DIR       encrypted offsite archive dir for --latest or --archive
//   --config FILE           chain config (default /opt/loveriver-<chain>/chain/<chain>.config.json)
//   --seed URL              seed API URL (default http://127.0.0.1:8555 or 8565)
//   --seed-peer HOST:PORT   seed P2P address (default <seed-host>:20110 or 20120)
//   --timeout-seconds N     maximum seconds to wait for catch-up (default 120)
//   --state-dir DIR         where the drill result/marker is written (default /var/lib/loveriver-<chain>)
//   --alert-webhook URL     Slack-compatible webhook URL (env ALERT_WEBHOOK_URL)
//   --keep-temp             keep the temporary restore directory for inspection
//
// The drill never stops or writes the live seed or follower data. It reads no
// private key values and prints no secrets. On failure it writes
// RECOVERY_DRILL_FAILED in the state directory and posts to the webhook when set.
// Exit 0 only when every check passes.

import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const CHAIN_DIR = resolve(SCRIPT_DIR, "..");
function die(message) {
  process.stderr.write(`error: ${message}\n`);
  process.exit(2);
}

function parseArgs(argv) {
  const raw = {
    chain: "",
    archive: "",
    backupDir: "",
    offsiteDir: "",
    config: "",
    seed: "",
    seedPeer: "",
    timeoutSeconds: "120",
    stateDir: "",
    alertWebhook: process.env.ALERT_WEBHOOK_URL || "",
  };
  let latest = false;
  let keepTemp = false;
  const names = {
    "--chain": "chain",
    "--archive": "archive",
    "--backup-dir": "backupDir",
    "--offsite-dir": "offsiteDir",
    "--config": "config",
    "--seed": "seed",
    "--seed-peer": "seedPeer",
    "--timeout-seconds": "timeoutSeconds",
    "--state-dir": "stateDir",
    "--alert-webhook": "alertWebhook",
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--latest") {
      latest = true;
      continue;
    }
    if (arg === "--keep-temp") {
      keepTemp = true;
      continue;
    }
    if (arg === "-h" || arg === "--help") {
      process.stdout.write(
        "Usage: node chain/scripts/recovery-drill.mjs --chain ember|tide [--archive FILE|--latest] [options]\n",
      );
      process.exit(0);
    }
    const eq = arg.indexOf("=");
    const flag = eq >= 0 ? arg.slice(0, eq) : arg;
    const key = names[flag];
    if (!key) die(`unknown option ${arg}`);
    if (eq >= 0) raw[key] = arg.slice(eq + 1);
    else {
      if (index + 1 >= argv.length) die(`${flag} needs a value`);
      raw[key] = argv[++index];
    }
  }
  const chain = String(raw.chain || "").trim().toLowerCase();
  if (chain !== "ember" && chain !== "tide") die("--chain must be ember or tide");
  const timeoutSeconds = Number(raw.timeoutSeconds);
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds < 1) {
    die("--timeout-seconds must be a positive number");
  }
  return {
    chain,
    archive: raw.archive,
    latest: latest || !raw.archive,
    backupDir: raw.backupDir || `/var/backups/loveriver-${chain}`,
    offsiteDir: raw.offsiteDir,
    config: raw.config || `/opt/loveriver-${chain}/chain/${chain}.config.json`,
    seed: raw.seed || (chain === "ember" ? "http://127.0.0.1:8555" : "http://127.0.0.1:8565"),
    seedPeer: raw.seedPeer,
    timeoutSeconds,
    stateDir: raw.stateDir || `/var/lib/loveriver-${chain}`,
    alertWebhook: raw.alertWebhook,
    keepTemp,
  };
}

async function freePort() {
  return await new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolvePort(port));
    });
  });
}

async function fetchJson(url, timeoutMs = 5000) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    const body = await response.json().catch(() => null);
    return { ok: response.ok, status: response.status, body };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) };
  }
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

async function expectedChain(configPath) {
  const base = pathToFileURL(`${CHAIN_DIR}/`);
  const { loadConfig } = await import(new URL("src/config.ts", base).href);
  const { State } = await import(new URL("src/state.ts", base).href);
  const { createGenesisBlock, blockHash } = await import(new URL("src/block.ts", base).href);
  const config = loadConfig(configPath, {});
  const state = State.fromAllocations(
    config.genesis.allocations,
    config.genesis.coins ?? [],
    config.genesis.bridgeAuthority ?? null,
  );
  const genesis = createGenesisBlock(config, state);
  return { chainId: config.chainId, genesisHash: blockHash(genesis.header) };
}

function writeState(options, result, failedReasons) {
  try {
    mkdirSync(options.stateDir, { recursive: true, mode: 0o750 });
    const target = join(options.stateDir, "recovery-drill.json");
    writeFileSync(target, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 });
    const marker = join(options.stateDir, "RECOVERY_DRILL_FAILED");
    const log = join(options.stateDir, "recovery-drill.log");
    if (failedReasons.length > 0) {
      const text = `${result.at} ${options.chain} ${failedReasons.join("; ")}\n`;
      writeFileSync(marker, text, { mode: 0o640 });
      appendFileSync(log, text, { mode: 0o640 });
    } else if (existsSync(marker)) {
      appendFileSync(log, `${result.at} ${options.chain} recovered\n`, { mode: 0o640 });
      rmSync(marker, { force: true });
    }
  } catch {
    // A missing or read-only state dir must not hide the drill output.
  }
}

async function sendAlert(url, payload) {
  if (!url) return null;
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(5000),
    });
    return { sent: response.ok, status: response.status };
  } catch (error) {
    return { sent: false, error: String(error?.message ?? error) };
  }
}

function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolveStop) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolveStop();
    };
    child.once("exit", finish);
    child.kill("SIGTERM");
    setTimeout(() => {
      if (done) return;
      child.kill("SIGKILL");
      finish();
    }, 5000).unref();
  });
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const startedAt = Date.now();
  const at = new Date(startedAt).toISOString();
  if (!existsSync(options.config)) die(`chain config not found: ${options.config}`);
  const expected = await expectedChain(options.config);
  const seed = options.seed.replace(/\/+$/, "");
  const seedUrl = new URL(seed);
  const seedPeer =
    options.seedPeer ||
    `${seedUrl.hostname}:${options.chain === "ember" ? "20110" : "20120"}`;

  const temp = mkdtempSync(join(tmpdir(), `loveriver-${options.chain}-drill-`));
  const restoredTarget = join(temp, "restore");
  const logPath = join(temp, "node.log");
  let child = null;
  const checks = [];
  const failedReasons = [];
  let result = null;
  const fail = (label, reason) => {
    checks.push({ label, ok: false, reason });
    failedReasons.push(`${label} (${reason})`);
  };
  const pass = (label, detail) => checks.push({ label, ok: true, ...(detail ? { detail } : {}) });

  try {
    const restoreScript = join(SCRIPT_DIR, "chain-restore.sh");
    const restoreArgs = [
      restoreScript,
      "--chain",
      options.chain,
      "--config",
      options.config,
      "--target",
      restoredTarget,
      "--force",
    ];
    if (options.archive) {
      restoreArgs.push("--archive", options.archive);
      if (options.offsiteDir) restoreArgs.push("--offsite-dir", options.offsiteDir);
    } else {
      restoreArgs.push("--latest", "--backup-dir", options.backupDir);
      if (options.offsiteDir) restoreArgs.push("--offsite-dir", options.offsiteDir);
    }
    const restored = spawnSync("bash", restoreArgs, { encoding: "utf8", env: process.env });
    if (restored.status !== 0) {
      fail("restore-verify", (restored.stderr || restored.stdout || "chain-restore failed").trim());
      throw new Error("restore failed");
    }
    const restoredData = join(restoredTarget, "data");
    const blocksPath = join(restoredData, "blocks.jsonl");
    if (!existsSync(blocksPath)) {
      fail("restore-data", "restored target has no blocks.jsonl");
      throw new Error("restore data missing");
    }
    const lastLine = readFileSync(blocksPath, "utf8").trim().split("\n").filter(Boolean).pop();
    const restoredHeight = Number(JSON.parse(lastLine).header.height);
    pass("restore-verify", `height ${restoredHeight}`);

    const seedStart = await fetchJson(`${seed}/api/status`);
    if (!seedStart.ok || !seedStart.body || seedStart.body.chainId !== expected.chainId) {
      fail("seed-status", `seed ${seed}/api/status is unavailable or on another chain`);
      throw new Error("seed unavailable");
    }
    if (seedStart.body.genesisHash !== expected.genesisHash) {
      fail("seed-genesis", "seed genesis does not match the config");
      throw new Error("seed genesis mismatch");
    }
    pass("seed-status", `height ${seedStart.body.height}`);

    const rpcPort = await freePort();
    const p2pPort = await freePort();
    const { openSync, closeSync } = await import("node:fs");
    const logFd = openSync(logPath, "w");
    child = spawn(process.execPath, ["src/cli.ts", "node"], {
      cwd: CHAIN_DIR,
      env: {
        ...process.env,
        CHAIN_CONFIG: options.config,
        CHAIN_DATA_DIR: restoredData,
        CHAIN_P2P_HOST: "127.0.0.1",
        CHAIN_P2P_PORT: String(p2pPort),
        CHAIN_P2P_PEERS: seedPeer,
        CHAIN_RPC_HOST: "127.0.0.1",
        CHAIN_RPC_PORT: String(rpcPort),
        CHAIN_RPC_MINE: "0",
        CHAIN_MINE: "0",
        CHAIN_EVM_RPC_ENABLED: "0",
        CHAIN_EVM_RPC_PORT: "0",
      },
      stdio: ["ignore", logFd, logFd],
    });
    closeSync(logFd);
    child.once("error", () => {});

    const drillBase = `http://127.0.0.1:${rpcPort}`;
    const deadline = Date.now() + options.timeoutSeconds * 1000;
    let drillStatus = null;
    let seedStatus = null;
    let lastProblem = "no status yet";
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        lastProblem = `drill node exited with code ${child.exitCode}`;
        break;
      }
      const drill = await fetchJson(`${drillBase}/api/status`, 2000);
      if (!drill.ok || !drill.body) {
        lastProblem = "drill node API is not ready";
      } else if (drill.body.chainId !== expected.chainId) {
        lastProblem = `drill chain id is ${drill.body.chainId}`;
      } else if (drill.body.genesisHash !== expected.genesisHash) {
        lastProblem = "drill genesis does not match the config";
      } else if (drill.body.height < restoredHeight) {
        lastProblem = `drill height ${drill.body.height} is below restored height ${restoredHeight}`;
      } else {
        const currentSeed = await fetchJson(`${seed}/api/status`, 2000);
        if (!currentSeed.ok || !currentSeed.body) {
          lastProblem = "seed API became unavailable";
        } else {
          drillStatus = drill.body;
          seedStatus = currentSeed.body;
          if (drill.body.height === currentSeed.body.height) break;
          lastProblem = `drill height ${drill.body.height} has not reached seed height ${currentSeed.body.height}`;
        }
      }
      await sleep(250);
    }

    if (!drillStatus || !seedStatus || drillStatus.height !== seedStatus.height) {
      fail("catch-up", lastProblem);
      throw new Error("drill did not reach the seed tip");
    }
    pass("catch-up", `height ${drillStatus.height}`);

    const same = (label, left, right) => {
      if (left === right) pass(label, String(left));
      else fail(label, `drill has ${left}, seed has ${right}`);
    };
    same("chain-id", drillStatus.chainId, expected.chainId);
    same("genesis-hash", drillStatus.genesisHash, expected.genesisHash);
    same("best-hash", drillStatus.bestHash, seedStatus.bestHash);
    same("total-work", drillStatus.totalWork, seedStatus.totalWork);
    same("supply", drillStatus.supply, seedStatus.supply);
    same("account-count", drillStatus.accounts, seedStatus.accounts);

    const [drillAccounts, seedAccounts] = await Promise.all([
      fetchJson(`${drillBase}/api/accounts?limit=20`),
      fetchJson(`${seed}/api/accounts?limit=20`),
    ]);
    if (
      drillAccounts.ok &&
      seedAccounts.ok &&
      JSON.stringify(drillAccounts.body?.accounts ?? null) ===
        JSON.stringify(seedAccounts.body?.accounts ?? null)
    ) {
      pass("top-account-balances", `${drillAccounts.body?.accounts?.length ?? 0} account(s)`);
    } else {
      fail("top-account-balances", "top account balances differ from the seed");
    }
  } catch {
    // Checks and failedReasons already describe the failure.
  } finally {
    await stopChild(child);
    const durationMs = Date.now() - startedAt;
    const ok = failedReasons.length === 0;
    let nodeLog = "";
    if (!ok && existsSync(logPath)) {
      nodeLog = readFileSync(logPath, "utf8").split("\n").slice(-20).join("\n");
    }
    result = {
      ok,
      chain: options.chain,
      chainId: expected.chainId,
      at,
      durationMs,
      checks,
      ...(failedReasons.length > 0 ? { failed: failedReasons } : {}),
      ...(nodeLog ? { nodeLog } : {}),
    };
    writeState(options, result, failedReasons);
    if (!ok) {
      result.alert = await sendAlert(options.alertWebhook, {
        text: `Loveriver ${options.chain} recovery drill FAILED: ${failedReasons.join(", ")}`,
        ok: false,
        chain: options.chain,
        chainId: expected.chainId,
        checks,
      });
    }
    if (!options.keepTemp) rmSync(temp, { recursive: true, force: true });
    else result.tempDir = temp;
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exit(result.ok ? 0 : 1);
}

await main();
