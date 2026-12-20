const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const PEER_PATTERN = /^([A-Za-z0-9._-]+):(\d{1,5})$/;

function usage() {
  return [
    "Usage: Install.exe [--peers <host:port[,host:port...]>] [--fee-wallet-key <path>] [--fee-burn-task]",
    "                   [--backup-task] [--backup-dir <path>] [--backup-keep <days>] [--no-mine]",
    "",
    "  --peers <list>             Comma-separated host:port seed peers.",
    "  --fee-wallet-key <path>    Path to nightowl.json for the fee wallet.",
    "  --fee-burn-task            Add the monthly fee-wallet burn task.",
    "  --backup-task              Add the daily encrypted backup task and restore check.",
    "  --backup-dir <path>        Folder for backup files. Default: C:\\ProgramData\\loveriver-entangle-backups.",
    "  --backup-keep <days>       Number of daily backups to keep (1-3650). Default: 14.",
    "  --no-mine                  Follow the chain only, do not mine.",
    "  --help                     Show this help.",
    "",
    "With --backup-task the installer asks for the backup passphrase in a masked",
    "prompt. The passphrase is not accepted as an argument.",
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

function normalizeBackupDir(value) {
  const raw = String(value ?? "").trim();
  if (!raw) throw new Error("--backup-dir requires a folder path");
  if (/["\r\n]/.test(raw)) {
    throw new Error(`invalid --backup-dir value ${JSON.stringify(value)}`);
  }
  return raw;
}

function normalizeBackupKeep(value) {
  const raw = String(value ?? "").trim();
  if (!/^\d+$/.test(raw)) {
    throw new Error("--backup-keep requires a whole number of days between 1 and 3650");
  }
  const days = Number(raw);
  if (!Number.isInteger(days) || days < 1 || days > 3650) {
    throw new Error("--backup-keep requires a whole number of days between 1 and 3650");
  }
  return days;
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
  let backupTask = false;
  let backupDir = "";
  let backupKeep = 0;
  let noMine = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h" || arg === "/?") {
      return {
        help: true,
        peers: "",
        feeWalletKey: "",
        feeBurnTask: false,
        backupTask: false,
        backupDir: "",
        backupKeep: 0,
        noMine: false,
      };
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
    } else if (arg === "--backup-task" || arg === "-BackupTask") {
      backupTask = true;
    } else if (arg === "--backup-dir" || arg === "-BackupDir") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("-")) {
        throw new Error(`${arg} requires a folder path`);
      }
      backupDir = normalizeBackupDir(value);
      index += 1;
    } else if (arg.startsWith("--backup-dir=")) {
      backupDir = normalizeBackupDir(arg.slice("--backup-dir=".length));
    } else if (arg === "--backup-keep" || arg === "-BackupKeep") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("-")) {
        throw new Error(`${arg} requires a whole number of days between 1 and 3650`);
      }
      backupKeep = normalizeBackupKeep(value);
      index += 1;
    } else if (arg.startsWith("--backup-keep=")) {
      backupKeep = normalizeBackupKeep(arg.slice("--backup-keep=".length));
    } else if (arg === "--no-mine" || arg === "-NoMine") {
      noMine = true;
    } else {
      throw new Error(`unknown option ${arg}\n${usage()}`);
    }
  }
  return { help: false, peers, feeWalletKey, feeBurnTask, backupTask, backupDir, backupKeep, noMine };
}

function buildArgument({ script, directory, peers, feeWalletKey, feeBurnTask, backupTask, backupDir, backupKeep, noMine }) {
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
  if (backupTask) parts.push("-BackupTask");
  if (backupDir) parts.push("-BackupDir", `"${backupDir}"`);
  if (backupKeep) parts.push("-BackupKeep", String(backupKeep));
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
    backupTask: options.backupTask,
    backupDir: options.backupDir,
    backupKeep: options.backupKeep,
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

module.exports = {
  buildArgument,
  normalizeBackupDir,
  normalizeBackupKeep,
  normalizeFeeWalletKey,
  normalizePeers,
  parseArgs,
  usage,
};
