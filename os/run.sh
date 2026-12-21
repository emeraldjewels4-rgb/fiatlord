#!/usr/bin/env sh
# Run ByteOS from a repository checkout on the Fusion VM.
set -eu
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
cd "$here/.."
exec python3 -m fusion fusion/examples/byteos.fusion
