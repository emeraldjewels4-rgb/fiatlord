#!/usr/bin/env node
// Read-only renderer and preflight for the compiled chain profiles.
// It prints the deployment plan; it never writes files, installs units or
// starts processes.

import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chainProfile } from "../src/chain-profiles.ts";

const DEPLOY_DIR = dirname(fileURLToPath(import.meta.url));
const CHAIN_DIR = resolve(DEPLOY_DIR, "..");
const REPO_ROOT = resolve(CHAIN_DIR, "..");

function printUsage(stream = process.stdout) {
  stream.write(
    "Usage: node deploy/profile-render.mjs --profile entangle|ember|tide [--json] [--preflight] [--dry-run]\n",
  );
}

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(2);
}

function parseArgs(argv) {
  let profileName = "";
  let json = false;
  let preflight = false;
  let help = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--profile") {
      if (index + 1 >= argv.length || argv[index + 1] === "") {
        fail("--profile needs a value");
      }
      profileName = argv[index + 1];
      index += 1;
    } else if (arg.startsWith("--profile=")) {
      profileName = arg.slice("--profile=".length);
      if (profileName === "") fail("--profile needs a value");
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--preflight") {
      preflight = true;
    } else if (arg === "--dry-run") {
      // Rendering is read-only by default. Keep the flag for explicit callers.
    } else if (arg === "-h" || arg === "--help") {
      help = true;
    } else {
      fail(`unknown option: ${arg}`);
    }
  }
  return { profileName, json, preflight, help };
}

function renderProfile(profile) {
  const envTemplate = `loveriver-${profile.key}.env.example`;
  const templateNames = [
    profile.nodeUnit,
    profile.feeUnit,
    profile.feeTimer,
    envTemplate,
  ];
  const checks = [
    { file: profile.configFile, exists: existsSync(join(REPO_ROOT, profile.configFile)) },
    ...templateNames.map((name) => ({
      file: `chain/deploy/${name}`,
      exists: existsSync(join(DEPLOY_DIR, name)),
    })),
  ];
  const missing = checks.filter((check) => !check.exists).map((check) => check.file);

  const env = {
    CHAIN_CONFIG: `${profile.installDir}/${profile.configFile}`,
    CHAIN_DATA_DIR: profile.dataDir,
    CHAIN_P2P_HOST: "0.0.0.0",
    CHAIN_P2P_PORT: String(profile.p2pPort),
    CHAIN_P2P_PEERS: "",
    CHAIN_RPC_HOST: "127.0.0.1",
    CHAIN_RPC_PORT: String(profile.rpcPort),
    CHAIN_RPC_MINE: "0",
    CHAIN_EVM_RPC_ENABLED: "0",
    CHAIN_EVM_RPC_HOST: "127.0.0.1",
    CHAIN_EVM_RPC_PORT: String(profile.evmPort),
    CHAIN_EVM_CHAIN_ID: String(profile.evmChainId),
    CHAIN_MINER_KEY: profile.minerKey,
    CHAIN_FEES_DIR: profile.feeDir,
    CHAIN_RATE_LIMIT_REDIS_PREFIX: profile.redisPrefix,
    CHAIN_FIAT_ENABLED: "1",
  };

  return {
    dryRun: true,
    writes: [],
    starts: [],
    profile: {
      ...profile,
      nativeSymbol: profile.nativeCoin.symbol,
      nativeName: profile.nativeCoin.name,
      decimals: profile.nativeCoin.decimals,
    },
    env,
    files: [
      profile.configFile,
      `chain/deploy/${envTemplate}`,
      `chain/deploy/${profile.nodeUnit}`,
      `chain/deploy/${profile.feeUnit}`,
      `chain/deploy/${profile.feeTimer}`,
    ],
    units: [profile.nodeUnit, profile.feeUnit, profile.feeTimer],
    preflight: {
      ok: missing.length === 0,
      checks,
      missing,
    },
  };
}

function printText(output) {
  const profile = output.profile;
  process.stdout.write(`profile ${profile.key}: ${profile.chainId} (${profile.nativeSymbol})\n`);
  process.stdout.write(`user ${profile.serviceUser}\n`);
  process.stdout.write(`install ${profile.installDir}\n`);
  process.stdout.write(`data ${profile.dataDir}\n`);
  process.stdout.write(`config ${profile.configFile}\n`);
  process.stdout.write(`ports p2p ${profile.p2pPort}, api ${profile.rpcPort}, evm ${profile.evmPort}\n`);
  process.stdout.write(`units ${output.units.join(", ")}\n`);
  process.stdout.write(`files ${output.files.join(", ")}\n`);
  process.stdout.write(`explorer ${profile.explorerBasePath}\n`);
  process.stdout.write(`redis prefix ${profile.redisPrefix}\n`);
  if (!output.preflight.ok) {
    process.stdout.write(`missing ${output.preflight.missing.join(", ")}\n`);
  }
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  printUsage();
  process.exit(0);
}
if (!args.profileName) fail("--profile is required");

const profile = chainProfile(args.profileName);
if (!profile) {
  fail(`unknown profile "${args.profileName}"; expected entangle, ember or tide`);
}

const output = renderProfile(profile);
output.preflight = output.preflight;
if (args.json) {
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
} else {
  printText(output);
}
if (args.preflight && !output.preflight.ok && !args.json) {
  process.exit(1);
}
