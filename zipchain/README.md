# ZipChain

A small proof-of-work blockchain where the mining puzzle is built around zip
archives. A miner downloads an archive, unzips it, hashes the contents to get a
digest, uses that digest to open an encrypted prize payload, then grinds a nonce
to actually win the block.

**The prize is a wallet.** Winning mints a fresh keypair and pays the block
reward into it; the miner gets the address and the private key in the response
that accepted the block, and the key is not shown again. The address is
`0x` + 40 hex — the shape the other chains in this app use — but it is not an
Ethereum key and cannot spend on an EVM chain. The art/merch shop below is a
demo that the deployed node no longer serves: blocks pay wallets, not items.

Written in plain Python 3 (standard library only, nothing to `pip install`).
SHA-256 comes from `hashlib`.

## Running it

Python is installed at `%LOCALAPPDATA%\Programs\Python\Python312\python.exe`.
The commands below call it directly so PATH doesn't matter. Open PowerShell in
this folder.

```powershell
$py = "$env:LOCALAPPDATA\Programs\Python\Python312\python.exe"

& $py admin.py make-samples          # sample archives + a starter catalogue
& $py scripts\demo.py                # mine a few blocks + redeem, all in one process
& $py scripts\verify_two_nodes.py    # spins up 2 nodes and checks they sync
& $py -m unittest discover -s tests  # tests
```

For the browser version just double-click `START.bat` (or run a node and open
http://127.0.0.1:5000).

## Two nodes + a miner

`run_two_nodes.ps1` launches two peered nodes in their own windows. Manually:

```powershell
$py = "$env:LOCALAPPDATA\Programs\Python\Python312\python.exe"
& $py node.py --port 5000 --peers http://127.0.0.1:5001   # window 1
& $py node.py --port 5001 --peers http://127.0.0.1:5000   # window 2
& $py miner.py --node http://127.0.0.1:5000 --loop 3      # window 3
```

The miner broadcasts on submit so both nodes land on the same height. You can
also force a pull with `GET http://127.0.0.1:5001/nodes/resolve`.

## Adding your own archives and merch

Everything you add is just JSON + zip files under `data/`. You don't edit the
chain code.

```powershell
$py = "$env:LOCALAPPDATA\Programs\Python\Python312\python.exe"

& $py admin.py add-item    --id merch-009 --name "Hoodie" --type physical --price 60
& $py admin.py add-archive --file "C:\path\to\your.zip" --id lib9 --item merch-009 --secret CODE9
& $py admin.py gen-reserved --count 69     # the premine wallets
& $py admin.py list
```

Restart the node after changing archives so it picks them up.

Replacing an existing archive in place is not "adding" one: its digest
(`compute_archive_digest`) is also the key that XORs its block's prize payload,
so every block already mined against the old bytes becomes unreadable and the
Python node drops a saved chain whose blocks no longer match. Keep the old file
if those prizes still matter — `data/retired-archives/2026-10-30/` is the
worked example, and the PHP node keeps each block's own `archive_digest`, so its
chain survives a repin unchanged.

Files worth knowing:

- `data/archives/*.zip` and `data/archives_index.json` - the puzzles
- `data/catalogue.json` - merch / art
- `data/reserved_wallets.json` - premine wallets (keep private, it has the keys)
- `config.json` - difficulty, reward, coin name, and the token price settings

## A note on the token

The client asked for a coin that "inflates / goes up in value / bounces to 100%
/ works like Bitcoin and can be spent on a card". What's actually doable, and
what's in here:

- We control the supply (mining issues coins up to `max_supply`) and the price
  the coin sells for *inside this app's shop*, which steps up on a schedule. The
  "rebound at 24% mined" is one of those in-app price events.
- We can't make the real market value of a coin go up. Nobody can, Bitcoin
  included, that comes from people buying and selling on open markets. The price
  numbers here are a shop price, not a market value and not an investment.
- Getting it listed on exchanges or spendable on a card is a separate thing that
  needs exchanges, liquidity, payment providers and (in Australia) ASIC sign-off.
  That's out of scope here and should get proper legal advice first.

So treat this as a puzzle/redemption game, not a financial product.

## Layout

```
config.json          chain + token settings
zipchain/            core code
  util.py            hashing, json, the payload cipher
  wallet.py          addresses + reserved wallets
  puzzle.py          the zip PoW
  block.py           Block + hashing rules
  blockchain.py      chain, validation, ledger, token price
  rewards.py         redemption tokens + mock fulfilment
  store.py           disk paths
node.py              the node (http)
miner.py             the miner
admin.py             add archives / merch / wallets
web/index.html       browser UI
scripts/             demo + two-node check
tests/               unit tests
data/                archives, catalogue, wallets, saved chains
```

See `ARCHITECTURE.md` for how it fits together.
