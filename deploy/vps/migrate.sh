#!/usr/bin/env bash
# Move an install made under the FiatLord names to the Loveriver Entangle names.
#
#   sudo ./migrate.sh     # from the extracted bundle
#   sudo ./install.sh     # afterwards
#
# The database, the backups, the shared env file and the release tree move with
# the names, so the first install after this one does not start against an empty
# data directory. Safe to re-run: when the old names are gone it changes nothing.
#
# What it does not do: it does not copy the old releases into the new layout as
# live code. `current` and `previous` are removed because they point at the old
# path, and `install.sh` writes one fresh release after this runs.
set -euo pipefail

# ROOT prefixes every path, the way install.sh does, so the migration can be
# tested without touching a host. Empty (the default) means a real host, and
# only then are the service and the service user touched.
ROOT="${ROOT:-}"

if [ -z "$ROOT" ] && [ "$(id -u)" -ne 0 ]; then
  echo "migrate.sh must run as root: sudo ./migrate.sh" >&2
  exit 1
fi

# The service and user steps below need a host: systemd, and an account that can
# be renamed. To check those steps without either, point MIGRATE_SERVICE_CMDS at
# a directory holding stub commands. They then run with that directory first on
# PATH, so no real command is reachable by name, and every stub must be present
# or nothing runs at all.
service_steps=0
if [ -n "${MIGRATE_SERVICE_CMDS:-}" ]; then
  for cmd in systemctl usermod groupmod id getent chgrp; do
    if [ ! -x "$MIGRATE_SERVICE_CMDS/$cmd" ]; then
      echo "migrate.sh: MIGRATE_SERVICE_CMDS has no executable $cmd; nothing was done." >&2
      exit 2
    fi
  done
  PATH="$MIGRATE_SERVICE_CMDS:$PATH"
  export PATH
  service_steps=1
elif [ -z "$ROOT" ]; then
  service_steps=1
fi

old_opt="$ROOT/opt/fiatlord"
old_data="$ROOT/var/lib/fiatlord"
old_env="$ROOT/etc/fiatlord.env"
old_unit=fiatlord.service
old_alert=fiatlord-alert.service
old_user=fiatlord

# Host paths go in the env file even for a prefixed root: the service reads
# them on the real host, and install.sh writes its prefixed env file the same
# way. The moved directories use ROOT so a test never touches the host.
host_opt=/opt/loveriver-entangle
host_data=/var/lib/loveriver-entangle
new_opt="$ROOT$host_opt"
new_data="$ROOT$host_data"
new_env="$ROOT/etc/loveriver-entangle.env"
new_unit=loveriver-entangle.service
new_user=loveriver-entangle

unit_dir="$ROOT/etc/systemd/system"
moved=0

if [ ! -e "$old_opt" ] && [ ! -e "$old_data" ] && [ ! -e "$old_env" ] \
  && [ ! -e "$unit_dir/$old_unit" ]; then
  echo "migrate.sh: nothing to migrate; the FiatLord names are not on this host."
  exit 0
fi

if [ -e "$new_opt" ] || [ -e "$new_env" ] || [ -e "$unit_dir/$new_unit" ]; then
  echo "migrate.sh: $new_opt, $new_env or $new_unit already exists." >&2
  echo "migrate.sh: refusing to merge two installs; move the new one aside first." >&2
  exit 1
fi

# Stop the old unit before its tree moves out from under it.
if [ "$service_steps" -eq 1 ] && command -v systemctl >/dev/null 2>&1; then
  systemctl stop "$old_unit" >/dev/null 2>&1 || true
  systemctl disable "$old_unit" >/dev/null 2>&1 || true
fi

# The service user can keep its uid, so file ownership survives the rename.
if [ "$service_steps" -eq 1 ] && id -u "$old_user" >/dev/null 2>&1 && ! id -u "$new_user" >/dev/null 2>&1; then
  if getent group "$old_user" >/dev/null 2>&1 && ! getent group "$new_user" >/dev/null 2>&1; then
    groupmod --new-name "$new_user" "$old_user" || true
  fi
  if usermod --login "$new_user" --home-dir "$new_opt" --shell /usr/sbin/nologin "$old_user"; then
    echo "migrate.sh: renamed the service user $old_user to $new_user"
    moved=1
  else
    echo "migrate.sh: could not rename $old_user; install.sh creates $new_user." >&2
  fi
fi

# Shared env file: same values, new data and page paths.
if [ -f "$old_env" ]; then
  sed -e "s#^DATA_DIR=.*#DATA_DIR=$host_data#" \
    -e "s#^PUBLIC_DIR=.*#PUBLIC_DIR=$host_opt/current/public#" \
    "$old_env" >"$new_env"
  chmod 0640 "$new_env"
  if [ "$service_steps" -eq 1 ] && getent group "$new_user" >/dev/null 2>&1; then
    chgrp "$new_user" "$new_env"
  fi
  rm -f "$old_env"
  echo "migrate.sh: wrote $new_env (DATA_DIR=$host_data)"
  moved=1
fi

# The database, its WAL files and the failure trace move as one directory.
if [ -d "$old_data" ]; then
  mv "$old_data" "$new_data"
  echo "migrate.sh: moved $old_data to $new_data"
  moved=1
fi

# The install tree moves too, so /opt/loveriver-entangle/backups keeps the
# backups taken before this migration.
if [ -d "$old_opt" ]; then
  mv "$old_opt" "$new_opt"
  rm -f "$new_opt/current" "$new_opt/previous"
  echo "migrate.sh: moved $old_opt to $new_opt and removed its old links"
  moved=1
fi

# The old units are removed even on a prefixed root, so the next install
# writes the only pair of units on the host.
rm -f "$unit_dir/$old_unit" "$unit_dir/$old_alert"
if [ "$service_steps" -eq 1 ] && command -v systemctl >/dev/null 2>&1; then
  systemctl daemon-reload >/dev/null 2>&1 || true
fi

if [ "$moved" -eq 0 ]; then
  echo "migrate.sh: nothing moved; this host already uses the new names."
  exit 0
fi

cat <<'EOF'

migrate.sh: done. Next:

  sudo ./install.sh

install.sh writes the release tree, the units and the env file for the new
names, and starts loveriver-entangle. The old backups are in
/opt/loveriver-entangle/backups. To go back, stop the node, move the two
directories and the env file back, and re-run the old install.sh.
EOF
