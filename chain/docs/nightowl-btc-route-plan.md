# NIGHTOWL BTC route plan and ZPC route check

**Status:** prototype only. `chain/src/btc-desk.ts` has a prototype with a
read-only Electrum BTC payment watcher, operator-only payout and idempotency by
order ID. No
live NIGHTOWL bridge or BTC purchase route exists. This plan covers a small
one-way BTC to native NIGHTOWL purchase desk. It does not create a wrapped
token, an EVM market or a trustless bridge. For the wrapped token route, see
[`bridge-and-listing-plan.md`](bridge-and-listing-plan.md).

## Check of the existing ZPC/BTC route

Checked on 26 December 2026 in the Python node, Worker and PHP node.

### What exists

- Python core: `zipchain/zipchain/bridge.py`.
- Worker routes: `GET /bridge`, `POST /bridge/wrap`, `POST /bridge/verify`,
  `POST /bridge/redeem`, `POST /bridge/btc/request`, `POST /bridge/btc/credit`.
- PHP routes: `GET /api/zipchain/bridge`, `POST /api/zipchain/bridge-wrap`,
  `POST /api/zipchain/bridge-verify`, `POST /api/zipchain/bridge-redeem`,
  `POST /api/zipchain/bridge-btc-request`,
  `POST /api/zipchain/bridge-btc-credit`.
- `bridge-btc-request` returns a BIP21 quote. It refuses amounts under the
  546 sat dust floor and amounts that buy less than one ZPC.
- The ZPC price is fixed in code at **6,000,000 sat per ZPC** (0.06 BTC) in
  the Worker and PHP node. It is not a market price.
- `bridge-btc-credit` takes an operator-supplied `txid`, ZPC address and sat
  amount. It credits whole ZPC once per `txid`, carries any sub-coin remainder
  for that ZPC address, and never rounds the remainder into a coin.
- The Worker and PHP credit and redeem routes require an HMAC signed with
  `NODE_SECRET` or `ZIPCHAIN_NODE_SECRET`. The HTTP response for a new credit
  does not move real BTC; the operator must first check the BTC payment.
- The BTC leg is **one-way**: BTC buys ZPC. There is no ZPC to BTC sell route
  and no BTC payout in this code. `bridge-redeem` pays ZPC out of ZPC custody
  for a burned wZPC; it does not pay BTC.

### Test results

- `zipchain/tests/test_bridge.py`: 13 passed.
- `zipchain-worker/test/bridge.check.mjs`: 18 passed, including dust refusal,
  exact BIP21 amount, operator signature on credit, duplicate `txid` refusal
  and remainder carry.

### Live public check

`GET https://fiatgod.x10.mx/api/zipchain/bridge` returned HTTP 200:

- `can_attest`: `true`
- `custody_balance`: `0`
- `wrapped_units`, `redeemed_units`, `outstanding_units`: `0`
- `backed`: `true`
- `sats_per_coin`: `6000000`

`POST https://fiatgod.x10.mx/api/zipchain/bridge-btc-request` without a
`btc_address` returned HTTP 400:
`no bitcoin address: pass btc_address or set ZIPCHAIN_BTC_ADDRESS`.

So the route is deployed, but the public node has no BTC deposit address in its
server configuration. The code accepts either a caller-supplied `btc_address`
or `ZIPCHAIN_BTC_ADDRESS`. A caller-supplied address is not safe for a real
deposit flow. The status response also does not show a BTC credit count, so it
does not prove that no old credit exists. It only shows zero custody and zero
wrapped supply.

### Limits not to copy

- There is no BTC watcher or automatic payment checker in this repo. Credit is
  an operator assertion after a manual check.
- The Python development node exposes `bridge/btc/credit`, `bridge/wrap` and
  `bridge/redeem` without the operator HMAC check that Worker and PHP use.
- The request route allows the caller to choose `btc_address`.
- There are no order limits, rate limits, address validation, refund process or
  public reconciliation report in this route.
- The fixed 0.06 BTC rate and whole-coin accounting fit ZPC's test ledger. They
  do not fit native NIGHTOWL, which has 8 decimals.

Use the good parts only: exact satoshi arithmetic, BIP21 quotes, dust floor,
idempotency by BTC `txid`, remainder accounting, operator HMAC on credit, and
secrets loaded from environment or a file outside the docroot.

## What NIGHTOWL can use

Native NIGHTOWL has no smart-contract VM, and its supply is created only by
mining. The project cannot mint NIGHTOWL to fill a BTC order. A NIGHTOWL BTC
desk must send NIGHTOWL from a funded treasury wallet. If that wallet has no
NIGHTOWL, the desk cannot fill any order.

Keep two routes separate:

1. **NIGHTOWL BTC desk (this plan):** an operator sells native NIGHTOWL for BTC.
   It is one-way, custodial and small. It gives a buy path only.
2. **wNIGHTOWL custodial bridge:** a custodian holds native NIGHTOWL and a
   separate operator mints and burns wNIGHTOWL on EVM chains. It still needs
   every gate in [`bridge-and-listing-plan.md`](bridge-and-listing-plan.md).

Do not call either route trustless. Do not describe the existing ERC-20
NIGHTOWL as wNIGHTOWL.

## NIGHTOWL BTC desk plan

### Flow

1. **Quote and order.** The buyer gives a NIGHTOWL address and an amount. The
   service returns an order ID, a short expiry, the BTC price in satoshis, the
   NIGHTOWL amount in base units (`1 NIGHTOWL = 100,000,000` base units), one
   operator-controlled BTC address and a BIP21 URI. Use a fresh BTC address per
   order or a unique exact sat amount per order. Never let the caller choose the
   deposit address.
2. **BTC watch.** A read-only BTC watcher checks the order address and exact
   amount. The order becomes paid only after the agreed confirmation count and
   an exact output match. Start with a small cap and use 3 confirmations as the
   first test value. Raise it only after a reorg test. Do not credit from a
   user-supplied `txid` alone.
3. **NIGHTOWL payout.** After the order is paid, an operator action sends
   NIGHTOWL from the treasury wallet to the buyer address. Use the existing
   NIGHTOWL transfer path and exact base units. Record the NIGHTOWL transaction
   hash and wait for confirmation. The payout is idempotent by order ID, so a
   retry or restart cannot pay twice.
4. **Exception path.** A wrong amount, late payment, wrong address or failed
   payout goes to manual review. Do not auto-credit it. Keep a refund or
   recovery record and a named contact.
5. **Daily reconciliation.** Match BTC received, NIGHTOWL sent and treasury
   balance. Publish or keep an operator report. Stop payouts if the numbers do
   not match.

### Controls

- Use separate secrets: BTC watcher access, NIGHTOWL treasury key and desk
  operator API secret. Do not reuse `NODE_SECRET`, `ZIPCHAIN_NODE_SECRET` or
  a wallet key from git. Keep all keys in environment or files outside the
  docroot and out of logs.
- Make credit and payout operator-only. Require an HMAC or stronger operator
  login. Do not expose a public credit route.
- Set a per-order cap, a daily BTC cap and a daily NIGHTOWL cap. Start small.
  Require manual approval above the cap.
- Validate the NIGHTOWL address and amount. Refuse zero, negative, fractional
  base units, dust and orders that the treasury cannot fill.
- Set a short quote expiry. State the spread and fee in plain words. Update the
  price from an operator decision or a published source, not a fake market
  print.
- Add a pause switch, structured logs, alerting on failed payouts, and a tested
  recovery step for a crash between BTC receipt and NIGHTOWL payout.
- Check legal, AML, sanctions and tax duties before taking real BTC. This plan
  is a technical plan, not legal advice.

## Work phases and gates

### Phase 1: decide the desk boundaries

- Choose the BTC custody or wallet provider and whether the watcher uses a
  read-only wallet export or a hosted API.
- Choose the source NIGHTOWL treasury wallet, the initial funding amount, the
  price, spread, confirmation count, limits and refund policy.
- Write a one-page public desk page and an internal runbook.

**Gate 1:** a funded NIGHTOWL treasury exists, a real operator BTC address
exists, and all limits and keys are assigned. If not, stop.

### Phase 2: build and test locally

**Prototype:** `chain/src/btc-desk.ts` and `chain/test/btc-desk.test.ts` cover
the desk core: quote validation, confirmation checks, wrong-amount review,
duplicate-address and duplicate-txid review, a reorg hold that moves a paid
order back to `review_required` until it reconfirms, payout that refreshes the
payment from the watcher before sending NIGHTOWL, expiry, operator HMAC
authorization and idempotent payout. `chain/src/bitcoin-watch-only.ts` derives a fresh
native SegWit address per order from a watch-only account xpub or zpub. The
desk skips addresses already in the order state, so a restart keeps new orders
fresh, and a fixed address cannot be used for a second order.
`chain/src/bitcoin-watch-only-smoke.ts` adds the `btc-desk-smoke` command: it
derives one address and its scripthash, then checks the live Electrum tip and
scripthash UTXOs before real orders. It uses the same two read-only methods as
the watcher and never signs or broadcasts.
`chain/src/bitcoin-payment-watcher.ts` implements the read-only
watcher over the Electrum client: it looks up the exact address scripthash,
checks the exact satoshi amount and computes confirmations from the tip height.
It only calls `blockchain.headers.subscribe` and
`blockchain.scripthash.listunspent`; it never signs or broadcasts.
`chain/src/btc-desk-server.ts` serves a loopback HTTP server with
`POST /quote`, `GET /orders/:orderId` and `POST /orders/:orderId/payout`. The
payout route needs `x-operator-signature`, the HMAC for `payoutLine(orderId)`.
The server reads `NIGHTOWL_BTC_DESK_OPERATOR_SECRET` at startup and refuses to
start without a strong value. Run it with
`node src/cli.ts btc-desk-server --host 127.0.0.1 --port 8610 --btc-xpub zpub...`;
that command uses the read-only Electrum watcher (`BITCOIN_RPC_URL` overrides
the default mainnet endpoint) and a mock payout, and saves orders to
`./data/btc-desk-orders.json` by default (`--state <path>` changes it). Before
real orders, run `node src/cli.ts btc-desk-smoke --btc-xpub zpub... --index 0`
to check the derived address and scripthash against the same endpoint, or add
`--smoke-check` to `btc-desk-server` to run it at index 0 before listening; a
failed check stops startup. The CLI
uses a watch-only native SegWit account xpub or zpub to derive a fresh address
per order on `/0/index`; fixed `--btc-address` mode allows one order only.
Programmatic callers can pass `watchOnlyXpub` or inject `newBtcAddress`. The
stored file holds public order fields only, with no operator secret or
signature. Payout idempotency survives a restart, and the restart tests cover
both the desk core and the HTTP server. No private key lives in the repo. The
payout is still mocked, so the prototype sends no real BTC or NIGHTOWL.

- Build a separate desk service and order ledger. Keep it out of the public
  node RPC.
- Add a watcher interface that can use a mock in tests and a real read-only BTC
  source in production.
- Add operator-only payout using the existing NIGHTOWL transfer path.
- Test: dust refusal, wrong sat amount, wrong BTC address, duplicate
  `txid`, duplicate order, restart after credit, crash before payout, reorg
  below the confirmation count, treasury balance too low and concurrent orders.

**Gate 2:** all tests pass and the service refuses to credit without a watched,
confirmed BTC payment and operator authorization.

### Phase 3: small live pilot

- Fund a small NIGHTOWL treasury wallet. Set low caps. Approve each payout by
  hand at first.
- Test one small real BTC order end to end. Reconcile BTC received, NIGHTOWL
  sent and on-chain hashes.
- Publish the risk statement: the desk is an operator-run service, not a
  trustless bridge. It does not provide a BTC sell route or a market price.

**Gate 3:** one real order, one manual replay test and one reconciliation pass.
Only then raise the cap.

### Phase 4: EVM market path

If buyers need an EVM market, return to the custodial wNIGHTOWL plan. The BTC
desk does not create wNIGHTOWL, DEX liquidity or a Binance listing.

## Stop conditions

Stop the NIGHTOWL BTC desk if any of these is true:

- No NIGHTOWL treasury wallet is funded and controlled.
- No real read-only BTC watcher and confirmation policy is in place.
- Credit or payout can run without operator authorization or without a matching
  confirmed BTC output.
- Daily reconciliation does not match BTC received to NIGHTOWL sent.
- The operator cannot support refunds or manual review.
- Legal or compliance review says the desk cannot serve the target market.

Do not copy the ZPC live BTC address gap into NIGHTOWL. Do not launch a request
route that has no configured operator BTC address.
