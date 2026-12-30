#!/bin/sh
# Reinstall the snapshot scripts, limit checks and systemd units on the
# Database Mart server. Run from the repository checkout on the server as root:
#   cd database/deploy/single-server && sudo ./install-systemd-units.sh
set -eu

here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
target=/home/administrator/fiatlord/database/deploy/single-server

if [ "$here" != "$target" ]; then
    install -m 755 -o administrator -g administrator \
        "$here/run-snapshot.sh" \
        "$here/run-loveriver-snapshot.sh" \
        "$here/stack-up.sh" \
        "$here/wait-stack-healthy.sh" \
        "$here/check-vps-limits.sh" \
        "$here/check-disk.sh" \
        "$here/check-env.sh" \
        "$here/apply-vps-limits.sh" \
        "$target/"
    install -m 644 -o administrator -g administrator \
        "$here/loveriver_snapshot.py" \
        "$target/"
fi

install -m 644 \
    "$here/systemd/loveriver-snapshot.service" \
    "$here/systemd/loveriver-snapshot.timer" \
    "$here/systemd/loveriver-node-snapshot.service" \
    "$here/systemd/loveriver-node-snapshot.timer" \
    "$here/systemd/loveriver-stack.service" \
    "$here/systemd/loveriver-limits-check.service" \
    "$here/systemd/loveriver-limits-check.timer" \
    "$here/systemd/loveriver-disk-check.service" \
    "$here/systemd/loveriver-disk-check.timer" \
    /etc/systemd/system/

systemctl daemon-reload
systemctl enable --now loveriver-stack.service
systemctl enable --now loveriver-snapshot.timer loveriver-node-snapshot.timer
systemctl enable --now loveriver-limits-check.timer loveriver-disk-check.timer
systemctl start loveriver-snapshot.service loveriver-node-snapshot.service
