#!/bin/sh
# Apply the VPS disk-limit and log-rotation settings from this repository checkout.
# Run as root on the VPS:
#   sudo sh apply-vps-limits.sh
# Changed files are backed up under /home/administrator/backups/limits-<timestamp>.
set -eu

here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
backup_root=${LIMITS_BACKUP_ROOT:-/home/administrator/backups/limits-$(date +%Y%m%d%H%M%S)}
mkdir -p "$backup_root"

backup_and_install() {
  src=$1
  dest=$2
  mode=$3
  if [ ! -f "$src" ]; then
    echo "missing repository config: $src" >&2
    exit 1
  fi
  if [ -f "$dest" ] && ! cmp -s "$src" "$dest"; then
    rel=${dest#/}
    mkdir -p "$backup_root/$(dirname "$rel")"
    cp -p "$dest" "$backup_root/$rel"
    echo "backed up $dest -> $backup_root/$rel"
  fi
  install -D -m "$mode" "$src" "$dest"
  echo "installed $dest"
}

backup_and_install "$here/vps-config/mariadb/90-fiatgodx.cnf" \
  /etc/mysql/mariadb.conf.d/90-fiatgodx.cnf 644
backup_and_install "$here/vps-config/journald/size-limit.conf" \
  /etc/systemd/journald.conf.d/size-limit.conf 644
backup_and_install "$here/vps-config/logrotate/btmp" \
  /etc/logrotate.d/btmp 644
backup_and_install "$here/vps-config/logrotate/bridge-relayer" \
  /etc/logrotate.d/bridge-relayer 644
backup_and_install "$here/vps-config/logrotate/loveriver-scan-ingest" \
  /etc/logrotate.d/loveriver-scan-ingest 644

# Check the rotation rules before the timer uses them.
if command -v logrotate >/dev/null 2>&1; then
  for name in btmp bridge-relayer loveriver-scan-ingest; do
    logrotate -d "/etc/logrotate.d/$name" >/dev/null
  done
fi

systemctl restart systemd-journald
echo "restarted systemd-journald"

# Apply the binary log limits to the running MariaDB server and purge old binlogs.
if command -v mariadb >/dev/null 2>&1 && mariadb -N -B -e 'SELECT 1' >/dev/null 2>&1; then
  cutoff=$(date -u -d '6 hours ago' '+%Y-%m-%d %H:%M:%S')
  mariadb -e "SET GLOBAL expire_logs_days = 0.25; SET GLOBAL binlog_expire_logs_seconds = 21600; SET GLOBAL max_binlog_size = 268435456; PURGE BINARY LOGS BEFORE '$cutoff';"
  echo "applied MariaDB binlog limits and purged binlogs older than $cutoff UTC"
else
  echo "WARN MariaDB is not reachable; binlog limits will apply at next start" >&2
fi

echo "backup directory: $backup_root"
