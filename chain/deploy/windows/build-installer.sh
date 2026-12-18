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
cp "$ROOT/chain/package.json" "$ROOT/chain/package-lock.json" "$ROOT/chain/chain.config.json" "$OUT/chain/"
cp "$ROOT/chain/tsconfig.json" "$OUT/chain/"
cp -R "$ROOT/chain/src" "$OUT/chain/src"

cat > "$OUT/README.txt" <<'EOF'
NIGHTOWL (Loveriver Entangle) Windows installer
================================================

1. Unzip this whole folder on the Windows Server VPS.
2. Stop any old LoveriverEntangle node first.
3. Right-click Install.exe and choose "Run as administrator".
4. Accept the PowerShell elevation request.
5. The installer fails if TCP 20100 or 8545 is in use. It opens TCP 20100 in
   Windows Firewall and starts the node only after both ports are free.

The installer needs internet access for Node.js 24 and npm packages. It keeps
data, the miner key and the fee key under C:\ProgramData\loveriver-entangle.
Run Install.exe again to update the code; data and keys are kept.

The API stays on http://127.0.0.1:8545 (loopback only). Open TCP 20100 in the
VPS provider firewall too.

Back up C:\ProgramData\loveriver-entangle\miner.json. It is the only copy of
the node key.
EOF

(
  cd "$OUT"
  zip -qr "$ZIP" .
)
sha256sum "$OUT/Install.exe" "$ZIP" | tee "$ROOT/dist/SHA256SUMS"
echo "Built $ZIP"
