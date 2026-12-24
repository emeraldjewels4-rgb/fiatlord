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
cp "$HERE/backup.ps1" "$OUT/backup.ps1"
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
  Install.exe --backup-task --backup-dir D:\nightowl-backups --backup-keep 14
  Install.exe --fee-wallet-key C:\keys\nightowl.json --fee-burn-task --backup-task
  Install.exe --no-mine --peers 93.127.143.110:20100

`--peers` passes comma-separated host:port seed peers to install-service.ps1.
`--fee-wallet-key` passes a path to nightowl.json as -FeeWalletKey; the script
copies it to C:\ProgramData\loveriver-entangle\fee-wallets\nightowl.json.
`--fee-burn-task` adds the monthly fee-wallet burn task. The burn deletes each
fee-wallet key after a confirmed transfer. `--backup-task` adds the daily
encrypted backup task and its restore check; `--backup-dir` changes the backup
folder (default C:\ProgramData\loveriver-entangle-backups) and `--backup-keep`
sets how many daily backups to keep (1-3650, default 14). The backup passphrase
is not accepted as an option: the installer asks for it in a masked prompt.
`--no-mine` installs a node that
follows the chain and does not mine. Install.exe passes -OpenFirewall always;
without --peers the node starts with no seed peers.

The installer checks the fixed SHA-256 of chain/chain.config.json
(dacbb2520ac3eadd86ac3f14e0ec1a61ed82dc25aabad68f2d0c48052ae3f31e) before it
copies the chain. The shipped config has 9,999 wallets at 9,999,999,990 NIGHTOWL
each (99,989,999,900,010 NIGHTOWL) with maxSupply null. The installer registers
a watchdog task that checks the installed config SHA-256, the chain id and the
genesis hash
(000002b0839f34a9bdbb522378d25bf7f257fd2b4d22a09d99e3f903880e4942), restarts the
node when the API stops answering or the chain stalls, and turns off sleep on AC
power. Restarts have limits and backoff. The watchdog also checks leftover
processes and ports, rotates logs, and alerts on low disk space. It writes to
C:\ProgramData\loveriver-entangle\logs\watchdog.log.

The installer needs internet access for Node.js 24 and npm packages. It keeps
data, the miner key and the fee key under C:\ProgramData\loveriver-entangle.
Install.exe has no -Force option and stops if C:\loveriver-entangle\chain
already exists. To update, run install-service.ps1 -SourceRoot . -Force from
this folder instead; data and keys are kept.

The API stays on http://127.0.0.1:8545 (loopback only). Open TCP 20100 in the
VPS provider firewall too.

Back up C:\ProgramData\loveriver-entangle\miner.json. It is the only copy of
the node key.

With --backup-task the installer registers the daily task
LoveriverEntangleBackup. It runs at 03:30 server local time, writes an
AES-256-GCM encrypted backup to the backup folder, restores it into a temporary
folder as a restore check, and removes backups older than the keep count. The
restore check confirms miner.json and fee-wallets match the live data. It logs
to C:\ProgramData\loveriver-entangle\logs\backup.log. A failed restore check
removes the new backup and the task exits 1. Use a passphrase of 12 to 256
printable ASCII characters and keep it safe off this server: without it no
backup can be restored.

The backup passphrase is never written to a file or put on a command line.
With --backup-task the installer reads it in a masked prompt (or from a pipe
with -BackupPassphraseStdin when you run install-service.ps1 directly) and
stores only a Windows DPAPI-encrypted blob in the registry, readable by SYSTEM
and Administrators. Each backup decrypts it in memory and sends it to Node.js
over standard input.

To make a manual encrypted backup or restore check without putting the
passphrase in a file, an environment variable or the command line, read it with
a masked prompt and pipe it to --passphrase-stdin:

  cd C:\loveriver-entangle\chain
  $secure = Read-Host -AsSecureString "Backup passphrase"
  $pass = [Runtime.InteropServices.Marshal]::PtrToStringUni([Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure))
  $pass | & "C:\Program Files\nodejs\node.exe" scripts\backup.mjs create --source C:\ProgramData\loveriver-entangle --out D:\nightowl-backups\nightowl-manual.bak --passphrase-stdin
  $pass | & "C:\Program Files\nodejs\node.exe" scripts\backup.mjs check --in D:\nightowl-backups\nightowl-manual.bak --source C:\ProgramData\loveriver-entangle --require miner.json --require data --match miner.json --match fee-wallets --passphrase-stdin
  Remove-Variable pass

Restore into an empty folder with:

  $secure = Read-Host -AsSecureString "Backup passphrase"
  $pass = [Runtime.InteropServices.Marshal]::PtrToStringUni([Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure))
  $pass | & "C:\Program Files\nodejs\node.exe" scripts\backup.mjs restore --in D:\nightowl-backups\nightowl-YYYYMMDD-HHMMSS.bak --dest C:\restore-test --passphrase-stdin
  Remove-Variable pass

Copy the backup files off the server too. Do not write the passphrase into a
file or pass it on the command line.
EOF

(
  cd "$OUT"
  zip -qr "$ZIP" .
)
sha256sum "$OUT/Install.exe" "$ZIP" | tee "$ROOT/dist/SHA256SUMS"
echo "Built $ZIP"
