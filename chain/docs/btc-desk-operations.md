# BTC desk operator runbook

This runbook covers the hardened NIGHTOWL BTC desk. The desk watches a
watch-only Bitcoin address, records an order ledger, and sends NIGHTOWL only
after operator authorization. The payout adapter is mock by default. Real
payouts need a funded NIGHTOWL wallet file and a running chain node RPC.

## Startup

Required:

- `NIGHTOWL_BTC_DESK_OPERATOR_SECRET`: at least 32 characters.
- `NIGHTOWL_BTC_DESK_BTC_XPUB`: watch-only native SegWit account xpub or zpub.
- Or `NIGHTOWL_BTC_DESK_BTC_ADDRESS` for one fixed-address order.

Read-only Bitcoin watcher:

- `BITCOIN_RPC_URL`: one Electrum endpoint.
- `BITCOIN_RPC_URLS`: comma-separated failover endpoints, tried in order.
- `BITCOIN_API_KEY` or `TATUM_API_KEY`: sent as `x-api-key` when set.

Runbook defaults in the CLI:

- State: `./data/btc-desk-orders.json` (`--state` overrides).
- Address index: `<state>.addresses.json` (`--address-index` overrides).
- Audit log: `<state>.audit.jsonl` (`--audit` overrides).
- Monitor interval: 30 seconds (`NIGHTOWL_BTC_DESK_MONITOR_INTERVAL_MS`;
  set `0` to disable).
- Pending payout alert: 5 minutes (`NIGHTOWL_BTC_DESK_PENDING_PAYOUT_ALERT_MS`;
  set `0` to disable). The monitor writes one
  `monitor_payout_pending_too_long` audit event per attempt and sends it to the
  alert webhook when a payout attempt stays `pending` for that long.
- Pause on reorg: enabled (`NIGHTOWL_BTC_DESK_PAUSE_ON_REORG=0` disables).

Optional real payout:

- `NIGHTOWL_BTC_DESK_PAYOUT_KEY` or `--payout-key`: path to the NIGHTOWL
  wallet file. Without it the CLI sends a mock receipt and no real NIGHTOWL.
- `NIGHTOWL_BTC_DESK_PRICE_SATS` or `--price-sats-per-nightowl`: signed
  operator price in sats per whole NIGHTOWL. Required with real payout; mock
  mode defaults to `100000`.
- `NIGHTOWL_BTC_DESK_MAX_SATS` or `--max-sats-per-order`: maximum BTC sats per
  order. Required with real payout; mock mode defaults to `1000000`.
- `NIGHTOWL_BTC_DESK_PRICE_MAX_AGE_MS` or `--price-max-age-ms`: new quotes
  pause with `price_stale` after this age. Real payout defaults to 5 minutes.
  Update the price with the signed `POST /price` route (or `btc-desk-operator
  price --sats-per-nightowl <sats>`).
- Real payout requires a buyer BTC refund address on new quotes by default
  (`NIGHTOWL_BTC_DESK_REQUIRE_REFUND_ADDRESS=0` disables it). Old orders
  without a refund address cannot use a verified refund.
- `NIGHTOWL_RPC_URL` or `--nightowl-rpc`: chain node RPC, default
  `http://127.0.0.1:8545`.
- `NIGHTOWL_TREASURY_ADDRESS` or `--treasury-address`: address checked for the
  treasury balance before payout. Required with real payout; startup fails if
  it is missing.
- Real payout also builds a payout broadcast lookup and a payout transaction
  lookup from `NIGHTOWL_RPC_URL`, plus a Bitcoin refund transaction lookup from
  the Electrum environment. Startup fails if any lookup is missing.

Optional payout limits:

- `NIGHTOWL_BTC_DESK_ALLOWED_NIGHTOWL_ADDRESSES` or
  `--allowed-nightowl-addresses`: comma-separated NIGHTOWL destination
  allowlist. Other addresses fail with `address_not_allowed`.
- `NIGHTOWL_BTC_DESK_MAX_PAYOUT_UNITS` or `--max-payout-units`: NIGHTOWL
  base-unit cap per rolling window.
- `NIGHTOWL_BTC_DESK_PAYOUT_WINDOW_MS` or `--payout-window-ms`: window size,
  default 24 hours.

Security settings:

- Operator requests for payout, review, pause, resume, price and report require
  a fresh signature with `x-operator-timestamp` and `x-operator-nonce` by
  default. Legacy static payout signatures are rejected. Tests can opt out with
  `allowLegacyAuthForTests: true`.
- `NIGHTOWL_BTC_DESK_OPERATOR_SECRET_PREVIOUS`: comma-separated old secrets
  accepted during rotation.
- Optional role keys, each at least 32 characters and different from the main
  secret: `NIGHTOWL_BTC_DESK_READONLY_SECRET` (report/read actions only) and
  `NIGHTOWL_BTC_DESK_PAYOUT_SECRET` (payout actions only). The main operator
  secret keeps admin access for review, pause, resume and price.
- Two-person approval: set `NIGHTOWL_BTC_DESK_APPROVER_SECRET` and a threshold
  with `NIGHTOWL_BTC_DESK_DUAL_APPROVAL_UNITS` (payouts and confirm/retry) or
  `NIGHTOWL_BTC_DESK_DUAL_APPROVAL_REFUND_SATS` (refunds). Requests over the
  threshold need a second signature in `x-operator-approval-signature`,
  `x-operator-approval-timestamp` and `x-operator-approval-nonce` for action
  `approve` on the order ID. `btc-desk-operator` adds these headers when the
  approver secret is set.
- Order bounds: `NIGHTOWL_BTC_DESK_MAX_OPEN_ORDERS`,
  `NIGHTOWL_BTC_DESK_MAX_OPEN_ORDER_SATS` and
  `NIGHTOWL_BTC_DESK_MAX_OPEN_ORDERS_PER_CLIENT` reject excess quotes with
  `order_limit_exceeded`. The per-client cap stores a hash of the client
  address on each order, so the cap survives server restarts.
  `Idempotency-Key` or `idempotencyKey` on `POST /quote` returns the same order
  for a retry; different details fail with `idempotency_conflict`.
- Refund fee limit: `NIGHTOWL_BTC_DESK_MAX_REFUND_FEE_SATS` (default 10000).
- Late payment grace: `NIGHTOWL_BTC_DESK_LATE_PAYMENT_GRACE_MS` (default 120000)
  keeps a payment first seen before expiry eligible; `NIGHTOWL_BTC_DESK_LATE_PAYMENT_REVIEW=1`
  sends any later exact payment to review.
- `NIGHTOWL_BTC_DESK_RATE_LIMIT` and `NIGHTOWL_BTC_DESK_RATE_WINDOW_MS`:
  per-IP route limit, default 240 requests per 60 seconds.
- `NIGHTOWL_BTC_DESK_AUDIT_PATH`: append-only JSONL audit file.
- `NIGHTOWL_BTC_DESK_ALERT_WEBHOOK`: POSTs each audit event JSON to this URL.

Start the server on loopback:

```bash
node src/cli.ts btc-desk-server --host 127.0.0.1 --port 8610 --btc-xpub zpub...
```

Put TLS and access controls in front before exposing any route beyond
loopback. Run the read-only smoke check before taking real orders:

```bash
node src/cli.ts btc-desk-smoke --btc-xpub zpub... --index 0
```

## State, lock and backups

- The state file holds public order fields only: amounts, addresses, statuses,
  transaction ids, payout attempt metadata, review notes and a hashed client
  key for the per-client open-order cap. It never holds the operator secret or
  request signatures.
- The desk holds `<state>.lock`. A second process with a live owner fails with
  `state_locked`; a stale lock is removed. The lock is released on server stop.
- Fresh-auth nonces are saved to `<state>.nonces.json` (or
  `NIGHTOWL_BTC_DESK_NONCE_STATE_PATH`) until the replay window ends, so a
  captured request cannot be replayed after a restart. The nonce file has its
  own lock and a saved update time; a clock rollback fails with
  `clock_rollback`.
- Real payouts save the node height before broadcast. `retry_payout` scans every
  block from that height to the current head plus the mempool. A found memo
  fails with `payout_broadcast_found`; no proof of full coverage fails with
  `payout_lookup_uncovered`.
- Startup reconciliation scans recovered pending holds, records a found txid,
  and checks the treasury balance against pending hold units. These checks fail
  closed with `startup_reconciliation_failed`, `startup_treasury_failed` or
  `startup_treasury_short`.
- Every write goes to a unique temp file, is fsynced, then renamed. The
  previous file is copied to `<state>.bak`.
- On restart, a `paid` order with a `pending` payout attempt becomes
  `review_required` with `payoutAttemptId` set. Do not edit the file by hand.
- When a payment is seen for an order, the desk also saves `observedBtcTxid`
  and `observedSats`. These fields let a refund check find the payment even
  when the amount was wrong. Old state files load with both fields `null`.
- `POST /quote` can store an optional `buyerBtcRefundAddress`: a valid mainnet
  Bitcoin address that differs from the order address. The order view returns
  it, and old state files load with the field `null`.

## Payout safety

Before sending NIGHTOWL, payout checks:

1. Operator signature with timestamp and nonce, and replay cache.
2. Payout pause state and payout delay.
3. Watcher refresh of the exact BTC payment; a reorg hold blocks payout.
4. In-flight payout coalescing for the same order.
5. Treasury balance and reservation across concurrent payouts.

The pending attempt is saved before the payout call. A normal error marks the
attempt `failed` and allows retry. A crash leaves it `pending`; recovery puts
the order in `review_required`. The real wallet-send adapter puts
`nightowl-btc-desk-payout:<attemptId>` in the transaction memo, so the operator
can find the transaction by memo and match it to the pending order. Use
`confirm_payout` with the real NIGHTOWL transaction id if the send happened, or
`retry_payout` if it did not.

In real payout mode, the desk checks the transaction before changing an order:

- `confirm_payout` reads the transaction from the NIGHTOWL node. The id must be
  64 hex, the transaction must have at least one confirmation, be native
  NIGHTOWL, pay the order address the exact order units and carry the expected
  payout memo.
- `refund` reads the transaction from Electrum. The id must be 64 hex, the
  transaction must have at least one confirmation and spend every recorded
  payment txid and output to the order address for the full observed amount,
  including split payments. If the order stores `buyerBtcRefundAddress`,
  outputs may pay only that buyer address and order change (`wrong_refund_output`),
  and the buyer output must be at least the payment minus the refund fee limit
  (`wrong_refund_output`). Without a stored address, at least one output must
  be outside the order address.
- A mismatch fails with `transaction_verification_failed` (HTTP 409). A node or
  Electrum read failure fails with `transaction_lookup_failed` (HTTP 503). A
  failed check adds one `transaction_verification_failed` audit event and does
  not change the order. Mock desks without a lookup keep the old behavior.
- Audit log write failures fail closed: the desk marks itself degraded, blocks
  new quotes, review actions and payouts with `audit_failed` (HTTP 503), and
  reports it on `GET /status`.

## Reconciliation and automatic halt

Run `POST /reconciliation/run` (signed report action) or wait for the monitor.
The check compares:

1. Watched BTC balances for paid and paid-out orders against the ledger.
2. Treasury balance against non-closed orders and pending payout attempts.
3. Confirmed NIGHTOWL payout transactions after `confirm_payout`.

On any mismatch the desk writes `reconciliation_failed`, sets a persistent
reconciliation hold, blocks quotes (`reconciliation_mismatch`), and pauses
payouts, `confirm_payout` and `retry_payout`. A payout that dropped out of the
chain moves back to `review_required` with its attempt pending so a retry
cannot double pay. Clear the hold with `resume` only after checking the chain
and reconciliation again. Treasury balance is cached at startup and each run;
new quotes reserve against open orders and fail with `treasury_balance_low`
when the cache cannot cover them.

## Routes

- `GET /status`: safe health summary (`auditWriteFailed`, `reconciliationHold`,
  `priceStale`, pause state). `GET /health` stays liveness only.
- `GET /price` and `POST /price`: read price freshness or operator signed
  update `{ satsPerNightowl }`.
- `POST /quote`: `{ nightowlAddress, nightowlUnits, buyerBtcRefundAddress?,
  idempotencyKey? }`. `buyerBtcRefundAddress` is an optional mainnet Bitcoin
  address that must differ from the order address; real payout requires it.
  `Idempotency-Key` header is also accepted.
- `GET /orders/:orderId`: refresh payment status.
- `POST /orders/:orderId/payout`: operator payout.
- `POST /orders/:orderId/review`: operator action `{ action, reason, txid? }`.
  Actions: `approve_payment`, `reject`, `refund`, `confirm_payout`,
  `retry_payout`.
- `POST /payouts/pause`: operator `{ reason }`; pauses all payouts.
- `POST /payouts/resume`: operator; resumes payouts.
- `GET /payouts/status`: current pause state.
- `POST /reconciliation/run`: operator chain, treasury and payout reconciliation
  with automatic halt on mismatch.
- `POST /orders/archive`: operator archive of closed orders `{ before? }` to
  `<state>.archive.jsonl` (or `NIGHTOWL_BTC_DESK_ARCHIVE_PATH`).
- `GET /reconciliation`: operator report; optional `from` and `to` query values
  in milliseconds.
- `GET /reconciliation/export?format=csv`: operator CSV export; optional `from`
  and `to` in milliseconds. Returns `text/csv` with an attachment filename. If
  rows and report totals differ, returns `reconciliation_mismatch` (HTTP 409).
- `GET /audit/verify`: operator audit chain check; returns `{ ok, events,
  hashedEvents, error?, head }`.
- `GET /holds`: operator view of review and reorg holds, with the payout attempt,
  expected payout memo and suggested recovery actions.
- `GET /health`: process liveness only.

## Operator CLI

Use `btc-desk-operator` to sign and send operator requests. It reads
`NIGHTOWL_BTC_DESK_OPERATOR_SECRET` and targets `--desk <url>` (default
`http://127.0.0.1:8610` or `NIGHTOWL_BTC_DESK_URL`). It prints the JSON
response and never prints the secret.

```bash
node src/cli.ts btc-desk-operator payout <orderId>
node src/cli.ts btc-desk-operator review <orderId> --action approve_payment --reason "matched" --txid <btcTxid>
node src/cli.ts btc-desk-operator review <orderId> --action confirm_payout --reason "sent before crash" --txid <nightowlTxid>
node src/cli.ts btc-desk-operator refund <orderId> --reason "buyer underpaid" --txid <btcTxid>
node src/cli.ts btc-desk-operator pause --reason "maintenance"
node src/cli.ts btc-desk-operator resume
node src/cli.ts btc-desk-operator holds
node src/cli.ts btc-desk-operator recover <orderId> --action confirm_payout --reason "matched broadcast memo" --txid <nightowlTxid>
node src/cli.ts btc-desk-operator recover <orderId> --action retry_payout --reason "not broadcast"
node src/cli.ts btc-desk-operator verify-audit
node src/cli.ts btc-desk-operator price --sats-per-nightowl 120000
node src/cli.ts btc-desk-operator reconciliation-run
node src/cli.ts btc-desk-operator archive --before-ms 1700000000000
node src/cli.ts btc-desk-operator reconciliation
node src/cli.ts btc-desk-operator reconciliation --from-ms 1700000000000 --to-ms 1700086400000
node src/cli.ts btc-desk-operator reconciliation --format csv --out reconciliation.csv
```

The `review` action values are `approve_payment`, `reject`, `refund`,
`confirm_payout` and `retry_payout`. `refund` is a shortcut for the `refund`
review action and requires `--txid`. `recover` accepts only `confirm_payout` or
`retry_payout` and wraps `review`, so it follows the same review rules.
Reconciliation times are milliseconds. CSV export prints to stdout
without `--out`, or writes the file and prints file details with `--out`.

## Operator signatures

Legacy payout signature:

```text
x-operator-signature = HMAC-SHA256(secret, "nightowl-btc-desk/payout:<orderId>")
```

Fresh signature:

```text
message = "nightowl-btc-desk/operator:<action>:<orderId>:<timestamp>:<nonce>"
x-operator-signature = HMAC-SHA256(secret, message)
x-operator-timestamp = unix milliseconds
x-operator-nonce = unique value, 8-200 characters, no spaces
```

Actions: `payout`, `review`, `pause`, `resume`, `report`, `price`. For pause and
resume the target is `payout-control`; for report it is `reconciliation`,
`holds`, `audit-log` or `order-archive`; for price it is `price-control`.
Second approvals sign action `approve` on the order ID and are accepted only
from the configured approver key. Fresh requests are valid for 5 minutes;
nonces are kept for 10 minutes.
Legacy static payout signatures are rejected unless a test explicitly sets
`allowLegacyAuthForTests: true`.

## Reconciliation and audit

`GET /reconciliation` returns order counts by status, confirmed BTC sats,
paid-out sats and NIGHTOWL units, pending NIGHTOWL units, payout count, refund
count, review count, reorg holds and audit event count. Run it daily and keep
the result with the audit log.

Audit events include order creation, status changes, reorg holds, watcher
failures, payout start/confirm/fail, review actions, pause/resume and monitor
changes. Keep the audit file and backups on a separate disk or off-box copy.

New audit events have `seq` and `mac`. The MAC key is derived from the operator
secret with `HMAC-SHA256(secret, "nightowl-btc-desk/audit-key")`; no secret is
written to the log. `GET /audit/verify` or `verify-audit` checks the chain and
returns the head `{ seq, mac, ok }`. Save the head outside the server or log
disk at each check so a deleted tail event is detected when `seq` goes down or
the same `seq` has a new `mac`. Old unhashed lines are valid only before the
first keyed event. During secret rotation, previous secrets accept old events;
the current secret signs new events.

`GET /holds` shows orders in review or reorg hold without reading state files by
hand. Use `recover` to confirm a payout that was sent (with its NIGHTOWL txid)
or retry a failed pre-send attempt. Keep the CSV export and its checks with the
daily reconciliation record.

## Dead-man heartbeat and outside audit head anchor

Set `NIGHTOWL_BTC_DESK_HEARTBEAT_URL` (or `--heartbeat-url`) on
`btc-desk-server`. Optional `NIGHTOWL_BTC_DESK_HEARTBEAT_INTERVAL_MS` or
`--heartbeat-interval-ms` sets the interval; the default is 30000 ms. The desk
POSTs this JSON on each interval:

```json
{
  "service": "nightowl-btc-desk",
  "status": "ok",
  "at": 1700000000000,
  "paused": false,
  "openHolds": 1,
  "audit": { "seq": 42, "mac": "..." },
  "auditOk": true
}
```

The payload has no order addresses, transaction ids, URLs or secrets. The URL
is never logged. If the audit log is corrupt, the desk sends `auditOk: false`
and the last valid head. A failed send records audit event `heartbeat_failed`
with the generic message `heartbeat send failed`. The timer stops with the
server.

The outside monitor must keep its anchor file on another host, away from the
desk and audit log. `BtcDeskAuditAnchor` in `src/btc-desk-heartbeat.ts` stores
the last accepted `{ seq, mac }` and alerts on:

- `anchor_not_confirmed`: a first heartbeat arrives before a baseline is set.
- `audit_not_ok`: the heartbeat says `auditOk: false`, or a verify result fails.
- `audit_seq_regressed`: `seq` goes down, for example after a deleted tail event.
- `audit_mac_changed`: the same `seq` has a different `mac`.
- `heartbeat_timeout`: no valid heartbeat arrives within `maxSilenceMs`.
- `heartbeat_invalid`: the payload or operator head is malformed.

Set the first baseline only from a valid `GET /audit/verify` result with
`acceptVerifyResult(result)` or from explicit operator confirmation with
`confirmAnchor({ seq, mac })`. Then call `receive(payload)` for each heartbeat
and `checkTimeout()` on a timer. The anchor file is checked on startup and
fails closed if it is corrupt.

## Incidents

### Reorg below confirmations

- The paid order moves to `review_required`, payout stops and, by CLI default,
  all payouts pause.
- Wait for reconfirmation or a replacement payment with enough confirmations.
- If automatic pause is on, resume only after checking the treasury and the
  affected orders.
- If the payment never reconfirms, use `refund` or `reject` with a reason.

### Watcher outage

- Status and payout fail with `watcher_unavailable` (HTTP 503). Payout fails
  before sending NIGHTOWL.
- Check endpoints, API key, network and rate limits.
- Do not approve an order while the watcher is down. Fix the watcher first.

### Stuck payout or pending attempt

- The monitor alerts with `monitor_payout_pending_too_long` when a pending
  attempt is older than the alert threshold. Increase or lower
  `NIGHTOWL_BTC_DESK_PENDING_PAYOUT_ALERT_MS` as needed.
- Look for `review_required` with a `payoutAttemptId` or a failed payout in the
  audit log.
- Check the NIGHTOWL node and wallet for the transfer.
- If sent, use `confirm_payout` with its transaction id.
- If not sent, use `retry_payout`, then run payout again.
- Never create a second manual transfer without checking the chain.

### Low treasury

- `treasury_balance_low` means free balance is less than in-flight reservations
  plus this order.
- Fund the treasury or wait for in-flight payouts to finish.
- Check the treasury address and node RPC. Do not bypass the check.

### Lost state or address index

- Stop the desk before restoring files.
- Restore the newest good `<state>` and `<state>.bak`; keep the audit file.
- Restore `<state>.addresses.json`. If both order and index files are lost, do
  not reuse the same xpub in production without a gap scan.
- `scanWatchOnlyGap(xpub, { isUsed, gapLimit })` scans external addresses
  until a run of unused addresses.

## Pre-deploy checklist: enabling real payouts

- Set `NIGHTOWL_BTC_DESK_PAYOUT_KEY` (or `--payout-key`) to the funded NIGHTOWL
  wallet file path, with tight file permissions. Set only the path in the
  environment. Keep keys out of the repo, state, logs, files and chat.
- Set `NIGHTOWL_TREASURY_ADDRESS` (or `--treasury-address`). Startup fails
  without it with real payout. Check that `NIGHTOWL_RPC_URL` reaches the node.
- Keep fresh operator auth on. Payout, review, pause, resume and report need
  `x-operator-signature`, `x-operator-timestamp` and `x-operator-nonce`. Use
  `btc-desk-operator`, and never enable `allowLegacyAuthForTests` here.
- Back up the state file, `<state>.bak`, address index and audit log, and check
  that the backup timer restores them.
- Keep caps low and run one small test order end to end: quote, BTC payment,
  payout, audit log and the memo `nightowl-btc-desk-payout:<attemptId>` on the
  NIGHTOWL transaction. Raise limits only after it succeeds.
- Check pause and resume, `reconciliation`, and the alert webhook before opening
  the desk to larger orders. Check that `GET /api/tx/<txid>` on `NIGHTOWL_RPC_URL`
  and Electrum `blockchain.transaction.get` answer before you rely on
  `confirm_payout` or `refund`.

## VPS checklist

- Node 24 and the chain node RPC are running and reachable on loopback.
- The desk binds `127.0.0.1` with TLS and access control in front.
- Environment secrets are in a root-only env file, never in git or state.
- Operator routes require fresh timestamp and nonce signatures; legacy static
  payout signatures are rejected.
- `NIGHTOWL_TREASURY_ADDRESS` is set with real payout, or startup fails.
- `NIGHTOWL_BTC_DESK_AUDIT_PATH` and alert webhook are set.
- A funded wallet file exists at `NIGHTOWL_BTC_DESK_PAYOUT_KEY`, with tight
  file permissions, only when real payout is enabled.
- Small caps and a test order are checked before raising limits.
- A backup timer copies the state, `.bak`, address index and audit log.
