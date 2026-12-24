#!/bin/sh
set -eu
cd /home/administrator/fiatlord/database/deploy/single-server
set -a
. ../secrets.env
set +a
exec .venv/bin/python loveriver_snapshot.py
