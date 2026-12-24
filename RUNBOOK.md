# Sweep runbook

Moving POL and ERC-20 tokens off old Polygon wallets into one destination.
README-level: `transfer.py` (sweep + reports), `newwallet.py` (keys), `balances.py`
(quick native check), `test_tool.py` (regression suite).

Use this interpreter — the `python3` on PATH is a broken Windows Store stub:

```
export PY="/c/Users/suzig/AppData/Local/Programs/Python/Python312/python"
```

`export` matters: without it the variable is set in the shell but not passed to
child processes, so anything that shells out would not see `$PY` and would fall
back to the broken `python3` stub.

## 0. Before anything moves

| Step | Command | Why |
|---|---|---|
| Back up the destination key | copy `wallet/` to a USB stick or password manager | without it the swept funds are unrecoverable |
| Encrypt the destination key | `$PY newwallet.py --encrypt wallet/polygon-safe-1.key` | prompts twice, writes `…keystore.json`, deletes the plaintext |
| Confirm the destination address | `$PY newwallet.py --verify wallet/polygon-safe-1.keystore.json` | prints `0x0638d742…8Ed9e1` |
| (optional) explorer key for token discovery | `printf '%s' 'KEY' > .explorer.key` | must be an **Etherscan V2** key; the old PolygonScan V1 API is retired |

Do not paste a private key or password into a chat, a shell argument or a commit —
anything that lands in a transcript must be treated as burnt.

## 1. See what you have

```
$PY transfer.py --holdings 0xOLD1 0xOLD2          # addresses only, no keys, no risk
$PY transfer.py --read-addresses                  # every wallet/*.key, no pasting
$PY transfer.py --holdings 0xOLD1 --discover-tokens --api-key-file .explorer.key
```

Per wallet this prints native POL, every known/listed token, and a USD value per
line from a keyless price feed.

| Line | Meaning |
|---|---|
| `native : 12.5 POL ($1.12)` | balance and spot value |
| `120.44 USDC  $120.40  0x3c49…` | amount, value, contract |
| `no quote` | no price feed entry — the token is not valued, not necessarily worthless |
| `SKIP: ERC-721 contract…` | an NFT, not a fungible token; the sweeper will not touch it |
| `SKIP: symbol advertises a link/claim` | airdrop spam |
| `SKIP: … holds 60% of supply - typical airdrop pattern` | unlisted token you own most of |
| `note: odd symbol` | advisory only, still sweepable |
| `value  : $1,234.56` | native + priced tokens for that wallet |
| `sweep gas: n/a - nothing to move here` | the wallet is empty; nothing to sweep and no gas needed |
| `total value: …` | across all wallets, with `(excludes N unpriced position(s))` when applicable |
| `2 skipped as NFT/spam` | footer count of contracts the sweeper will refuse to touch |

## 2. Rehearse (default — nothing is signed for real)

```
$PY transfer.py --to 0x0638d742492272379aae34FC5607fEd98b8Ed9e1 \
                --keys wallet/old1.key wallet/old2.key
```

Add `--discover-tokens --api-key-file .explorer.key` to include tokens found in
each wallet's history, or `--tokens 0x…,0x…` for specific contracts.

Source keys can be plaintext (`wallet/old.key`) or encrypted
(`wallet/old.keystore.json`); `--key-dir` picks up both. The first keystore
prompts at a hidden prompt (`Password for old.keystore.json:`); later ones try
that password first and only prompt again if it does not decrypt, saying
`unlocked with the password from earlier in this run`. The password is never
read from a pipe, an argument or a file, so this has to be a real terminal.
Encrypting the old wallets before the sweep means the keys are never on disk in
the clear, not even while the sweep runs.

| Line | Meaning |
|---|---|
| `sources   : N wallet(s)` | wallets being swept |
| `native balance : 592.7 POL` | as read at plan time |
| `token holdings : 7` | flagged tokens are listed separately as `x … SKIP: …` |
| `would sweep : 592.5 POL native + 7 token(s)` | what will actually move |
| `! not enough POL for gas` | this wallet is skipped entirely — top it up or sweep it manually |
| `dry run: 8 transaction(s) signed and verified, none broadcast` | signatures were produced and sender-checked, then discarded |
| `would send token … / native …` | the exact transfers, in order (tokens first, POL last) |
| `summary written to sweep-….json` | the plan, for later diffing |

Check the destination address on every line before continuing.

## 3. Send

```
$PY transfer.py --to 0x0638d742492272379aae34FC5607fEd98b8Ed9e1 \
                --keys wallet/old1.key wallet/old2.key --broadcast
```

Watch for these first two lines — the gate is the tool refusing to send money
from a build whose own tests fail:

```
checks    : running test_tool.py before touching any funds ...
checks    : passed (N checks, N passed, 0 failed)
```

Then, per transaction: `tx 0x…  status=0x1`. `status` anything other than `0x1`
means the transaction reverted — its line is reported but the funds did not move,
and verification will say so.

## 4. Read the verification block

Every broadcast ends by re-reading the chain:

```
verification: destination received all 8 transfer(s); source is empty
```

or

```
verification: 3 problem(s) after 8 transaction(s)
  ! shortfall on token 12.5 USDC -> dest: expected +12.5 USDC, destination gained 0 USDC
  ! source still holds 592.71986715 POL
  ! source still holds 9.885164 USDC (0x3c49…)
```

| Message | What it means | What to do |
|---|---|---|
| `destination received all N transfer(s)` | every signed amount arrived | done |
| `shortfall on …` | the destination gained less than was signed | check that hash on Polygonscan. `status=0x1` for a token means the token's transfer logic did nothing (frozen, fee-on-transfer, blacklist). Nothing to retry until the cause is known |
| `source still holds X POL` | the POL leg was smaller than the balance, or skipped | normal when it equals one transfer's gas (~0.0065 POL). Larger: run `--holdings` again and re-sweep |
| `source still holds N TOKEN` | that token was not swept (blocked, or balance re-read failed) | sweep it explicitly with `--tokens 0x…` if it is real |
| `verification` absent | the run was a dry run, or nothing needed moving | none |

Arrival is checked as `gained >= expected`, so a surplus (someone else sent to
the same address mid-sweep) is not an error.

## 5. After the sweep

1. `$PY transfer.py --holdings 0x0638d742492272379aae34FC5607fEd98b8Ed9e1`
   — confirm the funds are there and readable.
2. Re-sweep leftovers if the amount is worth more than the gas.
3. Retire the old keys: delete `wallet/old*.key` once their wallets are empty and
   the transaction history no longer matters. Empty ≠ useless: an old key can still
   be used to sign messages.
4. Keep `sweep-….json` — it is the record of what was sent, with hashes.

## 6. Paying many people from one wallet

A sweep empties *one* wallet into *one* destination. Paying 169 people a fixed
amount each is the other shape, and it has its own tool.

1. Put the recipients in [recipients.csv](recipients.csv), one per line:
   `address,amount,label`. You need **their** addresses — the addresses of the
   wallets the recipients control.
2. Dry run (signs and checks every transfer, sends nothing):
   `$PY payout.py --from wallet/operator.key --file recipients.csv`
3. Read the totals: `recipients`, `total`, and `gas`. At ~310 gwei a transfer
   costs ~0.0065 POL, so 169 payouts cost ~1.1 POL in fees on top of the money
   itself. The dry run is a signing rehearsal, so it takes ~50 s for 169 rows.
4. Fund the payer with `total` + gas, then `--broadcast`. The suite must pass
   first, the balance is re-read and the nonce taken from the chain immediately
   before signing, and every recipient is re-checked afterwards for a shortfall.
5. Keep `payout-….csv` — one row per recipient with the transaction hash. That
   file is your receipt log; hand it to anyone who asks where the money went.

If every recipient gets the same amount, skip the amount column and pass the
total instead: `$PY payout.py --from wallet/operator.key --file recipients.csv --split 2112.5`
The total is divided evenly; any leftover wei go one each to the first recipients,
so the amounts add up to exactly the total.

If a payout is interrupted, rerun it with `--resume` pointing at the receipt CSV
from the interrupted run: `$PY payout.py --from wallet/operator.key --file recipients.csv --resume payout-….csv --broadcast`.
Recipients already marked `0x1` (mined successfully) are skipped. If any row is
marked `unknown`, the tool refuses to continue: check that transfer on-chain
first, because it may already have arrived.

Rules the tool enforces, all of them before anything is signed: a bad address or
amount stops the whole run, a duplicate recipient is refused (`--allow-duplicates`
if you really mean it), and paying the payer itself is refused.

## 7. Preflight a contract verification

`deploy_series_base.py` (Base) and `qdt_polygon.py` (Polygon) submit a deployment's
source to Basescan / Polygonscan. `verify --check-only` makes every decision that
submission would make and then stops, so a pipeline can ask "would this submit
cleanly?" without a record write, an explorer call or a transaction.

```
$PY deploy_series_base.py verify --check-only           # Base
$PY deploy_series_base.py verify --check-only --json    # one object, for CI
$PY qdt_polygon.py verify --check-only                  # Polygon
```

It needs an RPC and the Etherscan v2 key (`--api-key-file` or `ETHERSCAN_API_KEY`).
It does not read the operator keystore, so a preflight runs where the signing key
is not present.

The first failure stops the run, and the exit code says which check that was.

| Exit | State | What it means for a preflight | What to do |
|---|---|---|---|
| 0 | `ready` | record, chain, inputs, key and claim all agree — `verify` would submit | run `verify` |
| 0 | `already` | the record is already verified; nothing would be submitted | nothing |
| 1 | `no-record` | no record names what to verify | `plan` |
| 1 | `unreadable` | the RPC did not answer the chain read | `plan` shows which RPC answers |
| 1 | `mismatch` | record and chain disagree (chainId, code, owner/bridge or admin) | `plan`, then fix the record |
| 1 | `inputs` | the rebuilt inputs no longer hash to the record's pins: the source moved since the deploy | restore the source revision the record pins |
| 2 | — | usage: `--check-only` on a command other than `verify`, or another bad flag | fix the command |
| 3 | `no-key` | no explorer key, so the submission could not be attempted | set `ETHERSCAN_API_KEY` or `--api-key-file` |
| 6 | `inflight` | a submission for this address was started and never answered | look at the explorer before submitting again |
| 7 | `busy` | another run holds the claim | wait for that run to finish |

`pending` (5) and `unreached` (6) cannot come out of a preflight — nothing is polled
and nothing is sent — but `inflight` still exits 6: something was already sent by an
earlier run, and this one will not add to it.

### Why it writes nothing

- **The record.** No `verificationAttempt`, no `verificationGuid`, no
  `verifiedOnBasescan`: the file is byte-identical after the run. That is the point —
  a marker left by a preflight would make the next real `verify` exit 6 as `inflight`,
  and a guid would make it poll a submission that never happened.
- **The explorer.** No POST and no "is this already verified" lookup: the run sends no
  request at all.
- **The claim.** Taken only to prove nothing is mid-flight (the `busy` refusal) and
  released on exit, so a preflight cannot leave a lock behind.
- It does rewrite `build/basescan-standard-json.json` and
  `build/basescan-constructor-args.txt` (`build/qdt/polygonscan-*.json|txt` on
  Polygon): those are the exact bytes the hash check compares with the record's pins,
  and they are what `verify` would have written anyway.
- `--assume-not-sent` is an action, not a check: it clears a recorded marker before the
  preflight and therefore does write the record. A plain preflight never needs it.

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `refusing to broadcast: the regression suite failed` | fix the code, or run `$PY test_tool.py` to see the failure. There is deliberately no bypass |
| `refusing to broadcast: the regression suite is missing` | `test_tool.py` was moved or deleted; restore it |
| `refusing to broadcast: could not run the regression suite` | Python could not start `test_tool.py`; check the interpreter path |
| `wrong password for … (nothing was signed)` | that keystore's password was wrong and the run stopped before signing; re-run it |
| `… is encrypted: the password must be typed at an interactive terminal` | run it in a real shell window — a piped or scripted password is refused |
| `… holds neither a 32-byte hex key nor a V3 keystore` | the file is not a key; check you pointed at the right path |
| `explorer refused the request … Invalid API Key (#err2)` | the key is not an Etherscan V2 key, or it does not cover Polygon |
| `token discovery needs an explorer API key` | set `POLYGONSCAN_API_KEY` / `ETHERSCAN_API_KEY` or pass `--api-key-file .explorer.key` |
| `! nonce moved 0 -> 2 since planning` | another transaction went out from that wallet; the tool used the current nonce and carried on |
| `! <token>: balance moved since planning, sending …` | the amount changed while planning; the fresh amount was signed |
| `- native: not enough left to cover its own gas, POL sweep skipped` | gas ate the remainder; sweep again after the token transfers settle |
| `! not enough POL for gas - nothing will be sent` | the wallet cannot pay for its own sweep; send it ~0.02 POL first |
| `all Polygon RPCs failed` | try again; the tool rotates three public endpoints |
| password prompt refuses to run | it needs an interactive terminal — not a pipe, not a script, not a chat |

## Known limits

- **Broadcast has not been run against mainnet by the author.** The signing, gas
  model, drift handling and verification are covered by the suite, but the first
  real send is yours. Start with the smallest wallet.
- **NFTs cannot be enumerated** without an indexer (Blockscout returns 403); the
  report only flags NFT-like contracts among those it examines.
- **Verification proves arrival, not accounting** — see the surplus note in §4.
- Gas moves: at ~310 gwei a plain transfer costs ~0.0065 POL and a token transfer ~0.020 POL (~3× that).

## web9999 maintenance pipeline

The scheduled web9999 maintenance is separate from the sweep above. The task
names are `x10_agent`, `x10_ai_review`, `x10_autoip` and `x10_mirror_push`.

### What the pipeline reads from .env

Every deployment detail lives in `.env` at the repository root, which is
git-ignored; no tracked script names this account. A variable that has no
default below is **required**, and its absence is a refusal that names it rather
than a guess: `x10_deploy.py status` without `.env` prints
`no X10_REMOTE_DIR in .env: hosted paths and database names are deployment data,
so nothing here guesses them`. The process environment wins over the file; a
missing file is simply an empty set.

| Variable | Required | What it is |
|---|---|---|
| `X10_REMOTE_DIR` | yes | the account's `public_html` path on the host, e.g. `/home/<user>/public_html`. `X10_API_REMOTE` and `X10_API_WORK_DIR` derive from it |
| `X10_SITE_DB` | yes | the site database: `x10_deploy.py` records uploads in its `web9999_deploys` table, and `x10_agent`/`x10_ai` read it |
| `X10_DB_HOST` | yes | MySQL server `x10_fuse` connects to |
| `X10_DB_NAME` | yes | the mirror database `x10_fuse` writes (`x10_fuse.py push`) |
| `X10_DB_USER` | yes | MySQL user, granted to `X10_DB_NAME` and `X10_SITE_DB` |
| `X10_DB_PASSWORD` | yes | that user's password |
| `X10_DB_PORT` | no, `3306` | MySQL port |
| `X10_CPANEL_HOST` | yes for `x10_deploy` | cPanel server host or URL; the API is called at `https://<host>:<port>` |
| `X10_CPANEL_PORT` | yes for `x10_deploy` | cPanel API port, normally `2083` |
| `X10_CPANEL_USER` | yes for `x10_deploy` | cPanel account user |
| `X10_CPANEL_TOKEN` | yes for `x10_deploy` | cPanel API token; `push`/`pull` refuse without it |
| `X10_API_SOURCE` | no, `build/web/api/web9999` | the local API tree that `push_api` uploads |
| `X10_API_REMOTE` | no, `$X10_REMOTE_DIR/api/web9999` | where that tree is deployed on the host |
| `X10_API_WORK_DIR` | no, the parent of `X10_REMOTE_DIR` + `/.x10-api-deploy` | staging and backup directory used while the API directory is swapped |
| `X10_LIVE_URL` | no, the published page | origin `x10_deploy.py verify` fetches |
| `AI_API_KEY` (or `OPENAI_API_KEY`) | only for `x10_ai.py review` | key for the drafting endpoint; without it `review` exits 3 and changes nothing |
| `AI_API_BASE` | no, `https://api.openai.com/v1` | any OpenAI-compatible chat-completions endpoint |
| `AI_MODEL` | no, `gpt-4o-mini` | model `review` asks for a patch |

The values are credentials and account identity: keep them in `.env`, never in a
command line, a chat or a commit. `README.md` covers what each tool does with
them; this table is only what a fresh checkout has to set before any of them can
run.

### Coin refresh schedule

The host's cPanel cron is the only scheduled coin refresh: it runs the deployed
PHP file locally every six hours. The GitHub workflow is manual-only, with
`workflow_dispatch` and no `schedule`, so it does not run automatically alongside
the host cron. Both paths call the same
`public_html/api/web9999/coins.php`; neither path deploys page or API code.

#### Primary schedule: cPanel cron (host-local)

In cPanel → Cron Jobs → Add New Cron Job, use the schedule `17 */6 * * *` and
this command (cPanel reads the five fields in the account/server timezone, not
UTC):

```sh
/usr/local/bin/php "$HOME/public_html/api/web9999/coins.php" >> "$HOME/coins-refresh.log" 2>&1
```

`$HOME` is the cPanel account home, so the path is
`$X10_REMOTE_DIR/api/web9999/coins.php`; `X10_REMOTE_DIR` is normally
`/home/<user>/public_html`. This executes the already-deployed file in place
and does not upload, rebuild or swap the page or API directory. If
`/usr/local/bin/php` is not the account's PHP CLI, replace it with the absolute
path printed by `which php` in cPanel Terminal; cron does not inherit an
interactive shell's `PATH`. If the cron runner does not expand `$HOME`, replace
it with the account's absolute path, such as
`/home/<cpanel-user>/public_html/api/web9999/coins.php`. The log redirect is
optional but keeps a failed refresh visible.

Direct CLI execution refreshes the coins: `coins.php` treats `PHP_SAPI ===
'cli'` as a refresh request and skips the HTTP token check entirely. No
`WEB9999_REFRESH_TOKEN` is needed for this path. Add `--chain=<name>` to
refresh one chain instead of all of them.

#### Manual fallback: token caller (HTTP)

Use this for a one-off refresh, when the host's PHP CLI is unavailable, or when
the host cron has failed. It is not a second schedule. POST to the same endpoint
with the token in `X-Web9999-Token`; set `WEB9999_REFRESH_TOKEN` in the calling
shell or in the repository secret. Do not paste it into the cPanel cron command
line or a commit. The value is the raw token, not a `Bearer` credential:

```sh
curl -fsS --max-time 120 -X POST \
  -H "X-Web9999-Token: $WEB9999_REFRESH_TOKEN" \
  https://fiatgod.x10.mx/api/web9999/coins.php
```

The endpoint does not read a request body and does not require
`Content-Type`; `--data '{}'` would be ignored. It checks the header with
`hash_equals`, answers `503` when the host has no configured token, and `403`
when the header is missing or wrong. Add `?chain=<name>` to refresh one chain.
A full refresh visits 17 chains with a two-second pause between calls, so allow
at least 120 seconds.

`coins_refresh.py` sends this request. `.github/workflows/coins-refresh.yml`
uses it for manual runs only (`workflow_dispatch`); the host cron remains the
only scheduler. The workflow needs `WEB9999_REFRESH_TOKEN` as a repository secret
and must be on the default branch for GitHub to offer **Run workflow**. From a
checkout, the manual commands are:

```sh
gh workflow run coins-refresh.yml
WEB9999_REFRESH_TOKEN=... python3 coins_refresh.py
```

The token is never printed by the caller, and a missing token exits `2` before
any request. This contract is from
`api/web9999/coins.php` in `lovewebconnection-cli` at commit
`5d367cb0bf01992345a5469c64cfc13319d62a78`.

#### Verify a fresh read without deploying

Run the host command once (in cPanel Terminal, or wait for the next cron tick),
then read the public endpoint. This is a GET only; it does not push, upload or
alter the page or API tree:

```sh
python3 - <<'PY'
import json
import time
import urllib.request

url = "https://fiatgod.x10.mx/api/web9999/coins.php"
with urllib.request.urlopen(url, timeout=30) as response:
    payload = json.load(response)

if payload.get("ok") is not True:
    raise SystemExit(f"coin read failed: {payload.get('error') or payload}")
rows = payload.get("coins") if isinstance(payload.get("coins"), list) else []
reads = [row["read_at"] for row in rows
         if isinstance(row, dict) and isinstance(row.get("read_at"), (int, float))]
if not reads:
    raise SystemExit("no coin row has read_at; the refresh did not write a reading")
newest = max(reads)
age = int(time.time()) - newest
print(f"newest read_at: {newest} ({age}s ago)")
if payload.get("stale"):
    raise SystemExit("the endpoint still reports stale")
if age > 86400:
    raise SystemExit(f"the reading is older than 24h: {age}s")
print("fresh read confirmed")
PY
```

`read_at` is the per-chain epoch-seconds value the page uses. A successful
refresh moves at least one row's `read_at` forward, clears `stale`, and leaves
the API directory unchanged. Run the verifier before and after the host command
when you need proof that it changed a row; otherwise it only proves the stored
reading is already fresh. Do not use `x10_deploy.py push` or `verify` as a
freshness check: `push` uploads code, and `verify` only proves the deployed
files answer.

Run the local mock test (no production request) with:

```
python3 -m unittest test_coins_refresh -v
```

`--url` overrides the endpoint for staging or a local mock.

### Published host: FiatLord dashboard
### Published host: Loveriver Entangle dashboard

**Production is the live dashboard**:
<https://loveriver-entangle-dashboard-u777fu.freebuff.site> (site
`7c9a1f3e-2b64-4d58-9a71-3e5c8d0b4f26`, environment `06c1761f-…`). That is the
only URL that serves the page. The site record is named `Loveriver Entangle
dashboard` and its host starts with the same words, so the page, the hub row in
it and this runbook name one site.

The name and the URL are written **once**, in `build/live-host.json`.
`build/check_live.py` reads the URL from that file, and
`build/check_live_host.py` fails when this section or the hub row in
`build/web/index.html` says something else. CI runs it, so a rename that reaches
one place and not the others is a red build instead of a stale host in a
schedule.

The preview environment is **unpublished**:
`loveriver-entangle-dashboard-u777fu-preview.freebuff.site` answers 404, so do
not quote it as a preview of what is live. Deploying does not publish: a new
build can be uploaded to an environment and still be offline, so check the
environment's `published` flag before saying a URL is live, not the fact that a
deployment succeeded.

The site this replaced, `fiatlord-live-crypto-dashboard-9jx1bv.freebuff.site`
(site `fae2424c-44d4-41e2-8a33-01a01800735c`), is unpublished and answers 404.
Its code and its D1 rows are kept: unpublishing never deletes either. Do not
quote that host as the live dashboard.

The deploy manifest cannot carry the name. `build/site-loveriver-entangle.deploy.json`
accepts only `entrypoint`, `compatibilityDate`, `modules`, `compatibilityFlags`,
`assetsDirectory`, `spa`, `runtime`, `realtime` and `cache`; an extra `site`
block is refused with `unknown field "site"`. The name lives in the site
record, so this section and the hub row in `build/web/index.html` are where the
repo states it. The site's D1 is bound as `DB` (one per environment), and the
deploy that follows the storage step is what attaches it.

The site counts **once** against the six-published-site allowance, even though
it has two environments, because a site is counted once while either one is
published. Unpublishing preview does not free the slot while production stays
published; both environments have to be unpublished to free it.

### Public copy: build/make_site_loveriver_entangle.py

The dashboard published through `build/site-loveriver-entangle.deploy.json` is staged, not
hand-copied. `build/site-loveriver-entangle` is disposable output: rebuild it from the
sources rather than editing it, or a stale file will be uploaded silently.

```
$PY build/make_site_loveriver_entangle.py --check   # what would change; writes nothing
$PY build/make_site_loveriver_entangle.py           # rebuild the staged tree
```

The set comes from `build/web/index.html` and the same-origin files it
references, so the PHP sources, htaccess drafts and `.bak`/`.preburn` copies
sharing `build/web` never enter the published tree, and a page that points at
one is refused. Files outside the set are removed from the staged directory and
bytes are copied verbatim, so the deploy publishes exactly what `build/web`
holds now. Exit 1 means the page cannot be served as it stands - a referenced
file is missing - and the tree should not be published until it resolves.

#### Deploying from a clone: wrangler.jsonc

`build/site-loveriver-entangle.deploy.json` targets Freebuff Sites and names a site and a
database that belong to this account. `wrangler.jsonc` is the same deployment
for any Cloudflare account: the worker as `main`, `build/site-loveriver-entangle` as its
assets with the SPA fallback behind the worker, and D1 bound as `DB`. Only the
database id needs editing.

The two deploy targets are the renamed ones:

| What | Name in `wrangler.jsonc` |
| --- | --- |
| Worker | `loveriver-entangle-dashboard` (`name`) |
| D1 database | `loveriver-entangle-prices` (`d1_databases[0].database_name`) |

1. Create the database, then paste the id it prints into `wrangler.jsonc`:

```
npx wrangler login
npx wrangler d1 create loveriver-entangle-prices
```

   It prints the new database's `database_id`. Put that value in
   `wrangler.jsonc`, in the entry that is already there, and leave
   `database_name` alone:

```jsonc
"d1_databases": [
  {
    "binding": "DB",
    "database_name": "loveriver-entangle-prices",
    "database_id": "<the id wrangler printed>"
  }
]
```

   Leave a value of `REPLACE_WITH_DATABASE_ID` in place and the deploy fails: the
   binding needs a real id. An account that ran the old deploy already has a
   `fiatlord-prices` database and a `fiatlord-dashboard` Worker. This deploy does
   not touch either, so the new names start with an empty table. To keep the old
   rows, list what the account has and paste that id instead:

```
npx wrangler d1 list
```

   If you reuse the old database, set `database_name` to the name it reports
   (`fiatlord-prices`) as well, so the file and the account agree.

2. Stage the assets, then apply the schema:

```
python build/make_site_loveriver_entangle.py
npx wrangler d1 execute loveriver-entangle-prices --remote --file build/site-loveriver-entangle.schema.sql
```

   Step 2 is optional - the worker creates the table on its first successful
   write - but doing it now means a wrong binding shows up immediately instead of
   as a carry-over that silently never appears.

3. Deploy the Worker, then let a real quote seed the row:

```
npx wrangler deploy
```

   `name` in `wrangler.jsonc` is `loveriver-entangle-dashboard`, so this creates
   that Worker (or updates it on a later run) and prints its
   `<name>.<subdomain>.workers.dev` URL. Read the worker stamp first, so a deploy
   that published another checkout is visible before the prices probe:

```
curl -sS https://loveriver-entangle-dashboard.<you>.workers.dev/api/version
node build/worker-id.mjs
```

   `/api/version` answers `worker` with the stamp in the running Worker; the
   second command prints the stamp of this checkout. They must match.

```
curl -sS https://loveriver-entangle-dashboard.<you>.workers.dev/api/coinspot/prices
curl -sS 'https://loveriver-entangle-dashboard.<you>.workers.dev/api/coinspot/prices?diag=stored'
```

   The probe should answer `"source":"stored"` with `"stored":{"present":true}`.
   There is deliberately no SQL seed: a hand-written row would be served as a
   carried price for five minutes, so the only honest way to fill the table is a
   fetch the worker itself made. Until one succeeds, the probe answers
   `present:false` with `no stored row`, which is the true state of a fresh
   account.

Locally the same binding works offline: `npx wrangler dev`, and once
`npx wrangler d1 execute loveriver-entangle-prices --local --file build/site-loveriver-entangle.schema.sql`.

For a check that needs no Wrangler, account id or production binding, the
repository also has a local SQLite-backed D1 harness:

```
npm run db:hub:local     # apply build/site-loveriver-entangle.schema.sql to .tmp/hub-local.sqlite
npm run test:hub:local   # fresh temp DB, schema, scheduled capture, then hub routes
```

Both commands require Node.js 22.13.0+ on the 22.x line, 23.4.0+, or 24+,
because they use the built-in `node:sqlite` module. That range is recorded in
the root `package.json` `engines` field. `build/hub_d1_local.mjs` checks the
runtime before importing SQLite, so an older runner exits `1` with a version
message and install instruction instead of an import stack trace.

`test:hub:local` stubs the scheduled capture's upstream at `https://hub.invalid`,
so it makes no network request. It applies the real schema, runs the worker's
`scheduled()` path to populate `hub_snapshots`, `hub_source_status` and
`bisq_markets`, and asserts `/api/hub`, `/api/hub/health`,
`/api/hub/sources/<source>` and `/api/hub/markets?currency=usd&limit=1` against
that database. Pass `--keep` to retain the temporary database, or `--db <path>`
to choose one.

Two things about running the Wrangler path locally on Windows:

- **Give the local database a short `--persist-to`.** Miniflare stores it at
  `<persist>/v3/d1/miniflare-D1DatabaseObject/<64 hex>.sqlite-wal`; under a deep
  workspace path that exceeds the 260-character Windows limit, so the directory
  is never created and every D1 call fails with `internal error; reference =
  <id>` while the rest of the worker answers normally. `npx wrangler dev
  --persist-to C:/wrstate` avoids it. Pass the same `--persist-to` to
  `wrangler d1 execute --local`, or the two commands use different databases and
  a row written by one is invisible to the other.
- **A `.env` in the directory you run from becomes the local worker's secrets.**
  Starting at the repository root prints `Using secrets defined in .env` and
  binds those variables to `env` for the local run. That is normal and it does
  not affect D1 - a root-config probe with `.env` loaded answers
  `?diag=stored` with `"source":"stored"` and `"stored":{"present":true}`, the
  same as a config placed outside the root. Run from a clone with no `.env` if
  the local worker should see no real credentials.

A dev server left running against the same `--persist-to` can make the next one
fail with that same `internal error`; stop the old process (its `node.exe`,
`esbuild.exe` and `workerd.exe` children) before starting another.

#### Scheduled hub capture

`wrangler.jsonc` carries the scheduled trigger for the unified hub:

```jsonc
"triggers": { "crons": ["*/15 * * * *"] },
"vars": { "HUB_API_URL": "https://hub.example.com" }
```

Every fifteen minutes Cloudflare runs the worker's `scheduled()` handler,
which fetches `${HUB_API_URL}/api/hub` and writes the snapshot to D1: one row in
`hub_snapshots`, one `hub_source_status` row per source, and one `bisq_markets`
row per market. `/api/hub` still serves the latest stored snapshot; the cron or
the authenticated capture route is the only thing that populates it.

`HUB_API_URL` is the public origin of the read-only chain hub server:

```
node src/cli.ts hub-server --host 0.0.0.0 --port 8700
```

Put it behind TLS and replace the example origin in `wrangler.jsonc` before
`npx wrangler deploy`. On Freebuff Sites, set `HUB_API_URL` in Manage site ->
Variables, not in the manifest: the Sites manifest schema is strict and accepts
no `triggers` or `vars` fields.

Sites also has no cron field in that manifest. The deployed worker therefore
exposes an authenticated capture route that runs the same fetch-and-write path:

```sh
curl --fail-with-body -X POST \
  -H "authorization: Bearer $HUB_CAPTURE_TOKEN" \
  -H "content-type: application/json" \
  --data '{}' \
  https://fiatlord-live-crypto-dashboard-9jx1bv.freebuff.site/api/hub/capture
```

Set `HUB_CAPTURE_TOKEN` as a Sites secret (at least 32 characters; for example
`openssl rand -hex 32`) and as the GitHub repository secret of the same name.
The route answers `200` with `{"ok":true,"asOf":"..."}` on a successful
capture, `401` for a missing or wrong bearer token, `503` when the token,
`HUB_API_URL`, or `DB` is missing, and `502` when the upstream or the write
fails. It never returns or logs the token.

`.github/workflows/hub-capture.yaml` runs every fifteen minutes and can be
started by hand with `gh workflow run hub-capture.yaml`. It defaults to the
production origin above; set the repository variable `HUB_CAPTURE_URL` to
override it for another environment. GitHub schedules can be delayed, so the
workflow is the scheduler, not a guarantee of an exact fifteen-minute cadence.

Do not add `triggers` or `vars` to `build/site-loveriver-entangle.deploy.json`; the deploy
is rejected. On a Wrangler clone, the `scheduled()` handler still runs from the
`wrangler.jsonc` cron and does not need the token.

The worker checks do not call the network. They stub `fetch`, exercise both the
populated `*/15` path and `POST /api/hub/capture` (authorized, unauthorized,
unconfigured, upstream failure and method refusal), and assert the requested
URL, the snapshot row, all six source status rows, and both Bisq market rows, so
a capture that stops writing is a staging failure rather than an empty hub
later.

#### Admin gate

`POST /api/admin/login`, `GET /api/admin/session` and `POST /api/admin/logout`
are disabled until the Worker environment has all three secrets below. There is
no built-in identity or fallback credential; an unset or malformed value answers
`503` rather than opening the surface.

| Variable | Required | Value |
|---|---|---|
| `ADMIN_PASSWORD_HASH` | yes | base64url PBKDF2-SHA256 of the admin password, 100000 iterations, 32-byte key |
| `ADMIN_PASSWORD_SALT` | yes | base64url random salt, at least 16 bytes |
| `ADMIN_SESSION_SECRET` | yes | base64url random HMAC key, at least 32 bytes; independent of the password |
| `ADMIN_SESSION_TTL_SECONDS` | no | session lifetime, 60..86400; default 28800 |

Set them with `npx wrangler secret put <NAME>`, or in the Freebuff Sites
environment's Secrets panel. Do not put them in `wrangler.jsonc`, a committed
`.env`, or the repository. The password itself is never stored; only its salted
hash is compared.

A login sets `__Host-fiatlord_admin`, an `HttpOnly`, `Secure`,
`SameSite=Strict` cookie signed with `ADMIN_SESSION_SECRET`. Login and logout
also reject a request whose `Origin` is not this host.

#### Prices: live from CoinSpot, not simulated

The Worker serves `GET /api/coinspot/prices` from CoinSpot's public ticker
(`www.coinspot.com.au/pubapi/v2/latest`, falling back to `/pubapi/latest`), so
the published page runs on real quotes. It is not the dead `fiatgod.x10.mx` PHP
host and not the SPA fallback; the dashboard polls the route every 15 s (60 s
while hidden) and labels the chip `CoinSpot live · Ns ago`, and the simulated
feed only appears when the route itself fails.

If the ticker cannot be reached, the last good snapshot is replayed with every
entry marked `source: "carried"` and `carriedAt`, so the page shows
stale-but-real prices rather than turning simulated.

The snapshot is kept in module scope for a warm isolate and written through to
the site's D1 database (binding `DB`, table `price_snapshot`, one row) so a cold
isolate can read it back; the default cache binding is not permitted on this
host. Storage is a fallback and never the primary: every D1 call is wrapped, so
a missing binding or a failed write costs the carry-over and not the feed, and
the module copy is consulted first so a warm isolate never pays a query.

The write and its table creation run after the answer, scheduled through
`ctx.waitUntil` -- never awaited inside the price route, so a slow or failing
database cannot delay a quote. Only the cold-start read touches D1 before an
answer, and it does not create the table. A stored row is honoured for five
minutes (`STORED_MAX_AGE_MS`) and ignored after that: an isolate revived after a
long outage must not present last week's prices as this minute's. An old row is
left in place rather than deleted -- the next good fetch overwrites it. The
route answers 502 JSON -- and the page falls back to simulated prices -- only
when there is no snapshot in memory and none recent in storage.

Because the write runs after the answer, its outcome would otherwise be
invisible. Every prices answer therefore carries a `snapshot` field describing
the isolate's last mirror attempt: `state` is `idle` (no attempt yet), `pending`
(one is running), `written`, `fresh` (the row was recent enough to leave alone,
with the row's `storedAt` and `ageMs`), `failed` (with a short `error`) or
`unbound` (this host has no `DB`). `written` means the row was read back with the timestamp that
was just written -- a resolved `run()` alone is not evidence of a stored row --
and `changes` is what D1 reported. To confirm storage on the live host, poll the
route and look for `"state":"written"`:

```
for i in 1 2 3 4 5; do
  curl -sS https://loveriver-entangle-dashboard-u777fu.freebuff.site/api/coinspot/prices \
    | grep -o '"snapshot":{[^}]*}'
  sleep 3
done
```

The first answer of a fresh isolate says `pending`; the next one, from the same
isolate, says `written`. A `failed` state here is the signal the old code
swallowed.

A write is skipped, and reported as `fresh`, when the stored row is younger than
`MIRROR_MIN_INTERVAL_MS` (one minute). Polling must not spend the database's
write allowance: a dashboard open all day polls every 15 s, which would be about
172k writes a month against a 100k limit, whereas the row only has to be recent
enough to carry, not as new as the answer. The threshold is the row's age, so a
row another isolate wrote counts too, and the carry window (five minutes) is
unaffected. Expect `fresh` on most polls and `written` about once a minute.

The read side cannot be observed the same way: a host that already holds a price
answers from module scope and never touches the row, so an ordinary 200 says
nothing about storage. `GET /api/coinspot/prices?diag=stored` forces exactly the
cold-start steps -- read the stored row, carry it -- and nothing else: no ticker
call, no module snapshot, no write. It answers the body a just-booted isolate
would serve, plus:

- `diag: "stored"` -- this is the probe, not an ordinary answer.
- `source: "stored"` (200) or `"none"` (502, with `error` naming the reason).
- `stored: {present, ageMs}` -- always present, used or not: whether the table
  holds a row at all and how old it is. `present: true` with an `ageMs` past the
  five-minute window is the expired-and-ignored case; `present: false` means the
  table is empty. Without this a stale row and an empty table both answered 502.
- `isolate: "cold"` or `"warm"` -- whether this host already held a price when
  it answered, so a forced read on a warm host is not mistaken for a cold start.
  `?diag=cold` always reports `"cold"` because it drops that snapshot first.
- `cleared: true` or `false` -- whether this request let go of the host's module
  snapshot before reading (`true` only on `?diag=cold`).
- `ageMs`, and the usual carried body (`prices` with `source: "carried"`,
  `carriedAt`, `snapshot`) on the 200. The 502 carries no `prices`.

The 502 `error` is one of: `stored row is older than 5 minutes` (row there, too
old), `no stored row` (table empty), `no DB binding`, `stored row is unreadable`,
or `stored row read failed: ...`.

```
curl -sS 'https://loveriver-entangle-dashboard-u777fu.freebuff.site/api/coinspot/prices?diag=stored'
```

A 200 with `"source":"stored"` proves the row is readable and that the carried
answer the cold path builds from it works in production. Right after a deploy
the probe reports `isolate: "cold"`, which is a genuine cold-start read from D1.
A 502 with `"stored":{"present":true,...}` proves the row survived and was only
ignored for its age, so the window is the reason no prices came back; the probe
never deletes or rewrites the row (it only selects).

`isolate` describes the host that answered, not the probe: once a live fetch has
run in an isolate, every later probe served there reports `isolate: "warm"`, and
which host answers a request is routing's choice, not something a caller can ask
for. So do not read `"warm"` as a failure -- it only means the request landed on
a host that had already fetched.

For a repeatable cold read use `?diag=cold`. It lets go of the isolate's module
snapshot and then runs exactly the cold-start branch -- read the row, carry it
-- so one request always takes the path a newly booted isolate takes. It answers
the same body as `?diag=stored` with `"isolate":"cold"`, `"cleared":true` and
the row's `ageMs`. Nothing is deleted from storage and nothing is written; only
memory is dropped, and the next ordinary request refetches as it would on a host
that had never answered, so the prices path is untouched.

```
curl -sS 'https://loveriver-entangle-dashboard-u777fu.freebuff.site/api/coinspot/prices?diag=cold'
```

Run it within five minutes of a good fetch, because the carry is refused outside
that window (`STORED_MAX_AGE_MS`): later than that the same request answers 502
`stored row is older than 5 minutes`, which still proves the row is present but
carries no prices. An eviction can also leave `?diag=stored` reporting `cold` on
its own, but only while the row is fresh and only as routing luck; `?diag=cold`
is the one to quote in a check.

Any other `diag` value is refused with 400 rather than served as a live answer,
so a typo cannot look like a successful probe.

`build/check_site_worker.mjs` covers these paths under `--check`: live fetch,
snapshot reuse, carried replay, the scheduled write-through, a cold start served
from storage, the 502 when storage is empty or unreachable, a store that blocks
forever without delaying the answer, the reported mirror outcome (pending,
written, fresh, unbound, a failing store, and a write the read-back does not
confirm), the stored-row probe (cold, warm, no row, no binding, stale row, no
write, no ticker call, the presence and age it reports for both a stale row and
an empty table, and the refusal of an unknown flag), the expired `?diag=cold`
502 body pinned byte for byte (`stored.present` true, `ageMs` just past the
window, `cleared`, no prices, SELECT only), and the build-identity answer (the
worker id matching the source, the shell hash, the `db` binding, the per-isolate
read, and the method refusal).

#### Build identity: which code and which page a host serves

`?diag=stored` answers where the prices came from and says nothing about which
build answered. `GET /api/version` does. Production currently answers:

```
{"ok":true,"worker":"19ca0fd6378c","assets":"42bd57698900","db":"bound"}
```

That is the 30 November 2026 hub build, not current `main`. A host built from
the source in this checkout answers
`{"ok":true,"worker":"a86f49e2be68","assets":"3cf4bdcd06c0","db":"bound"}`;
recompute `worker` with `node build/worker-id.mjs` after any edit.

- `worker` is sha256 of `build/site-loveriver-entangle.worker.js` with that value zeroed
  out, so it moves with any edit to the worker and can be recomputed from a
  clone: `node build/worker-id.mjs`. It is stamped by
  `node build/worker-id.mjs --write`, and the harness fails when the stamp is
  stale, so a worker edit without a restamp cannot ship a host that misreports
  which code it runs.
- `assets` is the same kind of hash over the shell the host serves. The shell
  names the bundles by content hash, so rebuilding the staged tree moves it even
  when the worker is untouched; `null` means the assets binding could not
  answer.
- `db` is `bound` or `unbound`: whether the `DB` binding exists at all. A deploy
  that lost the binding and a deploy that is merely old look identical from the
  prices route until the upstream dies and there is nothing to carry, and one
  call distinguishes them. It says nothing about whether the row is readable
  -- that is what `?diag=stored` and `?diag=cold` answer.

A deployment built from this checkout answers the two values this checkout
computes, which is what makes "is production what I just built" a single
request instead of an inference. Neither value says anything about a commit
hash: a deploy uploads the file verbatim, so there is nothing to inject one at.

> **Production warning (30 November 2026).** The live host is a separately built
> hub build, not `main`: worker `19ca0fd6378c`, assets `42bd57698900`, `db`
> `bound`. It serves the 20,756-byte hub shell and its `/api/networks` proxy.
> Current `main` serves a 3,372-byte shell and the same allowlisted
> `/api/networks` proxy, so that path no longer distinguishes `main` from the
> hub. Its worker id moves with the source (`node build/worker-id.mjs`); do not
> expect the old `6c6268d1010a` value. The live hub worker id is still in no
> commit in this repository's history, so its exact source cannot be reproduced
> from `main`.
>
> **Do not redeploy current `main` unchanged.** That would replace the live hub
> with the smaller shell even though the proxy route remains. Recover or commit
> the hub source and assets first, or make a deliberate rollback and record it
> here.

#### Recovery and rollback: the hub build or current main

The warning above has two outcomes, and they are not interchangeable:

| Destination | Source | `/api/version` | Shell | `/api/networks` | `check_live.py` |
| --- | --- | --- | --- | --- | --- |
| Restore the 30 November hub | production deployment history | worker `19ca0fd6378c`, assets `42bd57698900`, `db: "bound"` | 20,756 bytes | 400 JSON | exit 4 (known exception) |
| Deliberately roll back to `main` | this checkout at `main` | worker from `node build/worker-id.mjs`, assets `3cf4bdcd06c0`, `db: "bound"` | 3,372 bytes | 400 JSON | exit 0 |

The hub's worker source is not in this repository, so nothing here can rebuild
it: `git checkout` and `build/make_site_loveriver_entangle.py` produce the `main` row, not
the hub row. The proxy route alone is not the hub: the 20,756-byte shell and its
`/assets` bundle are still unrecovered. A saved copy of the live shell or its `/assets` files is also not
enough, because the worker id is a hash of the worker source they do not
contain. Restore the deployment, or recover the source or build artifact first.

Both destinations use the same production `DB` binding and `price_snapshot`
row. A code and asset rollback must not unbind, recreate or wipe that database;
if a deploy asks to do any of those, stop.

##### Check the host before touching it

Run this against the production URL and keep the output with the deployment
record. It is the same block to repeat afterwards.

```
HOST=https://loveriver-entangle-dashboard-u777fu.freebuff.site
curl -sS "$HOST/api/version"
curl -sS -o /dev/null -w 'shell %{http_code} %{size_download}\n' "$HOST/"
curl -sS -o /dev/null -w 'networks %{http_code}\n' "$HOST/api/networks"
for try in 1 2 3 4 5; do
  prices=$(curl -sS "$HOST/api/coinspot/prices")
  echo "$prices" | grep -o '"snapshot":{[^}]*}'
  echo "$prices" | grep -q '"state":"\(written\|fresh\)"' && break
  sleep 2
done
for try in 1 2 3 4; do
  cold=$(curl -sS "$HOST/api/coinspot/prices?diag=cold")
  echo "$cold" | grep -o '"diag":"[^"]*"\|"source":"\(stored\|none\|unbound\)"\|"cleared":[^,}]*'
  echo "$cold" | grep -o '"ageMs":[0-9]*' | head -1
  echo "$cold" | grep -q '"source":"stored"' && break
  sleep 2
done
$PY build/check_live.py; echo "check_live exit=$?"
```

Both builds answer `/api/networks` without an endpoint as 400 with
`{"ok":false,"error":"Add the fiatgod.x10.mx API endpoint first."}`. That 400 only
says the proxy is present and refuses an empty endpoint; it is not proof that the
upstream is healthy. The proxy also refuses a non-default port and encoded
dot-segment traversal in the endpoint path with a 400 before it contacts the
upstream. The shell size is the quickest way to tell which page tree
is live: 20,756 bytes is the hub, 3,372 bytes is `main`.

The loops above stop when the mirror reports `written` or `fresh` and the cold
read reports `stored`; a first `pending` or `source: "none"` is the write still
settling, not a failure. If they never settle, fix storage first; a version
rollback will not repair them. A good preflight also has `db: "bound"`, a cold
read with `diag: "cold"`, `cleared: true`, and an `ageMs` inside five minutes.
`check_live.py` exits 3 on the hub and 0 on `main` when they pass.

##### Restore the 30 November hub

This receipt belongs to the previous site, which is now unpublished. Use it to
compare an old build; it is not the way back to the live dashboard.

1. In Freebuff Sites, open site `fae2424c-44d4-41e2-8a33-01a01800735c` and its
   production environment `8eeb1769-f582-4216-a26f-3a2233ab4ee9`.
2. Open the deployment or activity history and select the deployment receipt
   `740a0fd6-1d50-4eee-887f-614ec847ccd8`, idempotency key
   `deploy-20261130-live-note-01`, completed
   `2026-11-30T18:38:53.198Z`. This is the final hub deployment, not the
   earlier `live-allnets-01` deploy from 18:37.
3. Use the history's rollback or redeploy action for that receipt, then confirm
   the production environment is still `published`. Deploying alone does not
   publish, and Unpublish followed by Publish is not a rollback: it resumes the
   current saved deployment, not the 30 November one.
4. Run the preflight block again after the rollout settles. Expect worker
   `19ca0fd6378c`, assets `42bd57698900`, the 20,756-byte shell, the 400
   `/api/networks` answer, and `check_live.py` exit 4.

If the history exposes the receipt but no rollback or redeploy action, stop.
There is no command in this repository that can reconstruct that worker, and
deploying `main` is the next option, not a restore. If you recover a candidate
source or build artifact, do not deploy it on faith: `node build/worker-id.mjs
--check` must print `19ca0fd6378c current`, and the shell it stages must be
20,756 bytes. A mismatch means it is not the documented build.

##### Deliberately roll back to current main

This is the explicit choice to replace the hub. It keeps the allowlisted
`/api/networks` proxy, shrinks the page from 20,756 to 3,372 bytes, and changes
both version ids. Do it only when that loss of the hub shell is intended.

1. Start from the branch that should be live, and refuse to continue if it is
   not clean or not current:

   ```
   git status --short          # must print nothing
   git fetch origin
   git switch main
   git merge --ff-only origin/main
   ```

2. Confirm the worker source and staged tree before publishing:

   ```
   node build/worker-id.mjs --check     # prints the current source id
   $PY build/make_site_loveriver_entangle.py --check
   ```

   The check must report every worker check passing and the manifest still
   routing `/api/coinspot/prices` to `site-loveriver-entangle.worker.js`. Stop on any
   fault; do not stage over it.

3. Rebuild the disposable tree, then deploy `build/site-loveriver-entangle.deploy.json`
   to the same production environment and publish it:

   ```
   $PY build/make_site_loveriver_entangle.py
   ```

   Use the Sites deployment path for this manifest. Do not use
   `npx wrangler deploy` for the Freebuff host: `wrangler.jsonc` is the
   bring-your-own-Cloudflare-account variant and still carries
   `REPLACE_WITH_DATABASE_ID`.

4. Run the preflight block again after the rollout settles. Expect the worker
   id printed by `node build/worker-id.mjs`, assets `3cf4bdcd06c0`, the
   3,372-byte shell, the 400 `/api/networks` answer, `check_live.py` exit 0, and
   production still `published`.

If the `main` deploy or its post-check fails, restore the hub receipt from the
previous subsection rather than leaving a half-published mix of the two builds.
The production warning above remains the description of what was live before
this rollback; do not silently rewrite it as if the hub had never existed.

#### Scheduled live check: is the host still the clone, with working storage?

Everything above says what a host should answer; nothing in the repo looked at
whether it does. `build/check_live.py` asks, and the `live-check` workflow runs
it every 30 minutes, so a stale deploy or a broken carry is noticed instead of
discovered by hand during an outage.

A push to `main` also runs it when it touches the check (`.github/workflows/live-check.yaml`,
`build/check_live.py`, `build/live-host.json`) or anything production runs
(`build/site-loveriver-entangle.worker.js`, its `.worker.bundle.js`, the deploy
manifest, the schema, `build/worker-id.mjs`) or the page under `build/web`. Those
are the pushes that can leave the host behind, so they are the ones that start a
check without anyone asking.

Trigger it by hand with `gh workflow run live-check.yaml`, or from
Actions -> live-check -> "Run workflow". The API equivalent names the same file:

```
POST /repos/emeraldjewels4-rgb/fiatlord/actions/workflows/live-check.yaml/dispatches
{"ref": "main"}
```

##### Run it without a push: the timer on the host

GitHub's schedule is best-effort and delivers only a small fraction of its ticks,
so the host asks itself. `deploy/vps/loveriver-entangle-live-check.timer` runs
`/opt/loveriver-entangle/live-check.sh` every 30 minutes, and 5 minutes after boot.

Every call that touches the network has a deadline: `git fetch` and `git clone`
get `LIVE_CHECK_GIT_TIMEOUT` (120 s), the dispatch gets 30 s, and the unit carries
`TimeoutStartSec=15min`. The timer starts the next run only after this one exits,
so without those limits one call that hangs on a broken network would hold every
later run and the box would go quiet. A git call that hits its limit exits 2 with
`did not answer within 120 s` in the reason; any other git failure keeps its own
status, as in `cannot clone <url> (git exited 128)`, because a DNS or key problem is
not a slow network. Both show in `live-check.log` as a problem, not as a host
failure.

Disabling or removing the timer stops every run, so only the outside heartbeat
notices. A run that does happen - by hand, or after the schedule is put back -
reads the unit's own state and fails when it is not `enabled` and `active`, the
same way it fails on a backup that is too old. `LIVE_CHECK_TIMER_UNIT` names
another unit. Leave it out to use the default; an empty value fails the run,
because empty used to switch the timer check off without a word.

That script:

1. keeps a shallow checkout of `main` in `/opt/loveriver-entangle/check-src`
   (`git fetch` then `reset --hard`, or a clone on the first run);
2. runs `build/check_live.py` from that checkout, so the answer compares the host
   with the repository and not with itself; exit 3 (behind) and exit 4 (the
   documented exception) are warnings. It passes `--data-dir` and `--backup-dir`, so the run
   also asserts that the timer that started it is enabled and waiting, free space
   on the data filesystem, the size of `prices.sqlite` plus its WAL, the age of the
   newest backup, and that the newest backup restores;
3. when the host fails the check, records it with `report-failure.sh` - the same
   `/var/lib/loveriver-entangle/FAILED` marker a failed deploy leaves - and clears
   that marker on the next pass;
4. when `LIVE_CHECK_DISPATCH_TOKEN` is set in `/etc/loveriver-entangle.env`, asks
   GitHub to run the workflow too, so Actions records the run and its summary;
5. when the check could not run (no git, timeout, python3, node or curl; a checkout that
   will not fetch; a clone that fails), the heartbeat report could not be sent (a
   wrong token, a network error, an unexpected HTTP code), or GitHub will not take
   the dispatch (a missing or refused token, a network error, an unexpected HTTP
   code), writes `/var/lib/loveriver-entangle/live-check.log` and
   `/var/lib/loveriver-entangle/LIVE-CHECK-PROBLEM` and exits 2. It does not touch
   `FAILED`: a bad token or a failed heartbeat is not a broken host. The log keeps
   the history; the problem marker goes away on the next clean run;
6. when `LIVE_CHECK_SLACK_WEBHOOK` is set, posts one Slack message with the reason
   as soon as the failure starts, and one more saying the check passes again when
   it clears. A failure that is still current sends nothing, so a broken host does
   not repeat itself every 30 minutes. Without that variable the failure stays on
   the box and nobody hears about it;
7. when `LIVE_CHECK_HEARTBEAT_URL` is set, reports every finished check to an
   outside service: a passing check to that URL, a new failure to `<url>/fail`.
   The service alerts when those reports stop, which is the only way a dead timer
   or a stopped box is noticed. A passing report that cannot be sent is a problem
   (exit 2, `LIVE-CHECK-PROBLEM` and `live-check.log`), not a host failure. Without
   it, silence looks like a healthy host;
8. when the host stays behind main for `LIVE_CHECK_BEHIND_HOURS` (3 by default),
   sends the same Slack alert, so a deploy that never ran does not stay a line in
   the journal. One message per spell, and one when the host catches up;
9. before anything runs, audits its settings: an empty `BACKUP_COPY_DIR`,
   `LIVE_CHECK_HEARTBEAT_URL` or `LIVE_CHECK_TIMER_UNIT`, a misspelled
   `LIVE_CHECK_*`/`BACKUP_*` name, or a heartbeat URL that is not `http(s)://`
   fails the run and names the key. A setting that is simply absent is not an
   error: `LIVE_CHECK_HEARTBEAT_URL` prints a line saying no heartbeat is sent,
   and `BACKUP_COPY_DIR` a `skip` line saying the off-box copy was not checked.

##### Make the failure reach you: the Slack webhook

`FAILED` is only on the host, so a failure there is invisible until someone logs
in. The timer posts to Slack instead:

1. In Slack, make an incoming webhook for the channel that should hear about a
   broken host, and copy its URL (it starts `https://hooks.slack.com/services/`);
2. add it to `/etc/loveriver-entangle.env` as
   `LIVE_CHECK_SLACK_WEBHOOK=https://hooks.slack.com/services/...`, then keep that
   file at `0640 root:loveriver-entangle`;
3. check it works. A passing run sends nothing, so make a failing one without
touching the host: a `python3` that exits 1 stands in for a failed check.

   ```
   mkdir -p /tmp/fakepy
   printf '#!/bin/sh\nexit 1\n' > /tmp/fakepy/python3 && chmod +x /tmp/fakepy/python3
   sudo env PATH=/tmp/fakepy:$PATH LOVERIVER_ENTANGLE_DATA_DIR=/tmp/lc \
     LIVE_CHECK_SRC=/opt/loveriver-entangle/check-src \
     /opt/loveriver-entangle/live-check.sh
   ```

   The channel gets one message, and `/tmp/lc/FAILED` stands in for the real
   marker. Run the same command again: no second message, because that failure is
   still current. Delete `/tmp/lc` when you are done. This test writes under
   `/tmp/lc`, so the real `/var/lib/loveriver-entangle/FAILED` is not touched.

The unit reads the env file at each start, so a new webhook needs no restart. A
message that Slack does not accept (HTTP not 2xx) is printed to the journal and
never changes the result of the check.

The same URL covers a failed deploy or rollback. `report-failure.sh` writes `FAILED`
first, then posts one message with the same reason, so a release that will not come
up or does not answer its health check reaches you away from the box. Both its
callers pass the value through: `loveriver-entangle-alert.service` reads
`/etc/loveriver-entangle.env` itself, and `install.sh` reads that key from the same
file with `env_file_value`. One message per recorded failure; nothing is sent when
the install or the rollback succeeds, and a message Slack refuses is printed to the
journal and never changes the exit status. A live-check failure is the one reason
the recorder does not post: the timer posts that itself, once per spell and once
when it clears, and posting here as well would repeat it every 30 minutes.

A failed restart is the one failure two callers report at once: systemd starts the
alert unit through `OnFailure=`, and `install.sh` calls the recorder itself for the
same restart, about a second later. Both lines stay in `failures.log`, and only the
first message goes out: a restart report inside `LIVE_CHECK_ALERT_DEDUPE_SECONDS`
(120) of the previous restart report is a log line only. The window covers restart
reasons alone, so two unrelated failures seconds apart still each alert.
`test_report_failure_once.py` proves both halves against a local endpoint.

##### Make silence visible: the heartbeat

Nothing on the box can say that the box died, that the timer stopped, or that
someone revoked the webhook. Slack goes quiet, and quiet looks the same as healthy.
The answer is a watcher that lives somewhere else.

`LIVE_CHECK_HEARTBEAT_URL` is a ping URL from an outside service that expects one
report per run - for example Healthchecks.io. Each finished check calls it:

- a passing check (exit 0, or a warning exit 3 or 4) calls the URL itself;
- a new failure calls it with `/fail` on the end, so the service alerts through its
  own email or chat even when the Slack webhook on the box is dead;
- a failure that is still current sends nothing, the same rule as Slack;
- when a passing report cannot be sent (HTTP not 2xx, a wrong token, no curl), the
  run writes `LIVE-CHECK-PROBLEM` and `live-check.log` and exits 2. It does not
  touch `FAILED`: the host itself passed, but the watcher sees silence;
- a check that could not run (exit 2) sends nothing. A broken checkout or a missing
  tool is silence, and silence is the truth there: nobody is checking.

To set it up:

1. make a check at the service. Name it `loveriver-entangle live check`, use the
   simple schedule, set Period `30 minutes` and Grace Time `1 hour`, and add the
   email address and the Slack channel that should hear about a silent box.
   Healthchecks.io is the service `env.example` names; any service with one ping
   URL and a `/fail` suffix works the same way. Copy the check's ping URL. It looks
   like `https://hc-ping.com/9c4a1e9f-...`, one code for that check. Paste only the
   base URL: the script adds `/fail` itself;
2. add `LIVE_CHECK_HEARTBEAT_URL=<ping url>` to `/etc/loveriver-entangle.env`, and
   keep that file at `0640 root:loveriver-entangle`. The unit reads the file at each
   start, so a new URL needs no restart. Leave the line out to run without the
   heartbeat (the check says so); an empty value or a misspelled name fails the
   run. The value must start with `http://` or `https://`;
3. test it. `live-check.sh` reads its settings from the environment only, so a run
   by hand has to load the file first. Otherwise it says
   `LIVE_CHECK_HEARTBEAT_URL is not set`:

   ```
   sudo sh -c 'set -a; . /etc/loveriver-entangle.env; set +a;
     /opt/loveriver-entangle/live-check.sh --ping'
   ```

   It prints `live-check: heartbeat sent (pass)`, and the check shows Up with one
   event. Then send the signal a failure sends, and watch the alert arrive:

   ```
   sudo sh -c 'set -a; . /etc/loveriver-entangle.env; set +a;
     curl -fsS -m 10 "$LIVE_CHECK_HEARTBEAT_URL/fail"'
   ```

   The check shows Down and the service alerts. `--ping` again puts it back Up, and
   the service sends its recovery message. A full
   `sudo /opt/loveriver-entangle/live-check.sh` sends the same report after a real
   check;
4. test the silence: `sudo systemctl stop loveriver-entangle-live-check.timer`,
   wait one period plus the grace (90 minutes), and confirm the service sends its
   alert. Then run `sudo systemctl start loveriver-entangle-live-check.timer`
   again. No run happens while the timer is stopped, so this is the only test of
   the thing the heartbeat exists for.

The heartbeat goes out as soon as the check finishes, before the GitHub dispatch,
so a refused dispatch token does not make a healthy host look silent.

Silence is the alarm. Nothing on this box watches the box: the outside service is
the only thing that notices a dead timer, a stopped VPS, a `live-check.sh` that
someone broke, or a webhook that can no longer be reached. A check that cannot run
at all - a missing tool, a checkout that will not fetch - sends no report on
purpose, because nobody is checking and that is the truth. Keep the grace at about
the length of one sleep or one maintenance window: too short and a reboot pages
you, too long and a dead host stays unnoticed.

A Slack message the webhook refuses is not dropped for good. The next failed run
tries it again while that failure is still current, and stops trying once Slack
accepts it.

##### A deploy that never ran: the behind alert

Exit 3 means the host is healthy but older than the checkout. That is a warning in
the journal, and nobody reads the journal. `LIVE_CHECK_BEHIND_HOURS` (3 by default)
says how long the host may stay behind before the Slack webhook above gets one
message:

- one message for each spell of being behind, not one every 30 minutes;
- one message when the host runs main again;
- nothing for the documented production exception, which is deliberate;
- `/var/lib/loveriver-entangle/LIVE-CHECK-BEHIND` holds the first time the host was
  seen behind, and `LIVE-CHECK-BEHIND-ALERTED` records that the message went out.
  Both go away on a passing run, or when the host is the exception.

With no webhook set the timer keeps the state and the journal line, and sends
nothing. To test it without waiting three hours, set
`LIVE_CHECK_BEHIND_HOURS=0`:

```
mkdir -p /tmp/stub3
printf '#!/bin/sh\necho "warning  the host is not broken, it is behind: it runs the worker from"\necho "warning    worker abc123"\nexit 3\n' > /tmp/stub3/python3
chmod +x /tmp/stub3/python3
sudo env PATH=/tmp/stub3:$PATH LOVERIVER_ENTANGLE_DATA_DIR=/tmp/lc \
  LIVE_CHECK_SRC=/opt/loveriver-entangle/check-src LIVE_CHECK_BEHIND_HOURS=0 \
  /opt/loveriver-entangle/live-check.sh
```

That one sends the message and writes the markers under `/tmp/lc`, so the real
`/var/lib/loveriver-entangle` is left alone. Run it once more and it sends nothing,
because that spell of being behind was already reported.

The last three are what a full disk announces first. SQLite cannot write the
snapshot once the filesystem is full, so the prices stop moving while every route
still answers 200 and the HTTP checks would pass. The timer therefore calls the
check with `--data-dir $DATA_DIR`, `--backup-dir` (default the `backups`
directory beside `live-check.sh`) and `--mirror-dir $BACKUP_COPY_DIR` when that key
is set, and the limits come from
`LIVE_CHECK_MIN_FREE_MB` (512), `LIVE_CHECK_MAX_DB_MB` (2048) and
`LIVE_CHECK_MAX_BACKUP_HOURS` (48) in the env file. Each run prints the measured
numbers, so the journal shows how close the box is to the limit and not only that
today it was fine. A missing backup or a data directory with nothing in it yet is a
`skip` line, not a failure: a fresh install has neither. CI passes no `--data-dir`,
so it reports the same rows as skipped.

The last one is the restore. An age only says a backup file is there; the timer
opens the newest backup read only, in place, and reads `select fetched_at, prices
from price_snapshot where id = 1`. The run passes only when that row comes back with
at least one quote inside it, so a truncated, empty or unreadable backup is a failure
and not a false comfort.

The prices inside must also be recent: `fetched_at` must be inside
`LIVE_CHECK_MAX_BACKUP_HOURS` (48 by default). A fresh file with week-old prices is
what a host whose price writes stopped looks like, and the file age alone cannot see
it. `fetched_at` is read as an epoch number in seconds or milliseconds, or as an ISO
string, so either store format works. A value that is not a time fails the run, and
one in the future counts as fresh because it is a clock that moved, not old prices.

There is no settling rule, and none is needed. `backup.sh` (run daily by
`loveriver-entangle-backup.timer` and before every switch by `install.sh`) writes
each backup with `VACUUM INTO` to `<name>.db.part` and renames it to `<name>.db`
when the file is whole. A rename on one filesystem is one step, so the name this
check looks for only appears complete, and the `.part` file matches neither the
check's glob nor the pruning. A run can land in the middle of a backup and still
read a finished file.

Before the rename, `backup.sh` proves the file: `PRAGMA quick_check` on the
`.part` file must say `ok`, and `select count(*) from price_snapshot where id = 1
and length(prices) > 0` must return 1. If either fails, it prints the reason,
deletes the `.part` file, and stops with
`<name>.db.part is not proven: <reason>`; an install then adds
`the pre-switch backup did not finish, so current was not switched`. So a release
never lands on a backup that is complete but empty or unreadable. A good run says
`checked the backup: quick_check ok, the price row is there`.

```
backup loveriver-entangle-20261212T060000.db, 1.0 h old
restore loveriver-entangle-20261212T060000.db (2.1 MB) -> 5 quote(s) at 2026-12-12T06:14:00Z, 1 ms
prices 1.0 h old (fetched_at 2026-12-12T06:14:00Z)
ok   the prices in that backup are at most 48 h old
```

A week-old row fails with `the prices are 168.0 h old, above 48 h` and the run exits
1, even when the file was taken an hour ago.

It reads in place rather than copying, for two reasons. A copy costs seconds - 1.7 s
for 1.5 GB on this machine - and it needs that much free space, which on a nearly
full disk is the failure the check exists to find. A read-only open touches a few
pages: measured at 0.2-0.5 ms for a 1.5 GB backup, and 0.6-1.0 ms for 99 MB and
500 MB, so the step adds milliseconds to a run whose HTTP checks take about five
seconds. `LIVE_CHECK_RESTORE_TIMEOUT` (20 s) still bounds it, and a file that does
not answer inside that is reported as a failure with `did not answer within <n> s`.
Nothing is written, so a run leaves no file behind. The journal line is
`restore loveriver-entangle-YYYYMMDDTHHMMSS.db (1501.0 MB) -> 5 quote(s) at <time>, 2 ms`;
a broken one says `restore <name> (…) -> failed, 1 ms` and names the reason.

Look at it, or run it now:

```
systemctl list-timers loveriver-entangle-live-check.timer --no-pager
journalctl -u loveriver-entangle-live-check -n 50 --no-pager
sudo /opt/loveriver-entangle/live-check.sh
```

The token is a fine-grained token with `Actions: write` on this repository only.
Without it the timer still checks the host; it just does not create a GitHub run.
The unit reads the env file at each start, so a new token needs no restart.

##### Prove the restore on the box

An age proves a file is there; the restore is the part that says the file is worth
having. After the bundle is installed, run the check against the real data:

```
sudo /opt/loveriver-entangle/live-check.sh
```

Expect these lines, and no message in Slack:

```
backup loveriver-entangle-20261212T061500.db, 1.4 h old
ok   the newest database backup is at most 48 h old
restore loveriver-entangle-20261212T061500.db (2.1 MB) -> 5 quote(s) at 2026-12-12T06:14:00Z, 1 ms
ok   the newest backup restores and its price row reads back
```

The `restore` line names the backup it used, how many quotes its price row carries,
and when that row was fetched. To read one file by hand, without the checker:

```
sudo sqlite3 -readonly /opt/loveriver-entangle/backups/<name>.db \
  "select fetched_at, length(prices) from price_snapshot where id = 1"
```

A row with a non-zero length is a backup that reads. A passing run sends nothing to
Slack; only a failure does.

If the restore fails, the run exits 1, writes `FAILED`, and posts
`loveriver-entangle live check failed on <host>: build/check_live.py exited 1 …`,
so it does not pass quietly. The `FAIL` line names the reason:

- `file is not a database` - the file is truncated or not SQLite. Check `df -h` on
the backups directory and `ls -l` the file, and keep the file: it is the evidence.
- `no row with id = 1` - the backup was taken before the first price write. The next
backup fixes it; do not delete the old ones on that ground.
- `no database backup in <dir> yet` - `LIVE_CHECK_BACKUP_DIR` names a different
directory from the one `backup.sh` writes (the daily timer and `install.sh`),
which is `/opt/loveriver-entangle/backups` unless you moved it.

The daily timer takes a backup on its own, and every upgrade or rollback takes one
before `current` moves; re-running the bundle that is already current does not
(that run prints `already installed` and copies nothing). If no backup exists yet,
wait for the next timer run or take one now with
`sudo /opt/loveriver-entangle/backup.sh`, then run the check again. The next
passing run clears `FAILED` and posts
`loveriver-entangle live check passes again on <host>`.

##### The daily backup timer

`loveriver-entangle-backup.timer` runs `/opt/loveriver-entangle/backup.sh` once a
day at midnight. `Persistent=true` makes a run missed while the box was off start
again at the next boot. Before this timer a backup only came with a deploy, so the
48-hour backup age check really measured the days since the last deploy.
`install.sh` runs the same script before it switches `current` during an upgrade
or a rollback, so both paths write the same file the same way.

The script reads `DATA_DIR` and `BACKUP_COPY_DIR` from
`/etc/loveriver-entangle.env`. It writes to
`/opt/loveriver-entangle/backups/loveriver-entangle-YYYYMMDDTHHMMSS.db`, proves
the copy with `PRAGMA quick_check` and the price row before the name appears,
keeps the last 5 local backups, and copies the new file to `BACKUP_COPY_DIR` when
that is set and keeps the last 5 `loveriver-entangle-*.db` files there too, with
other files left alone. A run with no `prices.sqlite` yet exits 0
and says so. A failed backup leaves no `.part` file and no backup name behind;
the unit shows as failed, and its `OnFailure=loveriver-entangle-alert.service`
writes `FAILED`, adds a line to `failures.log`, and posts to Slack when
`LIVE_CHECK_SLACK_WEBHOOK` is set. A backup that starts at the same time as a
deploy waits on `/opt/loveriver-entangle/backup.lock`, so the two do not overlap.
An empty or relative `BACKUP_COPY_DIR` fails the run and names the key.

```bash
systemctl list-timers loveriver-entangle-backup.timer --no-pager
journalctl -u loveriver-entangle-backup -n 50 --no-pager
sudo /opt/loveriver-entangle/backup.sh     # take a backup now
```

##### Why the cron cannot be fixed from the workflow file

The workflow file is `.yaml` rather than `.yml` because it was renamed once to
test whether a fresh path - and therefore a fresh workflow id - would make the
cron register. At the time it did not.

> **Status update (2026-12-12):** the schedule does fire, but only a small
> fraction of its ticks. The workflow is `active`, the repository is public and
> not archived, the default branch is `main`, and the cron is ordinary syntax.
> The `live-check` workflow has 37 `schedule` runs from 2026-11-25 to
> 2026-12-11, about 2.3 per day against the 48 per day the cron asks for, at
> random times: the last two were `2026-12-11T04:12:58Z` and
> `2026-12-11T21:15:16Z`, 17 hours apart. So the earlier note that no scheduled
> workflow had ever fired is wrong, and so is the idea that registration is the
> problem. Nothing in the repository raises that rate. Use the timer above, or a
> dispatch, when the check has to run on a fixed cadence.

> **Status update (2026-12-03):** GitHub schedule events are firing now. The
> `live-check` workflow has 18 `schedule` runs from 2026-11-25 through
> 2026-12-02, the latest at `2026-12-02T18:07:56Z`; 15 succeeded and 3 failed.
> The cadence is still far below the requested 30 minutes: those 18 runs are
> roughly three per day, and the newest was 13 hours old when checked. Treat
> GitHub as a working but delayed scheduler, not a strict 30-minute one. The
> outage notes below are history; the external dispatch fallback is optional
> rather than required. The coin-refresh workflow is manual-only and is not on
> `main` yet.

The earlier missing cron was repository-wide, not specific to this workflow. A throwaway
`.github/workflows/cron-probe.yaml` containing only `on: schedule: - cron: "*/5
* * * *"` and one `echo` step was committed and registered as its own workflow
id 430466537, `active`, at 14:47:46Z. It then produced no run of any event
across the 14:50Z, 14:55Z, 15:00Z, 15:05Z and 15:10Z ticks (watched to 15:12Z),
and the repository's `schedule`-event count stayed at zero. A minimal scheduled
workflow that GitHub accepts and lists as `active` while never firing is not a
problem with a workflow file, so renaming, editing or re-adding probes tested
nothing: at the time, every scheduled workflow here was affected, and the fix
had to be at the repository or account level, or by triggering runs from outside
GitHub.

What is ruled out, from the repository itself: it is not a fork (`fork: false`,
`parent: null`), not archived and not disabled, the file sits on the default
branch (`main`, the only branch a schedule is read from), the workflow state is
`active`, and the repo is public, so the private-repo scheduling rules and
billing do not apply. The cron line is ordinary syntax, and the 60-day
inactivity disable only reaches a repository with no activity, which this one
has.

That leaves one candidate to check first: a schedule runs as the account that
added it, `emeraldjewels4-rgb` here, and that account is about a month old.
GitHub drops schedule events for an account that is flagged, restricted or
unverified while still listing the workflow as `active`, so the account is the
one thing a check of the repository cannot see. Behind it, scheduled runs are
best-effort on a shared queue: tens of minutes of delay is normal, thirty missed
ticks in a row is not.

A token would settle it, in this order:

- `GET /repos/emeraldjewels4-rgb/fiatlord/actions/permissions` and
  `.../actions/permissions/workflow`: whether Actions and the default token
  scopes are what the workflow assumes.
- `GET .../actions/workflows?per_page=100` (`gh workflow list --all`): `state`
  and `disabled_inactivity` on every workflow, which the anonymous view omits.
- the dispatch `POST` above: that a run starts today, so the schedule is the
  only broken trigger.
- `PUT .../actions/workflows/live-check.yaml/enable`: a 204 and still no
  schedule run points at the account rather than the workflow.

Until that is done, treat `workflow_dispatch` and pushes as the only triggers
that run, and do not count on the 30-minute tick: a stale deploy looks exactly
like one nobody checked.

#### Fallback: dispatch the live check from outside GitHub

Until the schedule runs again, something off GitHub has to ask for a run: that
dispatch `POST`, every 30 minutes, from the machine that already runs the
`x10_*` maintenance tasks. Nothing in this repository changes. No second
workflow, no probe, no secret in a file git can see, and no deploy: the
fallback only asks GitHub for the run the cron no longer starts.

The token is a fine-grained PAT on `emeraldjewels4-rgb/fiatlord` alone, with
`Actions: read and write` and nothing else, expiring in 90 days rather than the
year it is allowed. It lives in
`%USERPROFILE%\.config\loveriver-entangle\live-check-token`, one line, with the file's ACL
limited to that account. It is not in `.env`, and not in the Task Scheduler
action: `schtasks` stores its action text in plain text, so the token goes in
the file and the scheduled command names only the file.

Two files outside the repository, both under `%USERPROFILE%\.config\loveriver-entangle\`:

- `dispatch-live-check.ps1` sends that `POST` with `Authorization: Bearer
  <token>`, `Accept: application/vnd.github+json` and `X-GitHub-Api-Version:
  2022-11-28`, then appends one line to
  `%LOCALAPPDATA%\Loveriver Entangle\live-check-dispatch.log`:
  `2026-11-25T15:52:04Z 204 accepted 412 ms`. The first field is the UTC time
  and the second is what happened.
- `live-check-token`, the file above.

204 is the only success. 401 is a wrong or expired token, 403 a token without
`Actions: write`, 404 the repository or workflow name, 422 a ref the workflow
does not accept; each of those is the number in that second field rather than
a failed task, because a dispatch that is rejected has no other symptom. Two
words stand there when GitHub was never reached: `no-token` when the token file
is missing or empty, followed by the path it looked for, and `error` when there
was no response at all - DNS, proxy, TLS or timeout - followed by that message.
Those are the lines that explain a gap, since nothing else records an attempt
that never left the machine.

From `cmd.exe`, as one line (`%USERPROFILE%` is expanded by cmd):

```
schtasks /create /tn Loveriver EntangleLiveCheck /sc minute /mo 30 /st 00:07 /tr "powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File %USERPROFILE%\.config\loveriver-entangle\dispatch-live-check.ps1"
```

If the home path has a space in it, quote the script path inside `/tr` and
double those inner quotes. The :07 start keeps the tick off :00/:30, where a
cron that starts working again would stack a second run on the same minute.
Dispatches are not deduplicated against scheduled runs, so both would simply
run; `event` in the run list tells them apart, and nothing has to be deleted
when the cron comes back.

That machine is not always on, and this is the fallback's own version of the
problem it exists to catch. Sleep, a shutdown, or a reboot that nobody logs into
skips the tick outright: `schtasks` records nothing for a start it could not
make, so a week of ticks can be lost with a clean log, the task still `Ready`
and no run anywhere to fail. `schtasks /create` has no switch for the catch-up
setting; check "Run task as soon as possible after a scheduled start is missed"
in Task Scheduler, or set `StartWhenAvailable` through `Set-ScheduledTask`, and
a late tick becomes one late run - not the history, and nothing at all for a
box that stays off.

The durable form does not depend on a machine at all: a hosted scheduler that
fires whether or not anything on this desk is powered, running the same `POST`
with the token in that platform's secret store instead of a file. A Cloudflare
Worker with a `scheduled()` handler fits, since the project already ships
Workers: the token goes in through `wrangler secret put`, so it is in neither
the repo nor `wrangler.jsonc` nor this machine's filesystem, and the cron line
lives in that Worker's config. It needs its own Worker and its own trigger - a
`*/30` cron on the existing production Worker would put the dispatcher inside
the thing it checks - and it keeps a smaller version of the same blind spot: a
broken account or a failed deploy is silent until someone reads the run list.

Whichever host runs it, the freshness rule is the check that matters: no
`workflow_dispatch` run in the last 40 minutes is a problem even when every log
line says 204. Nothing on either side announces its own death, so the gap is
closed by looking at the runs, or by an outside observer of that list.

Whether it is working, in two time frames:

- within a minute of a tick: the log line says 204, and
  `GET /repos/emeraldjewels4-rgb/fiatlord/actions/runs?event=workflow_dispatch&per_page=1`
  shows a run whose `created_at` is that tick, `head_branch` is `main` and
  `actor` is the token's owner. `gh run list --workflow=live-check.yaml` lists
  the same run.
- over days: a dispatch run every 30 minutes, with the newest `created_at` never
  more than about 40 minutes old. A longer gap is the failure to watch for, and
  it is silent: a rejected dispatch writes its status to the log and nothing
  else, so an hour-long gap is the signal even while Task Scheduler shows the
  task green.

A dispatch proves the trigger, not the host. `conclusion: success` on that run
means the live check passed; `event: workflow_dispatch` with a failing run means
the fallback works and production does not, which is the alert the schedule was
there to give. The PAT's expiry is the fallback's own scheduled failure: after
writing a new token, run the script once by hand and look for the 204 line.


```
python build/check_live.py                        # the production host
python build/check_live.py --url http://127.0.0.1:8787
```

- `GET /api/version` must name the worker that `node build/worker-id.mjs`
  computes from this checkout, report a 12-hex page id, and say
  `db: "bound"`.
- `GET /api/networks?endpoint=...` must proxy an https `/api/` URL on
  `fiatgod.x10.mx` and refuse every other host, so the hub panel can load a chain
  feed the browser could not fetch itself (that host sends no CORS header).
- An ordinary prices GET must answer quotes; that is what writes the row.
- `GET /api/coinspot/prices?diag=cold` must then read the row back and carry it
  inside the five-minute window. Each quote's `carriedAt` must also be inside
  that window: a dead upstream can be mirrored again with a fresh `fetched_at`
  while the numbers stay frozen, so the row's age alone is not proof that the
  quotes moved. It is retried for a few seconds because the write is scheduled
  after the prices answer, so the first probe can arrive before the row does.

`python build/check_live.py` exits 0 when the host matches, 1 when a check
fails, 3 when the host is healthy and runs an older commit of this checkout, and
4 when it runs the documented 30 November hub build with every other check
passing. The workflow turns 3 and 4 into a warning annotation and a green run,
and the exit code alone says which one happened, so no caller has to read the
output. Production currently takes the documented-exception path:
`19ca0fd6378c` is not in this repository's history, so expect exit 4, not 1,
while the binding, prices and cold read pass. The exception is exact: the worker and assets must both
match, and it skips only the build-identity assertion. A missing binding, a
failed prices answer or a failed cold read still makes the run exit 1.

Every step is retried because a deploy is not atomic: for a few seconds the old
and the new isolate both answer, and the old one reports the previous worker id,
omits `db`, and refuses `?diag=cold` as an unknown flag. The tolerance is short
on purpose, about 15 s in total (`/api/version` 4 tries 3 s apart, the cold read
4 tries 1.5 s apart), because a rollout is measured in seconds and every second
here is a second a stale deploy keeps answering ok. `/api/version` must match
twice in a row, because a single lucky probe also comes out of a host flapping
between the two builds. A rollout ends as a pass with a note saying how long it
took (`version matched twice in a row after 6.1s (try 3); a deploy was
propagating`); a deploy that never landed fails and says how long it waited:
`host answered <id> after 9.1s of retries, so the deployment is old or missing`,
and a host that never settles fails as `matched only on the last try after
9.0s, never twice in a row: the host is alternating between <old>, <new>`.

There are three outcomes for a worker id that does not match, and they are no
longer the same colour. The documented 30 November worker and asset pair is the
known production exception: the check reports it as a warning and still runs the
binding, prices and cold-read checks before exiting 4. If the id is the stamp of
an ancestor commit, the host is healthy and simply runs an older build: the
check names that commit, lists the worker commits after it that are not
deployed, and exits 3, which the workflow turns into a `::warning::` annotation
and a green run with the reason in the summary. If the id is in no commit in the
history - a deployment from somewhere other than this checkout, or a clone too
shallow to walk the worker's commits - it stays exit 1. Deploying from
uncommitted work therefore still shows as a failure, because there is no commit
to name.

Exit 1 lists every failed check, and the reason narrows the cause: an unknown
worker id is a deploy that is not this checkout, `db: "unbound"` is a deploy
that lost its binding, and a 502 from the cold read is storage that is present
but too old, unreadable, or empty.

#### Caching contract: build/site-loveriver-entangle.worker.js

The worker sets two cache policies, plus one rule that keeps them from
colliding. All of it depends on names telling the truth about bytes:

- **`/assets/*` is immutable for a year** (`public, max-age=31536000,
  immutable`). This is only safe because the names are content hashed: a new
  bundle gets a new name, so a URL is served the same bytes forever.
- **The HTML shell is `no-cache`**, checked by content type before path, so every
  navigation revalidates and a new deploy is picked up without a purge.
- **A missing `/assets/` path must never be pinned.** The live host answers an
  unknown path, including one under `assets/`, with the shell and a 200. If the
  header rewrite looked at the path first, the shell would be cached as immutable
  for a year under a bundle name and that URL would stay broken for everyone who
  saw it.

Renaming a bundle without changing its bytes breaks this contract. The new name
is immutable for a year too, so those same old bytes are pinned under a name
that claims to be a different build, and anyone who cached that URL keeps them
regardless of what is uploaded later. Worse, the fallback above means a rename
to a file that is not staged serves the shell as the script. Rename only
together with the bytes, then recompute the hash in the name.

`build/check_site_worker.mjs` asserts all of this and runs from `--check`, so a
later edit to the worker that drops the immutable header, pins the shell, or
answers an `/api` path with something other than JSON fails staging instead of
shipping.

#### Where build/web/assets came from

The two bundles in `build/web/assets` are a saved copy of the live site put
aside on 4 Nov 2026, not output of a build run in this repo -- there are no page
sources here to build from. The JS arrived as build **Euyfrw0y**, one build
behind the `index-BoSs10Hc.js` that the shell used to request: that file was
never recovered (`fiatgod.x10.mx` is unreachable and no archive snapshot
exists), so the shell's `src` was repointed at the build that was actually
here.

That bundle has since been patched by hand. The first patch fixed the one thing
the page could not say, whether its prices were live or carried: the feed chip
read `CoinSpot live` after any successful poll, a replay of the stored snapshot
included. Those three expressions are:

- `yk()` returns `carriedAll`, true when every price in the answer carries
  `source: "carried"`.
- The poll sets the feed to `carried` in that case instead of `coinspot`.
- The chip renders a third state, `Carried prices`, with the row's age and `not
  live`, in sky where live is emerald and simulated is amber.

A second patch extended the default network list from 8 to 38: the `Me` array
now also carries Arbitrum One, Gnosis, Polygon zkEVM, zkSync Era, Linea, Scroll, Mantle, opBNB, Fantom, Celo, Moonbeam, Aurora, Arbitrum Nova, Manta Pacific, Mode, Zora, Taiko, Sei, Berachain, Sonic, Unichain, Fraxtal, Metis, Kaia, Rootstock, Cronos, Kava, BOB, Ink and World Chain, each with its public RPC and
explorer domain. A third patch lets the shell's network-API form feed extra chains in: `Me` now
merges `localStorage["loveriver-entangle.customNetworks"]` ahead of the built-in list, so a
saved feed appears in the selector without a rebuild. The
patched file is `assets/index-b77a18eb5fa9.js`, named by the first 12 hex of the sha256 of its
own bytes rather than by Vite's hash -- the file is not a build output, so the
name says what it is and still matches the bytes. `.github/check_shell_bytes.py`
and `build/check_site_worker.mjs` name the current bundle: an intended change to
the page means new bytes, a new name, and updated pins, which is the point of
both checks.

| file | bytes | sha256 |
| --- | --- | --- |
| `assets/index-b77a18eb5fa9.js` | 978,620 | `b77a18eb5fa9a681367ff29b0205314153306856a3651f7427a10236a29b3557` |
| `assets/index-6o21nwvo.css` | 77,158 | `7aad3033abdbff501f4224f4e3431a2a1b2b83630310ec49814b35da70b087a0` |

Do not do those edits by hand. `build/patch_shell.py` applies the patch, renames
the file to its new hash, updates `build/web/index.html`, `.gitignore`,
`.github/check_shell_bytes.py`, `build/check_site_worker.mjs` and this file,
restages `build/site-loveriver-entangle` and rebuilds the VPS bundle:

```bash
python3.12 build/patch_shell.py --replace 'old text=new text' [--replace ...]
python3.12 build/patch_shell.py --check
```

It writes nothing when the tree already drifts, and `--check` writes nothing at
all: it fails while the page, a pin, the whitelist, the worker check, this file,
the staged tree or the VPS bundle names or holds anything but the one bundle on
disk. A half-done patch therefore cannot pass as a finished one.

The CSS name is the one the shell asked for; the JS name is not. Treat both as
a pinned snapshot: they are not rebuilt from `build/web/*.php`, so a PHP change
published through `x10_deploy.py push` does not reach this page until a newer
bundle can be fetched and staged.

#### Browser and PHP suites without root

CI runs the Playwright specs and the PHP suites with root, so `npm run test:web`
and `apt-get install php-cli` both work there. On a machine without root they
do not, and two failures look like page bugs when they are not: Chromium will
not start without its shared libraries, and text is invisible when no font is
installed. Everything below goes under `/tmp` and touches nothing outside it.

Match the packages to the machine's release first. The block assumes Ubuntu
24.04 (`noble`); read `/etc/os-release` and change the two `noble` lines if the
machine is a different release, or the download finds nothing.

```bash
# One-time: npm package, then Chromium. Never --with-deps here: it calls sudo.
npm ci --no-audit --no-fund
npx playwright install chromium

# Libraries Chromium needs, plus fontconfig and fonts, plus PHP, all unpacked
# into /tmp/pwlibs. The Dir:: options give apt its own state, so no write to
# /var/lib/apt is attempted.
W=/tmp/pwlibs
mkdir -p "$W/etc/apt" "$W/var/lib/apt/lists/partial" \
         "$W/var/cache/apt/archives/partial" "$W/root" "$W/fccache"
printf 'deb http://archive.ubuntu.com/ubuntu noble main universe\ndeb http://archive.ubuntu.com/ubuntu noble-updates main universe\n' \
  > "$W/etc/sources.list"
OPTS="-o Dir::Etc::sourcelist=$W/etc/sources.list -o Dir::Etc::sourceparts=- \
 -o Dir::State::lists=$W/var/lib/apt/lists -o Dir::Cache=$W/var/cache/apt \
 -o Dir::State::status=/var/lib/dpkg/status -o APT::Sandbox::User=$(id -un) \
 -o Debug::NoLocking=1 -o APT::Get::List-Cleanup=0"
apt-get $OPTS update
apt-get $OPTS install --download-only -y --no-install-recommends \
  libglib2.0-0t64 libnss3 libnspr4 libatk1.0-0t64 libatk-bridge2.0-0t64 \
  libcups2t64 libdrm2 libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 \
  libxrandr2 libgbm1 libpango-1.0-0 libcairo2 libasound2t64 libatspi2.0-0t64 \
  libx11-6 libxcb1 libexpat1 fontconfig libfontconfig1 fonts-dejavu-core \
  fonts-liberation php-cli
for f in "$W"/var/cache/apt/archives/*.deb; do dpkg-deb -x "$f" "$W/root"; done

# Fonts need a config that points at the unpacked directory, not /usr/share.
cat > "$W/fonts.conf" <<'XML'
<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "fonts.dtd">
<fontconfig>
  <dir>/tmp/pwlibs/root/usr/share/fonts</dir>
  <cachedir>/tmp/pwlibs/fccache</cachedir>
</fontconfig>
XML
export LD_LIBRARY_PATH="$W/root/usr/lib/x86_64-linux-gnu:$W/root/lib/x86_64-linux-gnu"
export FONTCONFIG_FILE="$W/fonts.conf"
export FONTCONFIG_PATH="$W/root/etc/fonts"
"$W/root/usr/bin/fc-cache" -f

# PHP, on PATH under the name the suites look for. `php8.3` is the file name on
# 24.04; on another release use the version it ships (`ls "$W"/root/usr/bin/php*`).
mkdir -p /tmp/phpbin
ln -sf "$W/root/usr/bin/php8.3" /tmp/phpbin/php
export PHPRC=/tmp/phpbin
export PATH="/tmp/phpbin:$PATH"
php -v
```

Put the exports in a file you can source, because a new shell loses them:

```bash
cat > /tmp/pw-env.sh <<'SH'
export LD_LIBRARY_PATH="/tmp/pwlibs/root/usr/lib/x86_64-linux-gnu:/tmp/pwlibs/root/lib/x86_64-linux-gnu"
export FONTCONFIG_FILE="/tmp/pwlibs/fonts.conf"
export FONTCONFIG_PATH="/tmp/pwlibs/root/etc/fonts"
export PHPRC=/tmp/phpbin
export PATH="/tmp/phpbin:$PATH"
SH
```

```bash
. /tmp/pw-env.sh
npm run test:web -- --reporter=list            # 5 passed: 3 mining, 2 web9999
python3.12 -m unittest database.deploy.test_live_origin -v   # Ran 1 test, OK
python3.12 -m unittest database.deploy.test_live_sse -v      # Ran 2 tests, OK, ~23 s
```

What each failure means:

- `error while loading shared libraries: libglib-2.0.so.0` — `LD_LIBRARY_PATH`
  is not set, or the `.deb` files were not unpacked into `$W/root`.
- `expect(locator).toBeVisible() failed ... Received: hidden` while the text is
  in the HTML — no font is installed. Every text box has zero height, so the
  heading is "hidden" although nothing in the page hides it. Fix the fontconfig
  block, not the page.
- `sudo: The "no new privileges" flag is set` — `--with-deps` was used on a
  container. Install the libraries the way above instead.
- `Permission denied ... /var/lib/apt/lists/partial` — apt ran without the `Dir::`
  options, so it tried to write outside `/tmp`.
- The PHP suites pass with no PHP installed because they are skipped, and a skip
  reads as `OK`. Run `php -v` first: it must print a version.

`/tmp` does not survive a restart of this machine, so the whole block has to run
again after one. Plan for a few minutes for the download, about 325 MB under
`/tmp` (the packages plus what was unpacked from them), and Chromium's own
~170 MB in `~/.cache/ms-playwright`, which `npx playwright install` manages.

### Self-hosted VPS

The dashboard also runs on a plain VPS: the pinned worker unchanged under Node,
with `env.ASSETS` served from `public/` and `env.DB` replaced by SQLite. The
sources, systemd unit, nginx template and full procedure are in
[deploy/vps/README.md](deploy/vps/README.md). Build the bundle with
`$PY build/make_vps_bundle.py`, copy `build/loveriver-entangle-vps.tar.gz` to the host,
extract it and run `sudo ./install.sh` from the extracted tree. Nothing in the
repository connects to the host for you: SSH, DNS and the certificate are
manual steps, documented in that README.

The price snapshot is `/var/lib/loveriver-entangle/prices.sqlite` (plus its `-wal` and
`-shm` files), the only path the unit may write to. The five-minute carry window
and one-minute mirror interval are the Worker's own, unchanged, and
`?diag=cold` reads this file -- so
`$PY build/check_live.py --url http://127.0.0.1:8787` exercises the same contract
as production.

Back up by stopping the unit so the WAL is closed, then copying the directory:

```
sudo systemctl stop loveriver-entangle
sudo tar -czf loveriver-entangle-data.tar.gz -C /var/lib loveriver-entangle
sudo systemctl start loveriver-entangle
```

Reset by deleting the file; the next successful fetch recreates the table and
seeds the row:

```
sudo systemctl stop loveriver-entangle && sudo rm -f /var/lib/loveriver-entangle/prices.sqlite*
sudo systemctl start loveriver-entangle
```

A reset costs the carry-over only: live quotes keep working, and
`?diag=stored` reports `present:false` until the next mirror write.

### Drift reporting: x10_agent
### Drift and coin freshness: x10_agent

`x10_agent` **reports drift and never repairs it**. On each scheduled pass its
`check_drift()` compares every file `x10_deploy` manages with the deployed copy:
`build/web/*.php`, the shared `build/web/live.js`, and the page served at `/`,
whose tracked copy is `build/web/web9999/index.html` against the host's
`public_html/web9999/index.html`. The page is in `x10_deploy.PAGES` precisely
because `push` used to skip it, so a hand edit on the server left no trace. A
missing or changed file is a fault: the output says `FAULT ...; no upload`, the
check returns `False`, and the task exits non-zero.

The same existing scheduled pass reads `/api/web9999/coins.php` and fails when
the response is not `ok`, has no numeric `read_at`, reports `stale`, or whose
newest `read_at` is older than 24 hours. It never refreshes the endpoint and
adds no scheduler. A fault prints `coins : FAULT ...`, makes the pass exit 1,
and is recorded with the other results in `web9999_agent_log`.

It does not call `x10_deploy.push()`, does not write to `public_html`, and does
not restore a previous page, shared asset, API file, or root PHP file. Publishing
stays a deliberate manual action after reviewing the drift:

```
$PY x10_deploy.py status
$PY x10_deploy.py push
```

### Live SSE cost bound

`live.php` is a bounded relay, not a true push source: the host's PHP/MySQL
endpoints cannot notify a reader when data changes. It holds one PHP worker per
reader for at most **15 seconds** (with a **20-second hard PHP execution cap**),
serves at most **8 concurrent readers**, and
allows one upstream read per **10 seconds** across all readers. Readers that
cannot get the cache lock receive the last snapshot marked stale; they never
start a second upstream read. A busy stream closes immediately with a 10-second
retry hint. The browser reconnects with backoff and closes the stream when the
tab is hidden or offline. The shared client is `/live.js`, loaded by both pages;
both it and `live.php` are managed by `x10_deploy` and checked for drift.

The relay's self-URL uses a validated `Host`; when that value is loopback,
private/reserved or single-label, a valid public `X-Forwarded-Host` wins.
Otherwise `X-Forwarded-Host` is the fallback and `SERVER_NAME` is last.
`X-Forwarded-Proto` and `X-Forwarded-Port` describe the public scheme and port,
so an internal proxy name cannot become the API origin. The Host/forwarded cases
are pinned by
`python -m unittest database.deploy.test_live_origin` (it needs `php` and skips
with a reason when the CLI is unavailable).

The lifetime, 8-stream cap, busy retry and shared-upstream read are exercised
against the real `live.php` over HTTP by a local harness with a fake upstream:

```
PHP_BIN=/path/to/php python3 -m unittest database.deploy.test_live_sse -v
```

It takes about 16 seconds because the first case waits for the real 15-second
rotation, and it skips with a reason when no PHP CLI is available.

### Patch drafting: x10_ai_review

`x10_ai_review` **only drafts patches**. The nightly task runs
`build/x10_autoupgrade.cmd`, which invokes `x10_ai.py review`; that writes a
proposal to `build/ai/patch-*.json` and logs the result in
`build/ai/upgrade.log`. It applies nothing and uploads nothing. The
`autoupgrade` in the filename is historical: it selects what to draft, not what
to publish.

The manual `x10_ai.py apply` path is local-only: it validates a saved patch and
writes it under `build/web`, with no `public_html` upload, live verification, or
automatic restore. After reviewing the local diff, publish deliberately with
`$PY x10_deploy.py push`. `$PY x10_broadcast.py --fix` also drafts only; the scheduled
`web9999 broadcast` task remains disabled.
