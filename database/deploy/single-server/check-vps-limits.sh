#!/bin/sh
# Verify the live VPS disk-limit and log-rotation settings.
# Run as root on the VPS from the repository checkout:
#   sudo sh check-vps-limits.sh
# Prints one PASS/FAIL line per check. Exits 1 when any check fails.
set -u

here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
failures=0

pass() { printf 'PASS %s\n' "$1"; }
fail() { printf 'FAIL %s\n' "$1"; failures=$((failures + 1)); }

want() {
  # want <label> <actual> <expected>
  if [ "$2" = "$3" ]; then
    pass "$1=$2"
  else
    fail "$1=${2:-missing} (expected $3)"
  fi
}

# 1. The installed config files must match the repository copies.
for pair in \
  "vps-config/mariadb/90-fiatgodx.cnf:/etc/mysql/mariadb.conf.d/90-fiatgodx.cnf" \
  "vps-config/journald/size-limit.conf:/etc/systemd/journald.conf.d/size-limit.conf" \
  "vps-config/logrotate/btmp:/etc/logrotate.d/btmp" \
  "vps-config/logrotate/bridge-relayer:/etc/logrotate.d/bridge-relayer" \
  "vps-config/logrotate/loveriver-scan-ingest:/etc/logrotate.d/loveriver-scan-ingest"
do
  repo=$here/${pair%%:*}
  live=${pair#*:}
  if [ ! -f "$live" ]; then
    fail "config $live is missing"
  elif cmp -s "$repo" "$live"; then
    pass "config $live matches repo"
  else
    fail "config $live differs from repo (run apply-vps-limits.sh)"
  fi
done

# 2. MariaDB binary log limits, effective values.
if command -v mariadb >/dev/null 2>&1 && mariadb -N -B -e 'SELECT 1' >/dev/null 2>&1; then
  vars=$(mariadb -N -B -e "SHOW VARIABLES WHERE Variable_name IN ('expire_logs_days','binlog_expire_logs_seconds','max_binlog_size')" 2>/dev/null || true)
  getvar() { printf '%s\n' "$vars" | awk -v k="$1" '$1 == k { print $2; exit }'; }
  days=$(getvar expire_logs_days)
  secs=$(getvar binlog_expire_logs_seconds)
  size=$(getvar max_binlog_size)
  if [ -n "$days" ] && awk -v v="$days" 'BEGIN { exit !(v + 0 == 0.25) }'; then
    pass "mariadb expire_logs_days=$days"
  else
    fail "mariadb expire_logs_days=${days:-missing} (expected 0.25)"
  fi
  want "mariadb binlog_expire_logs_seconds" "$secs" 21600
  want "mariadb max_binlog_size" "$size" 268435456
else
  fail "mariadb effective variables not readable (is MariaDB running and are you root?)"
fi

# 3. Journald limits and service state.
for line in "SystemMaxUse=1G" "SystemKeepFree=5G" "MaxRetentionSec=14day"; do
  if grep -qx "$line" /etc/systemd/journald.conf.d/size-limit.conf 2>/dev/null; then
    pass "journald $line"
  else
    fail "journald $line missing"
  fi
done
if systemctl is-active --quiet systemd-journald 2>/dev/null; then
  pass "systemd-journald is active"
else
  fail "systemd-journald is not active"
fi

# 4. Logrotate syntax.
if command -v logrotate >/dev/null 2>&1; then
  for name in btmp bridge-relayer loveriver-scan-ingest; do
    if [ -f "/etc/logrotate.d/$name" ] && logrotate -d "/etc/logrotate.d/$name" >/dev/null 2>&1; then
      pass "logrotate $name syntax"
    else
      fail "logrotate $name syntax"
    fi
  done
fi

# 5. Docker logging limits on every running stack container.
if command -v docker >/dev/null 2>&1; then
  ids=$(docker ps -q --filter 'label=com.docker.compose.project=loveriver-local' 2>/dev/null || true)
  if [ -z "$ids" ]; then
    fail "docker logging: no loveriver-local containers are running"
  else
    for id in $ids; do
      line=$(docker inspect --format \
        '{{.Name}}|{{.HostConfig.LogConfig.Type}}|{{index .HostConfig.LogConfig.Config "max-size"}}|{{index .HostConfig.LogConfig.Config "max-file"}}' \
        "$id" 2>/dev/null || true)
      name=${line%%|*}
      rest=${line#*|}
      type=${rest%%|*}
      rest=${rest#*|}
      max_size=${rest%%|*}
      max_file=${rest#*|}
      name=${name#/}
      if [ "$type" = "json-file" ] && [ "$max_size" = "10m" ] && [ "$max_file" = "3" ]; then
        pass "docker $name logging=$type max-size=$max_size max-file=$max_file"
      else
        fail "docker $name logging=${type:-missing} max-size=${max_size:-missing} max-file=${max_file:-missing} (expected json-file 10m 3)"
      fi
    done
  fi
else
  fail "docker command is missing"
fi

if [ "$failures" -eq 0 ]; then
  echo "OK: all VPS limit checks passed"
  exit 0
fi
echo "FAILED: $failures VPS limit check(s) failed"
exit 1
