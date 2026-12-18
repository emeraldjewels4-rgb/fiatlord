const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const directory = path.dirname(process.execPath);
const script = path.join(directory, "install-service.ps1");
if (!fs.existsSync(script)) {
  console.error("install-service.ps1 is missing. Unzip the whole package before running Install.exe.");
  process.exit(1);
}

const quote = (value) => `'${value.replace(/'/g, "''")}'`;
const argument = `-NoProfile -ExecutionPolicy Bypass -File "${script}" -SourceRoot "${directory}" -OpenFirewall`;
const command = `Start-Process -FilePath 'powershell.exe' -ArgumentList ${quote(argument)} -Verb RunAs -Wait`;
const result = spawnSync(
  "powershell.exe",
  ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", command],
  { stdio: "inherit" },
);
process.exit(result.status ?? 1);
