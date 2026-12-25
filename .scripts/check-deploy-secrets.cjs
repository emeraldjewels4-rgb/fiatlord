#!/usr/bin/env node
// List which required deploy secrets are missing, without showing any values.
//
//   node .scripts/check-deploy-secrets.cjs
//   node .scripts/check-deploy-secrets.cjs --group contracts
//   node .scripts/check-deploy-secrets.cjs --json
//   node .scripts/check-deploy-secrets.cjs --fail-on-missing
//
// The script only reads the named environment variables. It never prints a
// value, a length or a parse error from a value. Output names each variable
// and says SET or MISSING. That makes it safe to run in CI logs.
//
// Exit code is 0 by default, even when secrets are missing, so a CI job can
// report the gaps without failing. Add --fail-on-missing to return 1 when any
// secret in the selected groups is missing.

const GROUPS = Object.freeze({
  contracts: [
    { name: "DEPLOYER_PRIVATE_KEY" },
    {
      name: "ARBITRUM_ONE_RPC_URL or MAINNET_RPC_URLS or TATUM_API_KEY",
      env: ["ARBITRUM_ONE_RPC_URL", "MAINNET_RPC_URLS", "TATUM_API_KEY"],
    },
    { name: "CONFIRM_MAINNET (must be 1)", env: ["CONFIRM_MAINNET"], equals: "1" },
    { name: "ASSET_TOKEN_OWNER" },
    { name: "ASSET_TOKEN_FEE_WALLET" },
    { name: "METAKAKOON_NAME" },
    { name: "METAKAKOON_SYMBOL" },
    { name: "METAKAKOON_FEE_WALLET" },
    { name: "METAKAKOON_TREASURY" },
    { name: "METAKAKOON_LIQUIDITY" },
    { name: "METAKAKOON_ADMINS" },
    { name: "METAKAKOON_EPOCH" },
  ],
  ssh: sshRequirements(""),
  "ssh-windows": sshRequirements("WIN_"),
  "ssh-linux": sshRequirements("LINUX_"),
});

function sshRequirements(prefix) {
  return [
    { name: `${prefix}SSH_HOST` },
    { name: `${prefix}SSH_USER` },
    {
      name:
        `${prefix}SSH_PRIVATE_KEY_PATH or ${prefix}SSH_PRIVATE_KEY or ` +
        `${prefix}SSH_PASSWORD`,
      env: [
        `${prefix}SSH_PRIVATE_KEY_PATH`,
        `${prefix}SSH_PRIVATE_KEY`,
        `${prefix}SSH_PASSWORD`,
      ],
    },
  ];
}

const GROUP_NAMES = Object.keys(GROUPS);

const USAGE = `Usage:
  node .scripts/check-deploy-secrets.cjs [options]

Options:
  --group <name>       Check one group, or a comma-separated list. Groups:
                       ${GROUP_NAMES.join(", ")} (default: all)
  --json               Print one JSON object with missing and present names
  --fail-on-missing    Exit 1 when a required secret is missing (default: exit 0)
  --help               Show this text

The script never prints secret values, lengths or parse errors. It is safe to
run in CI logs. Without --fail-on-missing it never fails the job.`;

function parseArgs(argv) {
  const options = { groups: [...GROUP_NAMES], json: false, failOnMissing: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--json") {
      options.json = true;
    } else if (arg === "--fail-on-missing") {
      options.failOnMissing = true;
    } else if (arg === "--group") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error("--group requires a group name");
      }
      const names = value.split(",").map((name) => name.trim()).filter(Boolean);
      for (const name of names) {
        if (!GROUP_NAMES.includes(name)) {
          throw new Error(`unknown group ${name}; valid groups: ${GROUP_NAMES.join(", ")}`);
        }
      }
      options.groups = names;
      index += 1;
    } else if (arg.startsWith("--")) {
      throw new Error(`unknown option ${arg}`);
    } else {
      throw new Error(`unexpected argument ${arg}`);
    }
  }
  return options;
}

function isSet(value) {
  return typeof value === "string" && value.trim() !== "";
}

function checkRequirement(requirement, env) {
  const names = requirement.env ?? [requirement.name];
  const present = names.some((name) => {
    if (!isSet(env[name])) return false;
    if (requirement.equals !== undefined) return env[name].trim() === requirement.equals;
    return true;
  });
  return present ? "present" : "missing";
}

function check(env = process.env, groupNames = GROUP_NAMES) {
  const groups = {};
  for (const groupName of groupNames) {
    const missing = [];
    const present = [];
    for (const requirement of GROUPS[groupName]) {
      if (checkRequirement(requirement, env) === "present") present.push(requirement.name);
      else missing.push(requirement.name);
    }
    groups[groupName] = { missing, present };
  }
  const missingCount = Object.values(groups).reduce((sum, group) => sum + group.missing.length, 0);
  const presentCount = Object.values(groups).reduce((sum, group) => sum + group.present.length, 0);
  return { ok: missingCount === 0, groups, missingCount, presentCount };
}

function report(result, options) {
  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log("Deploy secret check (no values are shown)");
  for (const [groupName, group] of Object.entries(result.groups)) {
    console.log("");
    console.log(`[${groupName}]`);
    for (const name of group.present) console.log(`  SET      ${name}`);
    for (const name of group.missing) console.log(`  MISSING  ${name}`);
  }
  console.log("");
  console.log(`Summary: ${result.missingCount} missing, ${result.presentCount} set`);
}

function main(argv = process.argv.slice(2), env = process.env) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log(USAGE);
    return 0;
  }
  const result = check(env, options.groups);
  report(result, options);
  if (options.failOnMissing && !result.ok) return 1;
  return 0;
}

if (require.main === module) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(error && error.message ? error.message : "deploy secret check failed");
    process.exitCode = 2;
  }
}

module.exports = { GROUPS, GROUP_NAMES, USAGE, check, checkRequirement, main, parseArgs };
