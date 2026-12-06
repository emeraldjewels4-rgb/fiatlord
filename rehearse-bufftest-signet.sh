#!/usr/bin/env bash
#
# Rehearse the BUFFTEST etch on signet with stock `ord` and record what the
# wallet actually builds: commit and reveal vsize, weight and fee, plus the
# reveal's witness. Prints one markdown table at the end that you can paste
# back. It does not edit any document and it never touches mainnet.
#
# What it needs, outside this script:
#   * a synced signet bitcoind            (bitcoin-cli -signet getblockchaininfo)
#   * ord on PATH, with `wallet batch`   (ord --version)
#   * jq and awk
#   * ~20,000 signet sats that are yours to spend
#
# Funding: if your signet node has a funded wallet, this script sends the
# sats itself. Otherwise it prints the taproot address and waits while you
# fund it from a signet faucet. FEE_RATE is sat/vB; 1 keeps the cost trivial.
#
# Usage:
#   bash rehearse-bufftest-signet.sh
#   FEE_RATE=1 POLL=10 bash rehearse-bufftest-signet.sh
#   ORD_DIR=/tmp/bt2 OUT=$HOME/bufftest.md bash rehearse-bufftest-signet.sh
#
# The batch command holds the terminal for about six blocks (~1 hour) while
# it waits for the commit to mature, so this script runs it in the background
# and polls bitcoind. If you Ctrl-C this script, `ord wallet batch` keeps its
# own state: resume it with `ord wallet resume` rather than re-running batch.

set -euo pipefail

RUNE_NAME=${RUNE_NAME:-BUFFTEST}
SYMBOL=${SYMBOL:-ᛒ}
FEE_RATE=${FEE_RATE:-2}
POSTAGE=${POSTAGE:-1000}
PREMINE=${PREMINE:-999999999}
SUPPLY=${SUPPLY:-9999999999}
MINT_AMOUNT=${MINT_AMOUNT:-9000}
MINT_CAP=${MINT_CAP:-1000000}
FUND_SATS=${FUND_SATS:-20000}

ORD_DIR=${ORD_DIR:-${TMPDIR:-/tmp}/bufftest-signet}
WORK=${WORK:-$ORD_DIR/work}
OUT=${OUT:-bufftest-measurements.md}
POLL=${POLL:-15}
REVEAL_TIMEOUT=${REVEAL_TIMEOUT:-14400}
COMMIT_TIMEOUT=${COMMIT_TIMEOUT:-1800}

BTCP="-signet"
ORD_EXTRA=()
if [ -n "${BITCOIN_RPC_URL:-}" ]; then ORD_EXTRA+=(--bitcoin-rpc-url "$BITCOIN_RPC_URL"); fi
if [ -n "${BITCOIN_RPC_USERNAME:-}" ]; then ORD_EXTRA+=(--bitcoin-rpc-username "$BITCOIN_RPC_USERNAME"); fi
if [ -n "${BITCOIN_RPC_PASSWORD:-}" ]; then ORD_EXTRA+=(--bitcoin-rpc-password "$BITCOIN_RPC_PASSWORD"); fi
if [ -n "${COOKIE_FILE:-}" ]; then ORD_EXTRA+=(--cookie-file "$COOKIE_FILE"); fi

btc() { bitcoin-cli $BTCP "$@"; }
ordr() { ord --chain signet --datadir "$ORD_DIR" --index-runes ${ORD_EXTRA[@]+"${ORD_EXTRA[@]}"} "$@"; }

stage() { printf '\n== %s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }
sats() { awk -v b="$1" 'BEGIN { printf "%d", (b * 100000000) + 0.5 }'; }
ratio() { awk -v a="$1" -v b="$2" 'BEGIN { if (b > 0) printf "%.2f", a / b; else printf "n/a" }'; }
bytes() { printf '%d' $(( ${#1} / 2 )); }

stage "Preflight"
for bin in ord bitcoin-cli jq awk; do
  command -v "$bin" >/dev/null 2>&1 || die "$bin is not on PATH"
done

INFO=$(btc getblockchaininfo) || die "bitcoin-cli -signet failed; is signet bitcoind running?"
HEIGHT=$(jq -r '.blocks' <<<"$INFO")
IBD=$(jq -r '.initialblockdownload' <<<"$INFO")
PROGRESS=$(jq -r '.verificationprogress' <<<"$INFO")
printf 'signet height %s, verificationprogress %s, initialblockdownload %s\n' \
  "$HEIGHT" "$PROGRESS" "$IBD"
[ "$IBD" = "false" ] || die "signet node is still in initial block download"

# Rune::minimum_at_height(signet, h): first_rune_height is 0 for signet, and
# the minimum reaches 0 at height 209,999, so any name is etchable after that.
if [ "$HEIGHT" -lt 209999 ]; then
  printf 'warning: signet height %s is below 209,999; %s may be refused with\n' \
    "$HEIGHT" "$RUNE_NAME"
  printf '         "rune is less than minimum for next block". The dry run will\n'
  printf '         say so and nothing is broadcast.\n'
fi

ordr wallet batch --help >/dev/null 2>&1 || die \
  "this ord has no 'wallet batch' subcommand; install a current stock ord"

mkdir -p "$WORK"
printf 'ord datadir: %s\n' "$ORD_DIR"
printf 'work dir:    %s\n' "$WORK"

cat > "$WORK/etch.yaml" <<YAML
mode: separate-outputs
postage: ${POSTAGE}

inscriptions:
  -

etching:
  rune: ${RUNE_NAME}
  divisibility: 0
  premine: ${PREMINE}
  supply: ${SUPPLY}
  symbol: ${SYMBOL}
  terms:
    amount: ${MINT_AMOUNT}
    cap: ${MINT_CAP}
  turbo: false
YAML

stage "Ord wallet"
if ordr wallet balance >/dev/null 2>&1; then
  printf 'reusing the wallet in %s\n' "$ORD_DIR"
else
  ordr wallet create >/dev/null
  printf 'created a wallet in %s\n' "$ORD_DIR"
fi

ADDR=$(ordr wallet receive | jq -r '.address // empty')
[ -n "$ADDR" ] || die "could not read a receive address from ord"
case "$ADDR" in
  bc1p*) : ;;
  *) die "ord returned $ADDR, which is not taproot; the commitment must be bc1p..." ;;
esac
printf 'taproot address: %s\n' "$ADDR"

balance_sats() {
  ordr wallet balance 2>/dev/null | jq -r '.total // .cardinal // 0' 2>/dev/null || printf '0'
}

balance=$(balance_sats)
if [ "${balance:-0}" -lt "$FUND_SATS" ]; then
  stage "Funding"
  src_wallet=$(btc listwallets 2>/dev/null | jq -r '.[0] // empty' 2>/dev/null || true)
  if [ -n "${FUND_TXID:-}" ]; then
    printf 'using funding transaction %s (FUND_TXID)\n' "$FUND_TXID"
  elif [ -n "$src_wallet" ]; then
    printf 'sending %s sats from bitcoind wallet %s\n' "$FUND_SATS" "$src_wallet"
    btc -rpcwallet="$src_wallet" sendtoaddress "$ADDR" \
      "$(awk -v s="$FUND_SATS" 'BEGIN { printf "%.8f", s / 100000000 }')" >/dev/null
  else
    printf 'No funded bitcoind wallet found. Send at least %s sats to:\n\n' "$FUND_SATS"
    printf '    %s\n\n' "$ADDR"
    printf 'Signet faucet: https://signetfaucet.com/  (paste the address above)\n'
    if [ -t 0 ]; then
      printf 'Press Enter once the funding transaction is broadcast... '
      read -r _
    fi
  fi

  stage "Waiting for funds to reach the ord wallet"
  start=$SECONDS
  while :; do
    balance=$(balance_sats)
    if [ "${balance:-0}" -ge "$FUND_SATS" ]; then
      printf 'balance %s sats\n' "$balance"
      break
    fi
    if [ $((SECONDS - start)) -gt 1800 ]; then
      die "no funds after 30 minutes (balance ${balance:-0}); fund $ADDR and re-run"
    fi
    sleep "$POLL"
  done
fi

stage "Dry run"
DRY="$WORK/dry-run.json"
ordr wallet batch --fee-rate "$FEE_RATE" --batch "$WORK/etch.yaml" --dry-run > "$DRY" \
  || { printf '\n--- dry run output ---\n'; cat "$DRY" >&2; die "the dry run failed (see above)"; }

COMMIT=$(jq -r '.commit // empty' "$DRY")
REVEAL=$(jq -r '.reveal // empty' "$DRY")
TOTAL_FEES=$(jq -r '.total_fees // empty' "$DRY")
[ -n "$COMMIT" ] || { cat "$DRY" >&2; die "no commit txid in the dry-run JSON"; }
[ -n "$REVEAL" ] || { cat "$DRY" >&2; die "no reveal txid in the dry-run JSON"; }
[ -n "$TOTAL_FEES" ] || die "no total_fees in the dry-run JSON"
[ "$COMMIT" != "$REVEAL" ] || die "commit and reveal are the same transaction"
jq -e '.commit_psbt != null and .reveal_psbt != null' "$DRY" >/dev/null \
  || die "the dry run did not return both PSBTs"
[ "$(jq -r '.reveal_broadcast' "$DRY")" = "false" ] \
  || die "the dry run says reveal_broadcast != false; refusing to continue"

IMPLIED_VB=$(ratio "$TOTAL_FEES" "$FEE_RATE")
printf 'commit %s\nreveal %s\ntotal_fees %s sats at %s sat/vB -> %s vB implied\n' \
  "$COMMIT" "$REVEAL" "$TOTAL_FEES" "$FEE_RATE" "$IMPLIED_VB"

printf '\nstructural checks (the plan predicts ~409 vB total, band 380-460):\n'
awk -v total="$TOTAL_FEES" -v rate="$FEE_RATE" -v implied="$IMPLIED_VB" 'BEGIN {
  lo = 300 * rate;
  hi = 600 * rate;
  if (implied >= 380 && implied <= 460)
    printf "  implied total vsize: PASS (%s vB, inside 380-460)\n", implied;
  else
    printf "  implied total vsize: %s vB, outside 380-460 - record it, do not abort\n", implied;
  printf "  total_fees %d sats against ceiling %d-%d sats: %s\n", \
    total, lo, hi, (total >= lo && total <= hi) ? "PASS" : "OUTSIDE";
}'

stage "Broadcasting the commit"
printf 'ord broadcasts the commit, waits for six confirmations, then sends the\n'
printf 'reveal itself. Log: %s\n' "$WORK/batch.log"
( ordr wallet batch --fee-rate "$FEE_RATE" --batch "$WORK/etch.yaml" ) \
  > "$WORK/batch.log" 2>&1 &
BATCH_PID=$!

wait_tx() { # txid label timeout-seconds
  local txid=$1 label=$2 limit=$3 start=$SECONDS
  while :; do
    if btc getrawtransaction "$txid" false >/dev/null 2>&1; then return 0; fi
    if ! kill -0 "$BATCH_PID" 2>/dev/null; then
      if [ -s "$WORK/batch.log" ]; then
        printf '\n--- batch log ---\n' >&2
        tail -n 40 "$WORK/batch.log" >&2
      fi
      die "ord exited before the $label appeared in the mempool"
    fi
    if [ $((SECONDS - start)) -gt "$limit" ]; then
      die "the $label did not appear within ${limit}s; ord is still running (pid $BATCH_PID)"
    fi
    sleep "$POLL"
  done
}

wait_tx "$COMMIT" commit "$COMMIT_TIMEOUT"
COMMIT_HEX=$(btc getrawtransaction "$COMMIT" false)
COMMIT_JSON=$(btc decoderawtransaction "$COMMIT_HEX")
COMMIT_MEMPOOL=$(btc getmempoolentry "$COMMIT" 2>/dev/null || printf '{}')
COMMIT_HEIGHT=$(btc getblockcount)
printf 'commit in the mempool at height %s\n' "$COMMIT_HEIGHT"

stage "Waiting for the reveal"
printf 'The commit needs six confirmations: this is the long wait (~1 hour).\n'
printf 'ord prints progress to %s.\n' "$WORK/batch.log"
wait_tx "$REVEAL" reveal "$REVEAL_TIMEOUT"
REVEAL_HEX=$(btc getrawtransaction "$REVEAL" false)
REVEAL_JSON=$(btc decoderawtransaction "$REVEAL_HEX")
REVEAL_MEMPOOL=$(btc getmempoolentry "$REVEAL" 2>/dev/null || printf '{}')
REVEAL_HEIGHT=$(btc getblockcount)
printf 'reveal in the mempool at height %s\n' "$REVEAL_HEIGHT"

stage "Measurements"

C_VSIZE=$(jq -r '.vsize' <<<"$COMMIT_JSON")
C_WEIGHT=$(jq -r '.weight' <<<"$COMMIT_JSON")
C_OUTS=$(jq -r '.vout | length' <<<"$COMMIT_JSON")
C_TYPES=$(jq -r '[.vout[].scriptPubKey.type] | join(",")' <<<"$COMMIT_JSON")
C_FEE_BTC=$(jq -r '.fees.base // empty' <<<"$COMMIT_MEMPOOL")

R_VSIZE=$(jq -r '.vsize' <<<"$REVEAL_JSON")
R_WEIGHT=$(jq -r '.weight' <<<"$REVEAL_JSON")
R_OUTS=$(jq -r '.vout | length' <<<"$REVEAL_JSON")
R_TYPES=$(jq -r '[.vout[].scriptPubKey.type] | join(",")' <<<"$REVEAL_JSON")
R_VALUES=$(jq -r '[.vout[].value] | map((. * 100000000) | round) | join(" + ")' <<<"$REVEAL_JSON")
R_FEE_BTC=$(jq -r '.fees.base // empty' <<<"$REVEAL_MEMPOOL")
R_IN_VOUT=$(jq -r '.vin[0].vout' <<<"$REVEAL_JSON")
R_IN_VALUE=$(jq -r --argjson n "$R_IN_VOUT" '.vout[$n].value' <<<"$COMMIT_JSON")

WITNESS_ITEMS=$(jq -r '.vin[0].txinwitness | length' <<<"$REVEAL_JSON")
SIG=$(jq -r '.vin[0].txinwitness[0] // ""' <<<"$REVEAL_JSON")
LEAF=$(jq -r '.vin[0].txinwitness[1] // ""' <<<"$REVEAL_JSON")
CTRL=$(jq -r '.vin[0].txinwitness[2] // ""' <<<"$REVEAL_JSON")
SIG_BYTES=$(bytes "$SIG")
LEAF_BYTES=$(bytes "$LEAF")
CTRL_BYTES=$(bytes "$CTRL")

PUSH=no
case "$LEAF" in
  *05b5b8914405*) PUSH="yes (05b5b8914405)" ;;
  *b5b8914405*)   PUSH="yes (push found, prefix not 05)" ;;
  *)              PUSH="no" ;;
esac

RUNE_SCRIPT=$(jq -r '[.vout[] | select(.scriptPubKey.type == "nulldata") | .scriptPubKey.hex][0] // empty' <<<"$REVEAL_JSON")
PAYLOAD_BYTES=n/a
if [ -n "$RUNE_SCRIPT" ]; then PAYLOAD_BYTES=$(($(bytes "$RUNE_SCRIPT") - 6)); fi

C_FEE=""
if [ -n "$C_FEE_BTC" ]; then C_FEE=$(sats "$C_FEE_BTC"); fi
R_FEE=""
if [ -n "$R_FEE_BTC" ]; then
  R_FEE=$(sats "$R_FEE_BTC")
else
  R_FEE=$(awk -v i="$R_IN_VALUE" \
    -v o="$(jq -r '[.vout[].value] | add' <<<"$REVEAL_JSON")" \
    'BEGIN { printf "%d", ((i - o) * 100000000) + 0.5 }')
fi
if [ -z "$C_FEE" ] && [ -n "$R_FEE" ]; then C_FEE=$((TOTAL_FEES - R_FEE)); fi

C_RATE="n/a"
R_RATE="n/a"
if [ -n "$C_FEE" ]; then C_RATE=$(ratio "$C_FEE" "$C_VSIZE"); fi
if [ -n "$R_FEE" ]; then R_RATE=$(ratio "$R_FEE" "$R_VSIZE"); fi
C_FEE=${C_FEE:-n/a}
R_FEE=${R_FEE:-n/a}

RUNE_ID=""
RUNE_LOC=""
if [ -s "$WORK/batch.log" ]; then
  FLAT=$(tr -d ' \n' < "$WORK/batch.log" 2>/dev/null || true)
  RUNE_ID=$(printf '%s' "$FLAT" | grep -o '"rune":"[^"]*"' | tail -1 | cut -d'"' -f4 || true)
  RUNE_LOC=$(printf '%s' "$FLAT" | grep -o '"location":"[^"]*"' | tail -1 | cut -d'"' -f4 || true)
fi

cat > "$OUT" <<TABLE
# BUFFTEST signet rehearsal - measured

Network: signet. ord: $(ord --version 2>/dev/null || printf 'unknown'). Fee rate: ${FEE_RATE} sat/vB.
Rune: ${RUNE_NAME}, symbol ${SYMBOL}, premine ${PREMINE}, ${MINT_AMOUNT} x ${MINT_CAP}.
Captured: $(date -u '+%Y-%m-%d %H:%M:%SZ')

| Field | Commit | Reveal |
|---|---|---|
| txid | ${COMMIT} | ${REVEAL} |
| vsize (vB) | ${C_VSIZE} | ${R_VSIZE} |
| weight | ${C_WEIGHT} | ${R_WEIGHT} |
| fee (sats) | ${C_FEE} | ${R_FEE} |
| fee rate (sat/vB) | ${C_RATE} | ${R_RATE} |
| outputs | ${C_OUTS} (${C_TYPES}) | ${R_OUTS} (${R_TYPES}) |
| output values (sats) | - | ${R_VALUES} |
| first seen at height | ${COMMIT_HEIGHT} | ${REVEAL_HEIGHT} |

| Reveal witness | Value |
|---|---|
| items | ${WITNESS_ITEMS} |
| item 0 (signature) bytes | ${SIG_BYTES} |
| item 1 (tapscript) bytes | ${LEAF_BYTES} |
| item 2 (control block) bytes | ${CTRL_BYTES} |
| commitment push present | ${PUSH} |
| tapscript hex | ${LEAF} |

| Totals | Value |
|---|---|
| ord total_fees (sats) | ${TOTAL_FEES} |
| implied size (total_fees / ${FEE_RATE}) | ${IMPLIED_VB} vB |
| measured vsize, both txs | $((C_VSIZE + R_VSIZE)) vB |
| rune id | ${RUNE_ID:-n/a} |
| rune location | ${RUNE_LOC:-n/a} |
| runestone script hex | ${RUNE_SCRIPT:-none} |
| runestone payload bytes | ${PAYLOAD_BYTES} |

## Docs' predictions, for comparison only

| Predicted | Commit | Reveal | Total |
|---|---|---|---|
| nominal | 154 vB | ~255 vB | ~409 vB |
| band | 150-160 | 240-280 | 380-460 |

The docs are unchanged until you decide what these measurements mean.

## Raw data

commit decoded: ${WORK}/commit.json
reveal decoded: ${WORK}/reveal.json
dry run: ${DRY}
batch log: ${WORK}/batch.log

Ord datadir (keep until you are done, then delete): ${ORD_DIR}
TABLE

jq '.' <<<"$COMMIT_JSON" > "$WORK/commit.json"
jq '.' <<<"$REVEAL_JSON" > "$WORK/reveal.json"

printf '\n'
cat "$OUT"

stage "Done"
printf 'Table written to %s\n' "$OUT"
printf 'Raw transactions: %s/commit.json and %s/reveal.json\n' "$WORK" "$WORK"
printf 'Delete %s when you are finished with it.\n' "$ORD_DIR"
