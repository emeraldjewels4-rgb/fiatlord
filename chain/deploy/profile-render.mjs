#!/usr/bin/env node
/**
 * Profile-aware deploy renderer.
 *
 * This file only renders paths, ports, units and env values. It never writes a
 * file, installs a service, starts a process or reads a key. `--dry-run` and
 * `--preflight` both stay read-only.
 */

import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DEPLOY_DIR = dirname(fileURLToPath(import.meta.url));
const CHAIN_DIR = dirname(DEPLOY_DIR);

export const PROFILES = {
  entangle: {
    name: "entangle",
    chainId: "loveriver-entangle-1",
    nativeSymbol: "NIGHTOWL",
    serviceUser: "loveriver-entangle",
    group: "loveriver-entangle",
    installDir: "/opt/loveriver-entangle",
    dataDir: "/var/lib/loveriver-entangle",
    feeDir: "/var/lib/loveriver-entangle/fee-wallets",
    configDir: "/etc/loveriver-entangle",
    envFile: "/etc/loveriver-entangle.env",
    backupDir: "/var/backups/loveriver-entangle",
    minerKey: "/etc/loveriver-entangle/miner.json",
    configFile: "chain/chain.config.json",
    p2pPort: 20100,
    rpcPort: 8545,
    evmPort: 8546,
    redisPrefix: "loveriver:ratelimit",
    explorerBasePath: "/",
    nodeUnit: "loveriver-entangle.service",
    feeUnit: "loveriver-entangle-fee-burn.service",
    feeTimer: "loveriver-entangle-fee-burn.timer",
    envExample: "deploy/loveriver-entangle.env.example",
    windowsTask: "LoveriverEntangle",
  },
  ember: {
    name: "ember",
    chainId: "loveriver-ember-1",
    nativeSymbol: "EMBR",
    serviceUser: "loveriver-ember",
    group: "loveriver-ember",
    installDir: "/opt/loveriver-ember",
    dataDir: "/var/lib/loveriver-ember",
    feeDir: "/var/lib/loveriver-ember/fee-wallets",
    configDir: "/etc/loveriver-ember",
    envFile: "/etc/loveriver-ember.env",
    backupDir: "/var/backups/loveriver-ember",
    minerKey: "/etc/loveriver-ember/miner.json",
    configFile: "chain/ember.config.json",
    p2pPort: 20110,
    rpcPort: 8555,
    evmPort: 8556,
    evmChainId: 7713,
    redisPrefix: "loveriver:ratelimit:ember",
    explorerBasePath: "/ember/",
    nodeUnit: "loveriver-ember.service",
    feeUnit: "loveriver-ember-fee-burn.service",
    feeTimer: "loveriver-ember-fee-burn.timer",
    envExample: "deploy/loveriver-ember.env.example",
    windowsTask: null,
  },
  tide: {
    name: "tide",
    chainId: "loveriver-tide-1",
    nativeSymbol: "TIDE",
    serviceUser: "loveriver-tide",
    group: "loveriver-tide",
    installDir: "/opt/loveriver-tide",
    dataDir: "/var/lib/loveriver-tide",
    feeDir: "/var/lib/loveriver-tide/fee-wallets",
    configDir: "/etc/loveriver-tide",
    envFile: "/etc/loveriver-tide.env",
    backupDir: "/var/backups/loveriver-tide",
    minerKey: "/etc/loveriver-tide/miner.json",
    configFile: "chain/tide.config.json",
    p2pPort: 20120,
    rpcPort: 8565,
    evmPort: 8566,
    evmChainId: 7714,
    redisPrefix: "loveriver:ratelimit:tide",
    explorerBasePath: "/tide/",
    nodeUnit: "loveriver-tide.service",
    feeUnit: "loveriver-tide-fee-burn.service",
    feeTimer: "loveriver-tide-fee-burn.timer",
    envExample: "deploy/loveriver-tide.env.example",
    windowsTask: null,
  },
};

export function profileNames() {
  return Object.keys(PROFILES);
}

export function requireProfile(name) {
  const key = String(name || "entangle").toLowerCase();
  if (!Object.hasOwn(PROFILES, key)) {
    throw new Error(`unknown profile ${JSON.stringify(name)}; choose ${profileNames().join(", ")}`);
  }
  return PROFILES[key];
}

export function renderProfile(name, options = {}) {
  const profile = requireProfile(name);
  const files = [
    profile.configFile,
    profile.envExample,
    `deploy/${profile.nodeUnit}`,
    `deploy/${profile.feeUnit}`,
    `deploy/${profile.feeTimer}`,
  ];
  return {
    dryRun: true,
    writes: [],
    starts: [],
    profile: { ...profile },
    ownership: {
      unit: `${profile.serviceUser}:${profile.group}`,
      envMode: "0600",
      feeDirMode: "0700",
      dataDirMode: "0750",
    },
    files,
    units: [profile.nodeUnit, profile.feeUnit, profile.feeTimer],
    env: {
      CHAIN_CONFIG: `${profile.installDir}/${profile.configFile}`,
      CHAIN_DATA_DIR: profile.dataDir,
      CHAIN_FEE_DIR: profile.feeDir,
      CHAIN_P2P_PORT: String(profile.p2pPort),
      CHAIN_RPC_HOST: "127.0.0.1",
      CHAIN_RPC_PORT: String(profile.rpcPort),
      CHAIN_RPC_MINE: "0",
      CHAIN_EVM_RPC_ENABLED: "0",
      CHAIN_EVM_RPC_PORT: String(profile.evmPort),
      CHAIN_RATE_LIMIT_REDIS_PREFIX: profile.redisPrefix,
      CHAIN_FEES_DIR: profile.feeDir,
    },
    installs: [],
    ...options,
  };
}

export function preflightProfile(name) {
  const rendered = renderProfile(name);
  const templateFiles = rendered.files.filter((file) => !file.startsWith("chain/"));
  const checks = templateFiles.map((file) => ({
    file,
    exists: existsSync(join(CHAIN_DIR, file)),
  }));
  const all = profileNames().map((key) => PROFILES[key]);
  const ports = all.flatMap((profile) => [profile.p2pPort, profile.rpcPort, profile.evmPort]);
  const unique = {
    users: new Set(all.map((p) => p.serviceUser)).size === all.length,
    paths: new Set(all.map((p) => p.installDir)).size === all.length,
    ports: new Set(ports).size === ports.length,
    units: new Set(all.flatMap((p) => [p.nodeUnit, p.feeUnit, p.feeTimer])).size === all.length * 3,
  };
  const missing = checks.filter((check) => !check.exists).map((check) => check.file);
  return {
    ...rendered,
    preflight: {
      ok: missing.length === 0 && Object.values(unique).every(Boolean),
      unique,
      checks,
      missing,
    },
  };
}

function parseArgs(argv) {
  const options = { profile: "entangle", preflight: false, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--profile") {
      options.profile = argv[++i];
    } else if (arg === "--preflight") {
      options.preflight = true;
    } else if (arg === "--dry-run" || arg === "--render") {
      // Rendering is always read-only.
    } else if (arg === "--json") {
      options.json = true;
    } else if (arg === "-h" || arg === "--help") {
      options.help = true;
    } else {
      throw new Error(`unknown option ${arg}`);
    }
  }
  return options;
}

function printHuman(result) {
  const p = result.profile;
  console.log(`${result.preflight ? "PREFLIGHT" : "DRY RUN"}: profile ${p.name} (${p.chainId})`);
  console.log(`  user        ${p.serviceUser}`);
  console.log(`  config      ${p.installDir}/${p.configFile}`);
  console.log(`  data        ${p.dataDir}`);
  console.log(`  fee keys    ${p.feeDir}`);
  console.log(`  env         ${p.envFile}`);
  console.log(`  backups     ${p.backupDir}`);
  console.log(`  ports       p2p ${p.p2pPort}, api ${p.rpcPort}, evm ${p.evmPort}`);
  console.log(`  redis       ${p.redisPrefix}`);
  console.log(`  explorer    ${p.explorerBasePath}`);
  console.log(`  units       ${result.units.join(", ")}`);
  console.log("  files       (nothing is written):");
  for (const file of result.files) console.log(`    ${file}`);
  if (result.preflight) {
    for (const check of result.preflight.checks) {
      console.log(`  ${check.exists ? "PASS" : "MISSING"}  ${check.file}`);
    }
    console.log(`  preflight   ${result.preflight.ok ? "PASS" : "FAIL"}`);
  }
}

export function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log("Usage: node deploy/profile-render.mjs [--profile entangle|ember|tide] [--dry-run|--preflight] [--json]");
    console.log("Renders deploy paths, ports, users and units. It never writes files or starts services.");
    return 0;
  }
  const result = options.preflight
    ? preflightProfile(options.profile)
    : renderProfile(options.profile);
  if (options.json) console.log(JSON.stringify(result, null, 2));
  else printHuman(result);
  return options.preflight && !result.preflight.ok ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(`error: ${error.message}`);
    process.exitCode = 2;
  }
}
