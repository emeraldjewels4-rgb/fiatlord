#!/bin/bash
# Rebuild the embedded repository archive in install-debian-one-file.sh.
# The archive is owned by root:root, with directories 755 and files 644/755.
# The script also updates the SHA256 digest checked by the installer.
set -Eeuo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
DATABASE_DIR=$(cd -- "$SCRIPT_DIR/.." && pwd)
REPO_ROOT=$(cd -- "$DATABASE_DIR/.." && pwd)
INSTALLER=$SCRIPT_DIR/install-debian-one-file.sh
SELF_NAME=$(basename -- "${BASH_SOURCE[0]}")

[ -f "$INSTALLER" ] || { printf 'missing installer: %s\n' "$INSTALLER" >&2; exit 1; }

TMP_DIR=$(mktemp -d)
cleanup() { rm -rf -- "$TMP_DIR"; }
trap cleanup EXIT
ARCHIVE=$TMP_DIR/bundle.tar.gz

(
  cd "$REPO_ROOT"
  tar \
    --exclude=./database/deploy/install-debian-one-file.sh \
    --exclude="./database/deploy/$SELF_NAME" \
    --exclude=./database/deploy/secrets.env.example \
    --exclude='*/__pycache__' \
    --exclude='*.pyc' \
    --owner=0 --group=0 --mode=u=rwX,go=rX \
    -czf "$ARCHIVE" ./database
)

python3 - "$ARCHIVE" "$INSTALLER" <<'PY'
import base64
import hashlib
import pathlib
import re
import sys

archive_path = pathlib.Path(sys.argv[1])
installer_path = pathlib.Path(sys.argv[2])
data = archive_path.read_bytes()
digest = hashlib.sha256(data).hexdigest()
encoded = base64.encodebytes(data).decode("ascii").rstrip("\n")

lines = installer_path.read_text().splitlines()
start = lines.index("# __ARCHIVE_BEGIN__")
end = lines.index("# __ARCHIVE_END__")
if end <= start:
    raise SystemExit("archive markers are out of order")
text = "\n".join(lines[:start + 1] + encoded.splitlines() + lines[end:]) + "\n"
text, count = re.subn(
    r"(printf '%s  %s\\n' ')[0-9a-f]{64}(')",
    r"\g<1>" + digest + r"\g<2>",
    text,
)
if count != 1:
    raise SystemExit(f"expected one installer digest line, found {count}")
installer_path.write_text(text)
print(f"archive_size: {len(data)}")
print(f"sha256: {digest}")
PY
