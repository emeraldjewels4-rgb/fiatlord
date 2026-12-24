#!/bin/bash
# Back up the live Loveriver Entangle database.
#
#     /opt/loveriver-entangle/backup.sh
#
# Two callers use this file: loveriver-entangle-backup.timer, which runs it once
# a day, and install.sh, which runs it before an upgrade or a rollback moves
# `current`. Before the daily timer a backup only came with a deploy, so the live
# check's 48-hour backup age check really measured the days since the last
# deploy. One script means the timer and the deploy make the file the same way.
#
# The backup is one `sqlite3 ... VACUUM INTO` copy of prices.sqlite in
# /opt/loveriver-entangle/backups, named loveriver-entangle-YYYYMMDDTHHMMSS.db.
# It is written as <name>.db.part, proven with `PRAGMA quick_check` and the
# price row, and renamed into place only when both pass. The last 5 local
# backups are kept. When BACKUP_COPY_DIR in /etc/loveriver-entangle.env names a
# directory, the new backup is copied there too, and the last 5 mirror copies are
# kept so the share cannot fill up and stop taking copies.
#
# Settings come from /etc/loveriver-entangle.env: DATA_DIR and BACKUP_COPY_DIR.
# ROOT prefixes every path for a test install, like install.sh.
#
# Exit 0 with a line starting "backed up" after a good backup, or with a line
# that no database exists yet. Exit 1 when the backup could not be made or
# proved; the `.part` file is removed and no backup name is left behind.
set -euo pipefail

ROOT="${ROOT:-}"
if [ -n "$ROOT" ]; then
  opt_dir="$ROOT/opt/loveriver-entangle"
  data_dir="$ROOT/var/lib/loveriver-entangle"
  env_file="$ROOT/etc/loveriver-entangle.env"
else
  opt_dir="/opt/loveriver-entangle"
  env_file="/etc/loveriver-entangle.env"
fi

env_file_value() {
  # Print a key from the shared env file (the last assignment wins), or the
  # fallback when the key is missing. A quoted value loses its quotes.
  local key="$1" fallback="$2" raw=""
  if [ -f "$env_file" ]; then
    raw=$(sed -n "s/^[[:space:]]*${key}=//p" "$env_file" | tail -n 1 | tr -d '\r')
  fi
  case "$raw" in
    \"*\") raw=${raw#\"}; raw=${raw%\"} ;;
    \'*\') raw=${raw#\'}; raw=${raw%\'} ;;
  esac
  if [ -z "$raw" ]; then
    printf '%s' "$fallback"
  else
    printf '%s' "$raw"
  fi
}

if [ -z "$ROOT" ]; then
  data_dir=$(env_file_value DATA_DIR /var/lib/loveriver-entangle)
fi
db_path="$data_dir/prices.sqlite"
backup_dir="$opt_dir/backups"
copy_dir=$(env_file_value BACKUP_COPY_DIR "")

# Nothing to back up when the database file does not exist yet: a fresh install
# has no prices to lose, and the daily timer may run before the first write.
if [ ! -f "$db_path" ]; then
  echo "backup.sh: no database at $db_path yet, so no backup was made"
  exit 0
fi

# A setting that is present must be readable: an empty value is a mistake, not
# an off switch, and a relative path would copy the backup somewhere else without
# a word. Leaving the line out keeps backups local.
if [ -f "$env_file" ] && grep -Eq '^[[:space:]]*BACKUP_COPY_DIR=' "$env_file"; then
  if [ -z "$copy_dir" ]; then
    echo "backup.sh: BACKUP_COPY_DIR is empty; remove the line to keep backups local." >&2
    exit 1
  fi
fi
case "$copy_dir" in
  ''|/*) ;;
  *)
    echo "backup.sh: BACKUP_COPY_DIR is not an absolute path: $copy_dir" >&2
    exit 1
    ;;
esac

if ! command -v sqlite3 >/dev/null 2>&1; then
  echo "backup.sh: sqlite3 is not on PATH, so no backup was made." >&2
  echo "backup.sh: install it (apt-get install -y sqlite3) and try again." >&2
  exit 1
fi

mkdir -p "$backup_dir"

# One backup at a time: the daily timer can land on the same second as an
# install.sh backup. Both write different names, but the lock keeps two
# VACUUM INTO copies and the pruning from overlapping. flock is in util-linux;
# if it is missing, carry on without it.
if command -v flock >/dev/null 2>&1; then
  mkdir -p "$opt_dir"
  exec 9>"$opt_dir/backup.lock"
  flock 9
fi

stamp=$(date +%Y%m%dT%H%M%S)
backup_path="$backup_dir/loveriver-entangle-$stamp.db"
# Two backups in one second would name the same file, and VACUUM INTO refuses
# to write over an existing one, so count up until the name is free.
n=1
while [ -e "$backup_path" ]; do
  backup_path="$backup_dir/loveriver-entangle-$stamp-$n.db"
  n=$((n + 1))
done

# Write to a temporary name and rename when the file is whole: a large database
# takes seconds to copy, and the live check reads the newest backup. The `.part`
# suffix keeps it out of the check's `loveriver-entangle-*.db` glob and out of
# pruning.
partial_path="$backup_path.part"
rm -f "$partial_path"
if ! sqlite3 "$db_path" "VACUUM INTO '$partial_path'"; then
  echo "backup.sh: VACUUM INTO backup of $db_path failed." >&2
  rm -f "$partial_path"
  exit 1
fi

# Prove the file before it takes the backup name. A backup that is complete but
# unreadable is not a backup: quick_check walks the whole file, and the price row
# proves the data is in it rather than only the schema. Neither check writes to
# the file.
unproven=""
if ! verified=$(sqlite3 "$partial_path" 'PRAGMA quick_check;' 2>&1); then
  unproven="sqlite3 cannot read it: $verified"
elif [ "$verified" != ok ]; then
  unproven="PRAGMA quick_check said: $verified"
elif ! price_rows=$(sqlite3 "$partial_path" \
    'select count(*) from price_snapshot where id = 1 and length(prices) > 0;' 2>&1); then
  unproven="cannot read the price row: $price_rows"
elif [ "$price_rows" != 1 ]; then
  unproven="$price_rows price row(s) with prices, not 1"
fi
if [ -n "$unproven" ]; then
  echo "backup.sh: $partial_path is not proven: $unproven" >&2
  rm -f "$partial_path"
  exit 1
fi
echo "checked the backup: quick_check ok, the price row is there"

if ! mv -f "$partial_path" "$backup_path"; then
  echo "backup.sh: could not rename $partial_path to $backup_path." >&2
  rm -f "$partial_path"
  exit 1
fi

# Optional off-box copy. BACKUP_COPY_DIR names a mounted share or another disk,
# so a lost disk does not take the backups with it. A configured directory that
# cannot take the file fails the run: operator asked for a copy that survives
# this host.
if [ -n "$copy_dir" ]; then
  copy_name=$(basename "$backup_path")
  if [ ! -d "$copy_dir" ]; then
    echo "backup.sh: BACKUP_COPY_DIR is $copy_dir, but that directory is not there." >&2
    echo "backup.sh: mount it, or clear BACKUP_COPY_DIR in $env_file." >&2
    exit 1
  fi
  if ! cp -p "$backup_path" "$copy_dir/$copy_name"; then
    echo "backup.sh: could not copy $backup_path to $copy_dir." >&2
    exit 1
  fi
  if [ ! -s "$copy_dir/$copy_name" ]; then
    echo "backup.sh: $copy_dir/$copy_name is empty after the copy." >&2
    exit 1
  fi
  echo "copied the backup to $copy_dir/$copy_name"

  # Keep the mirror small too: without this the daily timer fills the share and
  # the copy stops. Only the files this script names are pruned, and only in
  # the top directory; anything else on the share is left alone.
  #
  # Edge cases handled:
  #   - Exactly 5 or fewer files: tail -n +6 produces no output, nothing pruned.
  #   - The just-copied file is always the newest (sorted first), so it never
  #     appears in the tail -n +6 list. The [ "$old" = "$copy_name" ] guard is
  #     redundant but harmless.
  #   - A concurrent backup (protected by flock above) cannot overlap pruning.
  #   - Files not matching loveriver-entangle-*.db are never touched.
  #   - If the copy fails, the script exits before reaching this point, so no
  #     stale mirror pruning happens on a failed copy.
  #   - The while loop runs in a subshell (piped from find|sort|tail), so no
  #     variables set inside it leak out. Only rm -f is called, which is safe.
  find "$copy_dir" -maxdepth 1 -name 'loveriver-entangle-*.db' -printf '%f\n' \
    | sort -r \
    | tail -n +6 \
    | while IFS= read -r old; do
        [ "$old" = "$copy_name" ] && continue
        rm -f "$copy_dir/$old"
      done
fi

# Keep the last 5 backups; remove older ones by timestamp name. The copy above
# comes first, so pruning can never take the backup this run just took before it
# reaches the mirror, and the fresh file is never a prune target.
#
# Edge cases handled:
#   - Exactly 5 or fewer files: tail -n +6 produces no output, nothing pruned.
#   - The just-created backup is always the newest (sorted first), so it never
#     appears in the tail -n +6 list. The guard is redundant but harmless.
#   - flock (above) serialises concurrent runs, so two prunes cannot overlap.
#   - The .part file is never pruned (glob is *.db, not *.part).
#   - If the backup or copy fails, the script exits before this point (set -e),
#     so no pruning happens on a failed backup.
#   - The while loop runs in a subshell (piped from find|sort|tail), so no
#     variables leak. Only rm -f is called, which is safe even if a file
#     disappeared between find and rm.
find "$backup_dir" -name 'loveriver-entangle-*.db' -printf '%f\n' \
  | sort -r \
  | tail -n +6 \
  | while IFS= read -r old; do
      [ "$backup_dir/$old" = "$backup_path" ] && continue
      rm -f "$backup_dir/$old"
    done

echo "backed up $db_path to $backup_path"
