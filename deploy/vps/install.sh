#!/usr/bin/env bash
# Install or upgrade the self-hosted Loveriver Entangle host.
#
# Run from an extracted bundle, as root:
#
#     sudo ./install.sh
#
# The SQLite snapshot lives in /var/lib/loveriver-entangle and is never touched here, so
# re-running this after a new bundle is the upgrade path. /etc/loveriver-entangle.env is
# created once and then left alone. Re-running it with the bundle that is
# already current copies nothing and exits 0.
#
# Testing without touching the host: set ROOT to a writable directory. Nothing
# is then installed system-wide, no user is created and systemctl is skipped:
#
#     ROOT=/tmp/loveriver-entangle-test NODE_BIN=/usr/local/bin/node ./install.sh
#
# A prefixed install also skips the post-restart health check. FORCE_HEALTH=1
# runs it anyway, which is how build/check_vps_install.py tests the check.
#
# Roll back to the previous release:
#
#     sudo ./install.sh --rollback
#
# Force a clean re-install (removes stale releases, backups and state):
#
#     sudo ./install.sh --reinstall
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

# Parse the optional flags.
ROLLBACK=0
REINSTALL=0
for arg in "$@"; do
  case "$arg" in
    --rollback) ROLLBACK=1 ;;
    --reinstall) REINSTALL=1 ;;
    *)
      echo "unknown argument: $arg" >&2
      exit 1
      ;;
  esac
done

opt_dir="$ROOT/opt/loveriver-entangle"
releases_dir="$opt_dir/releases"
current_link="$opt_dir/current"
previous_link="$opt_dir/previous"
data_dir="$ROOT/var/lib/loveriver-entangle"
etc_dir="$ROOT/etc"
env_file="$ROOT/etc/loveriver-entangle.env"
systemd_dir="$ROOT/etc/systemd/system"

schema_value() {
  # Print a BUILD.json field value (empty if absent or unreadable).
  "$node_bin" -e '
    const fs = require("fs");
    try {
      const b = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      process.stdout.write(String(b[process.argv[2]] ?? ""));
    } catch (e) {
      process.stdout.write("");
    }
  ' "$1" "$2" 2>/dev/null || true
}

is_schema_changed_flag() {
  case "$1" in
    true|True|TRUE|1|yes|Yes|YES|changed|breaking|bump) return 0 ;;
    *) return 1 ;;
  esac
}

schema_changed() {
  # Refuse rollback when a release says its schema changed.
  local build="$1/BUILD.json"
  [ -f "$build" ] || return 1
  for key in schemaChanged schema_changed schemaBump breakingSchema dbSchemaChanged schema; do
    local val
    val=$(schema_value "$build" "$key")
    if is_schema_changed_flag "$val"; then
      return 0
    fi
  done
  return 1
}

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

health_enabled() {
  # A prefixed install has no service to restart, so it skips the check unless
  # FORCE_HEALTH=1 asks for it (the install check does that). Node is already
  # required, so a real install always runs the check: no curl, no quiet skip.
  if [ -n "$ROOT" ] && [ "${FORCE_HEALTH:-0}" != "1" ]; then
    return 1
  fi
  return 0
}

health_worker() {
  # Print the worker stamp /api/version reports, or nothing when nothing
  # answers on that URL within 2 s. Node's own fetch keeps the check free of
  # extra tools on the host.
  "$node_bin" --input-type=module -e '
    try {
      const response = await fetch(process.argv[1], {
        signal: AbortSignal.timeout(2000),
      });
      if (!response.ok) process.exit(0);
      const body = await response.json();
      process.stdout.write(String(body.worker ?? ""));
    } catch {}
  ' "$1" 2>/dev/null || true
}

check_health() {
  # The process that answers /api/version must be the release named here. A
  # restart that did not happen leaves the old process answering, so the worker
  # stamp must match -- a 200 alone is not proof. The port comes from
  # /etc/loveriver-entangle.env, because install.sh writes that file once and the operator
  # may change PORT afterwards.
  local release="$1" expected seen="" url
  expected=$(schema_value "$release/BUILD.json" worker)
  url="http://127.0.0.1:$(env_file_value PORT 8787)/api/version"
  if [ -z "$expected" ]; then
    echo "health check: $release/BUILD.json has no worker stamp; checking $url only." >&2
  fi
  for _ in $(seq 1 20); do
    seen=$(health_worker "$url")
    if [ -n "$seen" ] && { [ -z "$expected" ] || [ "$seen" = "$expected" ]; }; then
      echo "health check passed: $url reports worker $seen."
      return 0
    fi
    sleep 0.5
  done
  echo "health check did not pass: $url reports worker ${seen:-<none>}, the release is ${expected:-<any>}." >&2
  echo "An old process may still be serving; check journalctl -u loveriver-entangle." >&2
  return 1
}

restart_service() {
  # Restart the unit. A prefixed test install has no service to touch.
  if [ -z "$ROOT" ] && command -v systemctl >/dev/null 2>&1; then
    systemctl restart loveriver-entangle
    return
  fi
  return 0
}

backup_database() {
  # Pre-switch backup through the same script the daily timer runs, so a deploy
  # and the timer can never disagree about what a backup is. The bundle's own
  # script is used so a rollback does not depend on an older installed copy.
  # On a prefixed (test) install ROOT reaches the script through the env.
  if ! ROOT="$ROOT" bash "$here/backup.sh"; then
    echo "install.sh: the pre-switch backup did not finish, so current was not switched." >&2
    return 1
  fi
}

record_failure() {
  # Leave the same trace loveriver-entangle-alert.service writes, so a failed restart or
  # health check is visible on the host without reading the journal. The Slack
  # webhook is read from the shared env file, the same value the live check uses,
  # so a failed deploy or rollback also leaves the box.
  if ! LOVERIVER_ENTANGLE_DATA_DIR="$data_dir" \
       LIVE_CHECK_SLACK_WEBHOOK="$(env_file_value LIVE_CHECK_SLACK_WEBHOOK '')" \
       "$opt_dir/report-failure.sh" "$1"; then
    echo "install.sh: could not record the failure in $data_dir/failures.log" >&2
  fi
}

clear_failure_trace() {
  # The release that is current now passed its check, so an older failure is no
  # longer current. The history stays in failures.log.
  if [ -f "$data_dir/FAILED" ]; then
    rm -f "$data_dir/FAILED"
    printf '%s install.sh: cleared the failure marker; %s is healthy\n' \
      "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$(readlink -f "$current_link")" \
      >>"$data_dir/failures.log"
  fi
}

revert_failed_install() {
  # An upgrade that did not restart or answer must not stay live. Put current
  # back on the release that ran before this install, restart, and check that
  # release, before the caller exits non-zero.
  local reason="$1" target="$old_target"
  if [ -z "$target" ] || [ "$target" = "$release_dir" ] || [ ! -d "$target" ]; then
    echo "install.sh: $reason, and there is no earlier release to return to." >&2
    echo "install.sh: $release_dir is still current; fix it, or run install.sh --rollback." >&2
    return 1
  fi
  echo "install.sh: $reason; reverting to $target." >&2
  local tmp_cur tmp_prev
  tmp_cur="$opt_dir/.current.new.$$"
  tmp_prev="$opt_dir/.previous.new.$$"
  ln -sfn "$target" "$tmp_cur"
  mv -Tf "$tmp_cur" "$current_link"
  ln -sfn "$release_dir" "$tmp_prev"
  mv -Tf "$tmp_prev" "$previous_link"
  if ! restart_service; then
    echo "install.sh: the service did not restart on $target either." >&2
    return 1
  fi
  if health_enabled && ! check_health "$target"; then
    echo "install.sh: $target did not answer its health check either." >&2
    return 1
  fi
  echo "install.sh: current is back on $target; the failed release is $release_dir." >&2
  echo "install.sh: fix the bundle and run install.sh again." >&2
  return 0
}

schema_versions_differ() {
  local cur="$1" prev="$2"
  local cur_ver prev_ver
  for key in schemaVersion schema_version dbSchema schema; do
    cur_ver=$(schema_value "$cur/BUILD.json" "$key")
    prev_ver=$(schema_value "$prev/BUILD.json" "$key")
    if [ -n "$cur_ver" ] && [ -n "$prev_ver" ] && [ "$cur_ver" != "$prev_ver" ]; then
      # Only treat as a schema change when the values look like versions/ids,
      # not the "changed" flags already handled above.
      if ! is_schema_changed_flag "$cur_ver" && ! is_schema_changed_flag "$prev_ver"; then
        return 0
      fi
    fi
  done
  return 1
}

do_rollback() {
  if [ ! -L "$current_link" ]; then
    echo "no current release to roll back from" >&2
    exit 1
  fi
  if [ ! -L "$previous_link" ]; then
    echo "no previous release to roll back to" >&2
    exit 1
  fi
  local current_target previous_target
  current_target=$(readlink -f "$current_link")
  previous_target=$(readlink -f "$previous_link")
  if [ -z "$previous_target" ] || [ ! -d "$previous_target" ]; then
    echo "previous release directory is missing: $previous_target" >&2
    exit 1
  fi
  if [ "$current_target" = "$previous_target" ]; then
    echo "current and previous release are the same; nothing to roll back" >&2
    exit 1
  fi

  # Refuse when either release says the schema changed, or their schema
  # versions disagree, because the shared SQLite row may not be readable.
  if schema_changed "$previous_target" || schema_changed "$current_target"; then
    echo "rollback refused: a release reports a schema change; the shared SQLite row may not be readable by the older code." >&2
    exit 1
  fi
  if schema_versions_differ "$current_target" "$previous_target"; then
    echo "rollback refused: the releases disagree on schema version; the shared SQLite row may not be readable." >&2
    exit 1
  fi

  # Back up the live database before swapping the symlinks, so a rollback
  # never silently discards data it could not back up.
  backup_database

  # Swap the two symlinks. Nothing is deleted.
  local tmp_prev tmp_cur
  tmp_prev="$opt_dir/.previous.new.$$"
  tmp_cur="$opt_dir/.current.new.$$"
  ln -sfn "$current_target" "$tmp_prev"
  mv -Tf "$tmp_prev" "$previous_link"
  ln -sfn "$previous_target" "$tmp_cur"
  mv -Tf "$tmp_cur" "$current_link"

  echo "rolled back: current -> $previous_target"

  # Restart, then prove the release that is current now answers on the port
  # from /etc/loveriver-entangle.env with its own worker stamp.
  if [ -z "$ROOT" ]; then
    if command -v systemctl >/dev/null 2>&1; then
      if ! systemctl restart loveriver-entangle; then
        record_failure "loveriver-entangle did not restart after rolling back to $previous_target"
        exit 1
      fi
    else
      echo "rollback: systemctl not found; restart the service yourself." >&2
    fi
  fi

  if health_enabled; then
    if ! check_health "$previous_target"; then
      record_failure "the rollback release $previous_target did not answer its health check"
      echo "rollback: health check did not pass" >&2
      exit 1
    fi
  else
    echo "rollback: health check skipped (prefixed install)."
  fi

  clear_failure_trace
}

# Verify the bundle's build identity before touching the host: BUILD.json's
# indexSha256 must match the sha256 of the shipped shell. A mismatch means a
# corrupted or mixed bundle, so refuse to proceed instead of installing it.
verify_identity() {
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
}

if [ "$ROLLBACK" -eq 1 ]; then
  do_rollback
  exit 0
fi

verify_identity

# Ownership: a real install runs as root and uses the service account; a
# prefixed test install runs as the current user.
if [ -z "$ROOT" ]; then
  code_owner=(-o root -g root)
  data_owner=(-o loveriver-entangle -g loveriver-entangle)
  env_owner=(-o root -g loveriver-entangle)
else
  code_owner=()
  data_owner=()
  env_owner=()
fi

if [ -z "$ROOT" ] && ! id -u loveriver-entangle >/dev/null 2>&1; then
  useradd --system --home-dir /opt/loveriver-entangle --shell /usr/sbin/nologin loveriver-entangle
fi

mkdir -p "$opt_dir" "$releases_dir" "$data_dir" "$etc_dir" "$systemd_dir"
chmod 0755 "$opt_dir"
chmod 0750 "$data_dir"
# The service runs as loveriver-entangle, so the data directory must be owned by it.
if [ -z "$ROOT" ]; then
  chown loveriver-entangle:loveriver-entangle "$data_dir"
fi

# The failure recorder sits at a fixed path, outside any release: the alert unit
# must be able to run it when `current` is the thing that is broken.
install -m 0755 "${code_owner[@]}" "$here/report-failure.sh" "$opt_dir/report-failure.sh"

# The live check sits beside it for the same reason: the timer must be able to run
# it whatever `current` points at, and it must survive a rollback.
install -m 0755 "${code_owner[@]}" "$here/live-check.sh" "$opt_dir/live-check.sh"

# The backup script sits beside them for the same reason: the daily timer and a
# deploy both run it, whatever `current` points at, and it survives a rollback.
install -m 0755 "${code_owner[@]}" "$here/backup.sh" "$opt_dir/backup.sh"

# Build id for this release: worker stamp plus asset id, so two different
# bundles never share a release directory.
build_stamp_id=$("$node_bin" -e '
  const fs = require("fs");
  const b = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  process.stdout.write((b.worker || "unknown") + "-" + (b.assets || "unknown"));
' "$here/BUILD.json" 2>/dev/null || true)
# The id must cover every file, not only BUILD.json. Two bundles can share a
# stamp while their worker or page differs, and landing such a bundle on the
# directory `previous` names would replace that tree before the backup runs.
build_hash=$(
  cd "$here" \
    && find . -type f -print0 \
    | sort -z \
    | xargs -0 sha256sum \
    | sha256sum \
    | awk '{print substr($1,1,8)}'
) || build_hash=""
if [ -z "$build_stamp_id" ] || [ -z "$build_hash" ]; then
  build_id="release-$(date +%s)"
else
  build_id="${build_stamp_id}-${build_hash}"
fi
build_id=$(printf '%s' "$build_id" | tr -c 'A-Za-z0-9._-' '-')
release_dir="$releases_dir/$build_id"

# A clean re-install removes stale state, but only the parts that are safe to
# remove before the new release is proven: old releases that are neither current
# nor previous, and the failure trace. The current and previous symlinks stay
# in place so rollback still works, and backups are kept until the new release
# has passed its health check (see the deferred cleanup below).
if [ "$REINSTALL" -eq 1 ]; then
  echo "reinstall: cleaning stale state..."
  # Remove old releases except current and previous (and the one being created).
  current_target=""
  previous_target=""
  if [ -L "$current_link" ]; then
    current_target=$(readlink -f "$current_link" || true)
  fi
  if [ -L "$previous_link" ]; then
    previous_target=$(readlink -f "$previous_link" || true)
  fi
  if [ -d "$releases_dir" ]; then
    for d in "$releases_dir"/*/; do
      [ -d "$d" ] || continue
      resolved=$(cd "$d" && pwd -P)
      if [ "$resolved" = "$current_target" ]; then continue; fi
      if [ -n "$previous_target" ] && [ "$resolved" = "$previous_target" ]; then continue; fi
      if [ "$resolved" = "$release_dir" ]; then continue; fi
      rm -rf "$d"
    done
  fi
  # Clear the failure trace.
  rm -f "$data_dir/FAILED"
  echo "reinstall: stale state cleaned."
fi

# Reinstalling the bundle that is already current must not delete the live
# release and copy it back: exit before staging anything. Skip this check on a
# clean re-install, which preserves the current symlink for rollback.
if [ "$REINSTALL" -eq 0 ] && [ -L "$current_link" ] \
  && [ "$(readlink -f "$current_link")" = "$release_dir" ] \
  && cmp -s "$here/BUILD.json" "$release_dir/BUILD.json"; then
  echo "already installed: $release_dir is current."
  echo "nothing was copied and the service was not restarted."
  echo "  systemctl restart loveriver-entangle   (or $opt_dir/current/install.sh --rollback)"
  exit 0
fi

# Stage this bundle as a new release beside the others.
rm -rf "$release_dir"
mkdir -p "$release_dir"
if ! cp -a "$here"/. "$release_dir"/; then
  rm -rf "$release_dir"
  echo "install.sh: could not copy the bundle into $release_dir" >&2
  exit 1
fi
chmod 0755 "$release_dir/install.sh"
# cp -a preserves the ownership of the extracted bundle, which is not root on a
# real install. Fix it so the service user can read the release tree.
if [ -z "$ROOT" ]; then
  chown -R root:root "$release_dir"
  find "$release_dir/public" -type d -exec chmod 0755 {} +
  find "$release_dir/public" -type f -exec chmod 0644 {} +
fi

# Remember the release we are replacing, so rollback and a failed upgrade can
# return to it. The `previous` link is repointed only after the backup
# succeeds: a refused install must leave the rollback target where it was.
old_target=""
if [ -L "$current_link" ]; then
  old_target=$(readlink -f "$current_link" || true)
fi

# Back up the live SQLite database before switching current. A failure here
# leaves the old release running and exits non-zero, so an upgrade never
# silently overwrites data it could not back up first.
backup_database

if [ -n "$old_target" ] && [ "$old_target" != "$release_dir" ]; then
  ln -sfn "$old_target" "$previous_link"
fi

# Switch current to the new release with a single rename.
tmp_link="$opt_dir/.current.new.$$"
ln -sfn "$release_dir" "$tmp_link"
mv -Tf "$tmp_link" "$current_link"

# Shared env file: written once, then left alone.
if [ ! -f "$env_file" ]; then
  install -m 0640 "${env_owner[@]}" "$release_dir/env.example" "$env_file"
fi

# Shared units: loveriver-entangle.service points at current so a switch needs no unit
# edit; OnFailure= pulls in the alert unit that records a failed start.
install -m 0644 "${code_owner[@]}" "$release_dir/loveriver-entangle.service" "$systemd_dir/loveriver-entangle.service"
install -m 0644 "${code_owner[@]}" "$release_dir/loveriver-entangle-alert.service" "$systemd_dir/loveriver-entangle-alert.service"
# The live check runs on its own timer, not on a push: GitHub's schedule fires only
# a small fraction of its ticks.
install -m 0644 "${code_owner[@]}" "$release_dir/loveriver-entangle-live-check.service" "$systemd_dir/loveriver-entangle-live-check.service"
install -m 0644 "${code_owner[@]}" "$release_dir/loveriver-entangle-live-check.timer" "$systemd_dir/loveriver-entangle-live-check.timer"
# Daily backup: without a timer a backup only came with a deploy, so the live
# check's 48-hour backup age limit measured the days since the last deploy.
install -m 0644 "${code_owner[@]}" "$release_dir/loveriver-entangle-backup.service" "$systemd_dir/loveriver-entangle-backup.service"
install -m 0644 "${code_owner[@]}" "$release_dir/loveriver-entangle-backup.timer" "$systemd_dir/loveriver-entangle-backup.timer"

# A prefixed test install must never touch the host's systemd.
if [ -z "$ROOT" ] && command -v systemctl >/dev/null 2>&1; then
  systemctl daemon-reload
  systemctl enable loveriver-entangle >/dev/null
  # A timer that will not start is not a reason to fail a deploy that answered its
  # health check, so say so and carry on.
  if ! systemctl enable --now loveriver-entangle-live-check.timer >/dev/null 2>&1; then
    echo "warning: could not enable loveriver-entangle-live-check.timer; run it by hand:" >&2
    echo "  sudo systemctl enable --now loveriver-entangle-live-check.timer" >&2
  fi
  if ! systemctl enable --now loveriver-entangle-backup.timer >/dev/null 2>&1; then
    echo "warning: could not enable loveriver-entangle-backup.timer; run it by hand:" >&2
    echo "  sudo systemctl enable --now loveriver-entangle-backup.timer" >&2
  fi
  if ! systemctl restart loveriver-entangle; then
    record_failure "loveriver-entangle did not restart after switching to $release_dir"
    revert_failed_install "the service did not restart after the switch" || true
    exit 1
  fi
else
  echo "skipping service registration (test install, or systemctl not found)."
fi

# Prove the process that answers is this release: the port comes from the
# shared env file, and the worker stamp must be the one in BUILD.json. A failed
# upgrade must not stay live, so put the earlier release back first.
if health_enabled; then
  if ! check_health "$release_dir"; then
    record_failure "the new release $release_dir did not answer its health check"
    revert_failed_install "the new release did not answer its health check" || true
    exit 1
  fi
else
  echo "skipping the health check (prefixed install)."
fi

# Deferred reinstall cleanup: now that the new release has passed its health
# check, remove old backups while keeping at least the most recent one. The
# current and previous symlinks were preserved for rollback and remain in place.
if [ "$REINSTALL" -eq 1 ] && [ -d "$opt_dir/backups" ]; then
  # Keep the most recent backup; remove the rest.
  newest_backup=""
  for f in "$opt_dir/backups"/loveriver-entangle-*.db; do
    [ -f "$f" ] || continue
    if [ -z "$newest_backup" ] || [ "$f" \> "$newest_backup" ]; then
      newest_backup="$f"
    fi
  done
  for f in "$opt_dir/backups"/loveriver-entangle-*.db; do
    [ -f "$f" ] || continue
    if [ "$f" != "$newest_backup" ]; then
      rm -f "$f"
      rm -f "$f.part"
    fi
  done
  rm -f "$opt_dir/backups"/loveriver-entangle-*.part
  echo "reinstall: old backups removed, most recent preserved."
fi

# Prune to the last two releases after a successful restart and health check.
# Only releases that are current or previous are kept; everything else is
# removed so the disk does not fill up with old bundles.
#
# Edge cases handled:
#   - If there is no previous release (first install or after --reinstall),
#     only current is kept and all others are removed.
#   - The current and previous symlinks are resolved to absolute paths before
#     comparison, so a symlink that points to a relative path still matches.
#   - A directory that disappeared between the glob and the rm (concurrent
#     cleanup) is skipped by the [ -d "$d" ] || continue guard.
#   - This runs only after a successful restart and health check, so a failed
#     deploy never prunes the release it just tried to install.
#   - The --reinstall path removes old releases (except current and previous)
#     before the install; this prune handles any remaining stale releases.
current_target=$(readlink -f "$current_link")
previous_target=""
if [ -L "$previous_link" ]; then
  previous_target=$(readlink -f "$previous_link" || true)
fi
for d in "$releases_dir"/*/; do
  [ -d "$d" ] || continue
  resolved=$(cd "$d" && pwd -P)
  if [ "$resolved" = "$current_target" ]; then continue; fi
  if [ -n "$previous_target" ] && [ "$resolved" = "$previous_target" ]; then continue; fi
  rm -rf "$d"
done

# This release answered its check, so clear the marker an earlier failed deploy
# left behind.
clear_failure_trace

echo
echo "installed release $build_id to ${ROOT:-/}."
if [ -n "$ROOT" ]; then
  echo "test install; run the host with:"
  echo "  PORT=8787 HOST=127.0.0.1 DATA_DIR=$data_dir PUBLIC_DIR=$opt_dir/current/public $node_bin $opt_dir/current/server.mjs"
fi
echo "next (real install):"
echo "  systemctl status loveriver-entangle --no-pager"
echo "  systemctl list-timers loveriver-entangle-live-check.timer --no-pager"
echo "  systemctl list-timers loveriver-entangle-backup.timer --no-pager"
echo "  sudo $opt_dir/live-check.sh   (run the live check now)"
echo "  sudo $opt_dir/backup.sh   (take a database backup now)"
echo "  journalctl -u loveriver-entangle -n 50 --no-pager"
echo "  nginx: copy nginx.conf, set server_name, enable the site, run certbot"
echo "rollback:"
echo "  sudo $opt_dir/current/install.sh --rollback   (or the previous release's install.sh)"
