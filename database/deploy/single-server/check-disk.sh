#!/bin/sh
# Check root disk use and the size of the logs the disk limits control.
# Run as root on the VPS or through loveriver-disk-check.timer.
# Thresholds and an optional alert webhook URL can be set in
# /etc/default/loveriver-disk-check (for example DISK_ALERT_WEBHOOK_URL=...).
# Exits 1 when any warning or critical threshold is reached.
set -u

if [ -r /etc/default/loveriver-disk-check ]; then
  . /etc/default/loveriver-disk-check
fi

ROOT_WARN_PERCENT=${ROOT_WARN_PERCENT:-80}
ROOT_CRIT_PERCENT=${ROOT_CRIT_PERCENT:-90}
FREE_WARN_MB=${FREE_WARN_MB:-5120}
BINLOG_WARN_MB=${BINLOG_WARN_MB:-2048}
DOCKER_LOG_WARN_MB=${DOCKER_LOG_WARN_MB:-2048}
JOURNAL_WARN_MB=${JOURNAL_WARN_MB:-1024}

alerts=""
add_alert() {
  printf '%s\n' "$1"
  alerts="${alerts}$1; "
}

# Root filesystem.
set -- $(df -Pk / | awk 'NR == 2 { gsub("%", "", $5); printf "%s %s", $5, int($4 / 1024) }')
used_pct=$1
avail_mb=$2
if [ "$used_pct" -ge "$ROOT_CRIT_PERCENT" ]; then
  add_alert "CRIT root disk ${used_pct}% used, ${avail_mb} MB free (limit ${ROOT_CRIT_PERCENT}%)"
elif [ "$used_pct" -ge "$ROOT_WARN_PERCENT" ]; then
  add_alert "WARN root disk ${used_pct}% used, ${avail_mb} MB free (limit ${ROOT_WARN_PERCENT}%)"
elif [ "$avail_mb" -lt "$FREE_WARN_MB" ]; then
  add_alert "WARN root disk ${avail_mb} MB free (below ${FREE_WARN_MB} MB)"
fi

mb_of_files() {
  # Sum file sizes in bytes from stdin and print whole megabytes.
  awk '{ total += $1 } END { printf "%d", total / 1048576 }'
}

binlog_mb=$(find /var/lib/mysql -maxdepth 1 -name 'fiatgodx-bin.*' -type f -printf '%s\n' 2>/dev/null | mb_of_files)
docker_mb=$(find /var/lib/docker/containers -name '*-json.log' -type f -printf '%s\n' 2>/dev/null | mb_of_files)
journal_mb=$(du -sm /var/log/journal 2>/dev/null | awk '{ print $1 + 0 }')
btmp_mb=$(find /var/log/btmp -maxdepth 0 -type f -printf '%s\n' 2>/dev/null | mb_of_files)

if [ "$binlog_mb" -gt "$BINLOG_WARN_MB" ]; then
  add_alert "WARN MariaDB binlog files ${binlog_mb} MB (limit ${BINLOG_WARN_MB} MB)"
fi
if [ "$docker_mb" -gt "$DOCKER_LOG_WARN_MB" ]; then
  add_alert "WARN Docker json logs ${docker_mb} MB (limit ${DOCKER_LOG_WARN_MB} MB)"
fi
if [ "$journal_mb" -gt "$JOURNAL_WARN_MB" ]; then
  add_alert "WARN journal ${journal_mb} MB (limit ${JOURNAL_WARN_MB} MB)"
fi

summary="root=${used_pct}% free=${avail_mb}MB binlog=${binlog_mb}MB docker_logs=${docker_mb}MB journal=${journal_mb}MB btmp=${btmp_mb}MB"

if [ -z "$alerts" ]; then
  echo "OK disk: $summary"
  exit 0
fi

echo "ALERT disk: $summary"

if [ -n "${DISK_ALERT_WEBHOOK_URL:-}" ] && command -v curl >/dev/null 2>&1; then
  text=$(printf '%s' "$alerts" | sed 's/["\\]/ /g')
  payload="{\"text\":\"[loveriver $(hostname)] ${text}\"}"
  if ! curl -fsS -m 10 -H 'Content-Type: application/json' -d "$payload" "$DISK_ALERT_WEBHOOK_URL" >/dev/null 2>&1; then
    echo "WARN disk alert webhook failed" >&2
  fi
fi

exit 1
