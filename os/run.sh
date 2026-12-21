#!/usr/bin/env sh
# Run ByteOS from a repository checkout on the Fusion VM.
set -eu
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
exec python3 "$here/byteos.py" "$@"
