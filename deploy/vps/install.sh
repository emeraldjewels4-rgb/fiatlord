#!/usr/bin/env bash
# Install or upgrade the self-hosted FiatLord host.
#
# Run from an extracted bundle, as root:
#
#     sudo ./install.sh
#
# The SQLite snapshot lives in /var/lib/fiatlord and is never touched here, so
# re-running this after a new bundle is the upgrade path. /etc/fiatlord.env is
# created once and then left alone.
#
# Testing without touching the host: set ROOT to a writable directory. Nothing
# is then installed system-wide, no user is created and systemctl is skipped:
#
#     ROOT=/tmp/fiatlord-test NODE_BIN=/usr/local/bin/node ./install.sh
set -euo pipefail

# ROOT prefixes every destination path. Empty (the default) means a real install.
ROOT="${ROOT:-}"

if [ -z "$ROOT" ] && [ "$(id -u)" -ne 0 ]; then
  echo "install.sh must run as root (or set ROOT for a prefixed test install)" >&2
  exit 1
fi

here=$(cd "$(dirname "$0")" && pwd)
node_bin=${NODE_BIN:-/usr/bin/node}

if [ ! -x "$node_bin" ]; then
  echo "Node not found at $node_bin" >&2
  echo "Install Node 22 LTS or newer (NodeSource) or set NODE_BIN." >&2
  exit 1
fi

if ! "$node_bin" -e '
  const [major, minor] = process.versions.node.split(".").map(Number);
  process.exit(major > 22 || (major === 22 && minor >= 13) ? 0 : 1);
'; then
  echo "Node $("$node_bin" -v) is too old; unflagged node:sqlite needs 22.13 or newer." >&2
  exit 1
fi

# Verify the bundle's build identity before touching the host: BUILD.json's
# indexSha256 must match the sha256 of the shipped shell. A mismatch means a
# corrupted or mixed bundle, so refuse to proceed instead of installing it.
if [ -f "$here/BUILD.json" ] && [ -f "$here/public/index.html" ]; then
  expected_index=$(
    "$node_bin" -e 'const fs=require("fs"); process.stdout.write(JSON.parse(fs.readFileSync(process.argv[1],"utf8")).indexSha256 || "");' \
      "$here/BUILD.json"
  )
  actual_index=$(sha256sum "$here/public/index.html" | awk '{print $1}')
  if [ -z "$expected_index" ] || [ "$expected_index" != "$actual_index" ]; then
    echo "BUILD.json indexSha256 (${expected_index:-<missing>}) does not match public/index.html (${actual_index}); refusing to install." >&2
    exit 1
  fi
fi

# Ownership: a real install runs as root and uses the service account; a
# prefixed test install runs as the current user.
if [ -z "$ROOT" ]; then
  code_owner=(-o root -g root)
  data_owner=(-o fiatlord -g fiatlord)
  env_owner=(-o root -g fiatlord)
else
  code_owner=()
  data_owner=()
  env_owner=()
fi

opt_dir="$ROOT/opt/fiatlord"
data_dir="$ROOT/var/lib/fiatlord"
etc_dir="$ROOT/etc"
env_file="$ROOT/etc/fiatlord.env"
systemd_dir="$ROOT/etc/systemd/system"

if [ -z "$ROOT" ] && ! id -u fiatlord >/dev/null 2>&1; then
  useradd --system --home-dir /opt/fiatlord --shell /usr/sbin/nologin fiatlord
fi

mkdir -p "$opt_dir" "$data_dir" "$etc_dir" "$systemd_dir"
chmod 0755 "$opt_dir"
chmod 0750 "$data_dir"

# Stage the page tree beside the live one and swap only after the copy
# succeeds. Deleting public/ first would leave the host with no page at all if
# cp failed halfway; staging means a failed copy changes nothing. The tree from
# before the upgrade is kept at public.old for a manual rollback.
public_dir="$opt_dir/public"
public_new="$opt_dir/public.new"
public_old="$opt_dir/public.old"
rm -rf "$public_new"
cp -a "$here/public" "$public_new"
if [ -e "$public_dir" ]; then
  rm -rf "$public_old"
  mv "$public_dir" "$public_old"
fi
if ! mv "$public_new" "$public_dir"; then
  echo "could not activate the staged public tree; restoring the previous one" >&2
  if [ -e "$public_old" ]; then
    mv "$public_old" "$public_dir"
  fi
  exit 1
fi
if [ -e "$public_old" ]; then
  echo "previous page tree kept at $public_old"
fi
install -m 0644 "${code_owner[@]}" \
  "$here/server.mjs" \
  "$here/assets.mjs" \
  "$here/sqlite-store.mjs" \
  "$here/worker.js" \
  "$here/package.json" \
  "$here/README.md" \
  "$here/BUILD.json" \
  "$opt_dir/"

# The service reads the environment file as root before dropping privileges.
if [ ! -f "$env_file" ]; then
  install -m 0640 "${env_owner[@]}" "$here/env.example" "$env_file"
fi

install -m 0644 "${code_owner[@]}" "$here/fiatlord.service" "$systemd_dir/fiatlord.service"

# A prefixed test install must never touch the host's systemd: the unit was
# written under $ROOT/etc/systemd/system, which the real manager cannot see, so
# `enable` would fail and `set -e` would abort the install.
if [ -z "$ROOT" ] && command -v systemctl >/dev/null 2>&1; then
  systemctl daemon-reload
  systemctl enable fiatlord >/dev/null
  systemctl restart fiatlord
else
  echo "skipping service registration (test install, or systemctl not found)."
fi

# Report the one answer that proves both the code and the store are up.
if command -v curl >/dev/null 2>&1 && [ -z "$ROOT" ]; then
  for _ in $(seq 1 20); do
    if curl -fsS --max-time 2 http://127.0.0.1:8787/api/version; then
      echo
      break
    fi
    sleep 0.5
  done
fi

echo
echo "installed to ${ROOT:-/}."
if [ -n "$ROOT" ]; then
  echo "test install; run the host with:"
  echo "  PORT=8787 HOST=127.0.0.1 DATA_DIR=$data_dir PUBLIC_DIR=$opt_dir/public $node_bin $opt_dir/server.mjs"
fi
echo "next (real install):"
echo "  systemctl status fiatlord --no-pager"
echo "  journalctl -u fiatlord -n 50 --no-pager"
echo "  nginx: copy nginx.conf, set server_name, enable the site, run certbot"
