#!/bin/sh
# Install ByteOS for the current user on Linux, macOS or Git Bash.
set -eu

case "$0" in
    */*) script_dir=${0%/*} ;;
    *) script_dir=. ;;
esac
here=$(CDPATH= cd -- "$script_dir" && pwd)

if command -v python3 >/dev/null 2>&1; then
    python=python3
elif command -v python >/dev/null 2>&1; then
    python=python
else
    echo "ByteOS installer needs Python 3.10 or newer." >&2
    exit 1
fi

exec "$python" "$here/install.py" "$@"
