# ZPC supply and the ZipChain test labels

This page records what ZPC exists on LoverRiver Entangle and what the 75 ZPC
held by two ZipChain test labels would need if we decide to include it later.

Checked on 2026-12-24 against the live ZipChain node:
`GET https://fiatgod.x10.mx/api/zipchain/chain`.

## What LoverRiver ZPC supply includes

- ZPC is a genesis coin in [chain.config.json](../chain.config.json). It has
  0 decimals, a `maxSupply` of `1000000000` ZPC, and 733 allocations.
- The 733 allocations hold **705,005,658 ZPC** in total. That is the full ZPC
  supply on LoverRiver Entangle.
- The live ZipChain ledger at the check date summed to **705,005,733 ZPC** across
  733 address balances and two named labels.
- LoverRiver took the 733 address balances for the genesis allocations. It left
  out the two named labels, which hold **75 ZPC**. The difference is exact:
  705,005,733 - 75 = 705,005,658.
- The ZPC supply tests assert the count 733 and the sum `705_005_658n`
  ([zpc.test.ts](../test/zpc.test.ts), [coins.test.ts](../test/coins.test.ts)).
  Do not change them while the 75 ZPC stays out.

## The two excluded labels

| ZipChain ledger key | Balance | Where it comes from |
| --- | ---: | --- |
| `0xphp-port-check` | 25 ZPC | The miner identity (`MINER`) in [php-node.check.mjs](../../zipchain-worker/test/php-node.check.mjs) |
| `0xphp-self-mined` | 50 ZPC | The address sent to `POST /mine` in [php-node.check.mjs](../../zipchain-worker/test/php-node.check.mjs) |
| **Total** | **75 ZPC** | |

- Both keys are strings used as miner labels by the PHP node checks. They are
  not 20-byte addresses, and no private key controls them.
- They are bookkeeping entries, not spendable accounts. The account seed notes
  the same thing: [account-seed.sql](../../deploy/x10hosting/db/account-seed.sql)
  skips them as "bookkeeping labels, not addresses".
- Because they are not valid addresses, they cannot sign a transfer on ZipChain
  or LoverRiver. The 75 ZPC is deliberately excluded from LoverRiver ZPC supply.
- ZPC has no mint transaction after block 0. Genesis allocations are the only
  place new ZPC enters the chain.

## If we include the 75 ZPC later

Including it raises LoverRiver ZPC supply to **705,005,733 ZPC** and adds 75 ZPC
to a treasury address. That is still below `maxSupply` by 294,994,267 ZPC, so
`maxSupply` does not need to change. The hard part is where the allocation
enters, because the running chain already has its genesis.

There are two valid ways to do it:

### 1. In a new genesis (before a chain starts)

Add the 75 ZPC to `genesis.coins[0].allocations` in `chain/chain.config.json`:

- Use a valid `fl…` treasury address. Choose the address before the first block.
- If the treasury address already has a ZPC allocation, add 75 to that entry.
  Do not add a second entry for the same address; the config rejects duplicate
  allocations.
- Keep the total at or below `maxSupply` (`1000000000`). 705,005,733 is inside
  the cap.
- Update the supply tests and docs to the new count and sum.
- Every node must use the new `chain.config.json` from block 0.

This cannot be applied to the running chain by editing the file. Genesis
allocations fold into the genesis state root and genesis hash. A changed config
is a different chain, and nodes refuse a data directory from another genesis.

### 2. In a hard fork on the running chain

Mint the 75 ZPC once to a fixed treasury `fl…` address at a chosen future block.
This needs all of the following:

- A consensus rule and new fork height. The 75 ZPC must be credited once, at
  the same block, on every node. Replays and restarts must not credit it twice.
- A named treasury `fl…` address, fixed before the fork and published with the
  release.
- Code and tests for the credit, plus supply accounting, explorer/API checks and
  updated supply tests (the genesis allocation count stays 733; the new mint is
  recorded separately).
- Every node upgraded before the fork height. A node on the old code will not
  agree with the new block.

No current transaction type or config switch can do this. A normal transfer
cannot stand in for it, because the labels have no key and are not valid
addresses. Without either a new genesis or a hard fork, the 75 ZPC stays out of
LoverRiver ZPC supply.

## Decisions before any work

1. Which `fl…` address receives the 75 ZPC?
2. New genesis or a hard fork? A running chain needs a fork and a fork height.
3. Update this page and the supply tests when the answer is known.
