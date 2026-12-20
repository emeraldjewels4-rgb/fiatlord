#!/usr/bin/env bash
# Build the Windows installer ZIP. It needs Node.js and npx to package
# Install.exe.
#
# Run from the repository root:
#   chain/deploy/windows/build-installer.sh
#
# The package contains a local copy of the chain, so the installer does not
# need to download the repository branch.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
HERE="$ROOT/chain/deploy/windows"
OUT="$ROOT/dist/LoveriverEntangle-Windows"
ZIP="$ROOT/dist/LoveriverEntangle-Windows.zip"

if ! command -v node >/dev/null 2>&1 || ! command -v npx >/dev/null 2>&1; then
  echo "node and npx are required to build Install.exe." >&2
  exit 1
fi

rm -rf "$OUT" "$ZIP"
mkdir -p "$OUT/chain" "$ROOT/dist"

npx --yes @yao-pkg/pkg \
  --targets node22-win-x64 \
  --output "$OUT/Install.exe" \
  "$HERE/installer-launcher.js"

cp "$HERE/install-service.ps1" "$OUT/install-service.ps1"
cp "$HERE/watchdog.ps1" "$OUT/watchdog.ps1"
cp "$ROOT/chain/package.json" "$ROOT/chain/package-lock.json" "$ROOT/chain/chain.config.json" "$OUT/chain/"
cp "$ROOT/chain/tsconfig.json" "$OUT/chain/"
cp -R "$ROOT/chain/src" "$OUT/chain/src"
cp -R "$ROOT/chain/scripts" "$OUT/chain/scripts"

cat > "$OUT/README.txt" <<'EOF'
NIGHTOWL (Loveriver Entangle) Windows installer
================================================

1. Unzip this whole folder on the Windows Server VPS.
2. Stop any old LoveriverEntangle node first.
3. Right-click Install.exe and choose "Run as administrator".
4. Accept the PowerShell elevation request.
5. The installer fails if TCP 20100 or 8545 is in use. It opens TCP 20100 in
   Windows Firewall and starts the node only after both ports are free.

Options (run from Command Prompt or PowerShell in this folder):
  Install.exe --peers 93.127.143.110:20100
  Install.exe --fee-burn-task
  Install.exe --fee-wallet-key C:\keys\nightowl.json --fee-burn-task
  Install.exe --peers 93.127.143.110:20100,203.0.113.5:20100 --fee-wallet-key C:\keys\nightowl.json --fee-burn-task
  Install.exe --no-mine --peers 93.127.143.110:20100

`--peers` passes comma-separated host:port seed peers to install-service.ps1.
`--fee-wallet-key` passes a path to nightowl.json as -FeeWalletKey; the script
copies it to C:\ProgramData\loveriver-entangle\fee-wallets\nightowl.json.
`--fee-burn-task` adds the monthly fee-wallet burn task. The burn deletes each
fee-wallet key after a confirmed transfer. `--no-mine` installs a node that
follows the chain and does not mine. Install.exe passes -OpenFirewall always;
without --peers the node starts with no seed peers.

The installer registers a watchdog task that restarts the node when the API
stops answering or the height stops rising, and turns off sleep on AC power.
The watchdog writes to C:\ProgramData\loveriver-entangle\logs\watchdog.log.

The installer needs internet access for Node.js 24 and npm packages. It keeps
data, the miner key and the fee key under C:\ProgramData\loveriver-entangle.
Install.exe has no -Force option and stops if C:\loveriver-entangle\chain
already exists. To update, run install-service.ps1 -SourceRoot . -Force from
this folder instead; data and keys are kept.

The API stays on http://127.0.0.1:8545 (loopback only). Open TCP 20100 in the
VPS provider firewall too.

Back up C:\ProgramData\loveriver-entangle\miner.json. It is the only copy of
the node key. For an encrypted backup of the keys and chain data, run:

  set NIGHTOWL_BACKUP_PASSPHRASE=<long passphrase>
  node chain\scripts\backup.mjs create --source C:\ProgramData\loveriver-entangle --out D:\backups\nightowl.bak

Restore with: node chain\scripts\backup.mjs restore --in D:\backups\nightowl.bak --dest C:\restore-test
Do not write the passphrase into a file or pass it on the command line.
EOF

(
  cd "$OUT"
  zip -qr "$ZIP" .
)
sha256sum "$OUT/Install.exe" "$ZIP" | tee "$ROOT/dist/SHA256SUMS"
echo "Built $ZIP"
