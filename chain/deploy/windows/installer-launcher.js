const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const PEER_PATTERN = /^([A-Za-z0-9._-]+):(\d{1,5})$/;

function usage() {
  return [
    "Usage: Install.exe [--peers <host:port[,host:port...]>] [--fee-wallet-key <path>] [--fee-burn-task] [--no-mine]",
    "",
    "  --peers <list>             Comma-separated host:port seed peers.",
    "  --fee-wallet-key <path>    Path to nightowl.json for the fee wallet.",
    "  --fee-burn-task            Add the monthly fee-wallet burn task.",
    "  --no-mine                  Follow the chain only, do not mine.",
    "  --help                     Show this help.",
  ].join("\n");
}

function normalizeFeeWalletKey(value) {
  const raw = String(value ?? "").trim();
  if (!raw) throw new Error("--fee-wallet-key requires a path to nightowl.json");
  if (/["\r\n]/.test(raw)) {
    throw new Error(`invalid --fee-wallet-key value ${JSON.stringify(value)}`);
  }
  return raw;
}

function normalizePeers(value) {
  const raw = String(value ?? "").trim();
  if (!raw) throw new Error("--peers requires a comma-separated host:port list");
  const peers = raw.split(",").map((peer) => peer.trim());
  if (peers.some((peer) => peer.length === 0)) {
    throw new Error(`invalid --peers value ${JSON.stringify(value)}: empty peer entry`);
  }
  for (const peer of peers) {
    const match = PEER_PATTERN.exec(peer);
    if (!match) {
      throw new Error(`invalid peer ${JSON.stringify(peer)} in --peers; expected host:port`);
    }
    const port = Number(match[2]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`invalid port in peer ${JSON.stringify(peer)}; expected 1-65535`);
    }
  }
  return peers.join(",");
}

function parseArgs(argv) {
  let peers = "";
  let feeWalletKey = "";
  let feeBurnTask = false;
  let noMine = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h" || arg === "/?") {
      return { help: true, peers: "", feeWalletKey: "", feeBurnTask: false, noMine: false };
    }
    if (arg === "--peers" || arg === "-Peers") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("-")) {
        throw new Error(`${arg} requires a comma-separated host:port list`);
      }
      peers = normalizePeers(value);
      index += 1;
    } else if (arg.startsWith("--peers=")) {
      peers = normalizePeers(arg.slice("--peers=".length));
    } else if (arg === "--fee-wallet-key" || arg === "-FeeWalletKey") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("-")) {
        throw new Error(`${arg} requires a path to nightowl.json`);
      }
      feeWalletKey = normalizeFeeWalletKey(value);
      index += 1;
    } else if (arg.startsWith("--fee-wallet-key=")) {
      feeWalletKey = normalizeFeeWalletKey(arg.slice("--fee-wallet-key=".length));
    } else if (arg === "--fee-burn-task" || arg === "-FeeBurnTask") {
      feeBurnTask = true;
    } else if (arg === "--no-mine" || arg === "-NoMine") {
      noMine = true;
    } else {
      throw new Error(`unknown option ${arg}\n${usage()}`);
    }
  }
  return { help: false, peers, feeWalletKey, feeBurnTask, noMine };
}

function buildArgument({ script, directory, peers, feeWalletKey, feeBurnTask, noMine }) {
  const parts = [
    "-NoProfile",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    `"${script}"`,
    "-SourceRoot",
    `"${directory}"`,
    "-OpenFirewall",
  ];
  if (peers) parts.push("-Peers", `"${peers}"`);
  if (feeWalletKey) parts.push("-FeeWalletKey", `"${feeWalletKey}"`);
  if (feeBurnTask) parts.push("-FeeBurnTask");
  if (noMine) parts.push("-NoMine");
  return parts.join(" ");
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
  if (options.help) {
    console.log(usage());
    process.exit(0);
  }

  const directory = path.dirname(process.execPath);
  const script = path.join(directory, "install-service.ps1");
  if (!fs.existsSync(script)) {
    console.error("install-service.ps1 is missing. Unzip the whole package before running Install.exe.");
    process.exit(1);
  }

  let feeWalletKey = "";
  if (options.feeWalletKey) {
    feeWalletKey = path.resolve(options.feeWalletKey);
    if (!fs.existsSync(feeWalletKey) || !fs.statSync(feeWalletKey).isFile()) {
      console.error(`fee wallet key not found: ${feeWalletKey}`);
      process.exit(1);
    }
  }

  const quote = (value) => `'${value.replace(/'/g, "''")}'`;
  const argument = buildArgument({
    script,
    directory,
    peers: options.peers,
    feeWalletKey,
    feeBurnTask: options.feeBurnTask,
    noMine: options.noMine,
  });
  const command = `Start-Process -FilePath 'powershell.exe' -ArgumentList ${quote(argument)} -Verb RunAs -Wait`;
  const result = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", command],
    { stdio: "inherit" },
  );
  process.exit(result.status ?? 1);
}

if (require.main === module || process.pkg) {
  main();
}

module.exports = { buildArgument, normalizeFeeWalletKey, normalizePeers, parseArgs, usage };
