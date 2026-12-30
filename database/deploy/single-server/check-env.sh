#!/bin/sh
# Check that the required Compose variables are present and non-empty.
# Never prints variable values.
# Usage: sh check-env.sh [path-to-secrets.env]
set -u

here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
file=${1:-"$here/../secrets.env"}
failures=0

if [ ! -r "$file" ]; then
  echo "FAIL environment file is not readable: $file"
  exit 1
fi

get_value() {
  key=$1
  raw=$(sed -n "s/^[[:space:]]*${key}[[:space:]]*=//p" "$file" | tail -n 1 | tr -d '\r')
  raw=$(printf '%s' "$raw" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')
  case "$raw" in
    \"*\") raw=${raw#\"}; raw=${raw%\"} ;;
    \'*\') raw=${raw#\'}; raw=${raw%\'} ;;
  esac
  printf '%s' "$raw"
}

for key in PGUSER PGPASSWORD POSTGRES_PASSWORD; do
  if [ -n "$(get_value "$key")" ]; then
    echo "PASS $key is set"
  else
    echo "FAIL $key is missing or blank"
    failures=$((failures + 1))
  fi
done

mode=$(stat -c %a "$file" 2>/dev/null || echo unknown)
case "$mode" in
  600|400) echo "PASS secrets file mode $mode" ;;
  *) echo "WARN secrets file mode $mode (expected 600)" ;;
esac

[ "$failures" -eq 0 ]
