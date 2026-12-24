# How it fits together

## The puzzle

The archive is what makes this "zip-based". Two things happen with it:

1. The miner downloads it, unzips it, and SHA-256s the contents in sorted order.
   That gives `archive_digest`. The node keeps its own copy of the archive and
   computes the same digest, so a miner can't lie about what's inside. The digest
   is also the key to the block's encrypted payload, so you only get to read the
   prize after you've actually done the unzip.

2. On top of that the miner grinds a nonce until
   `SHA256(header || nonce)` is below the difficulty target. That's the part that
   decides who wins the block and orders the chain.

Block header that gets hashed: index, prev_hash, timestamp, archive_id,
archive_digest, miner_address, target_bits.

## Pieces

- `zipchain/puzzle.py` - digest, target, mine, payload encrypt/decrypt
- `zipchain/block.py` - the Block and its PoW check
- `zipchain/blockchain.py` - genesis, validation, ledger, consensus, token price
- `zipchain/rewards.py` - signed tokens + mock fulfilment
- `zipchain/wallet.py` - addresses + premine wallets
- `node.py` - http API (below)
- `miner.py` - the client loop
- `admin.py` - registers archives / catalogue / wallets

## Node endpoints

GET:

- `/` - the web UI
- `/info` - height, peers, archives, coin name
- `/chain` - full chain + ledger + price
- `/challenge` - next block's puzzle
- `/archive?id=ID` - download an archive
- `/archives`, `/catalogue`, `/price`, `/balances`
- `/nodes/resolve` - pull peers' chains and take the longest valid one

POST:

- `/block` - submit a mined block, get back the reward + token
- `/mine`, `/redeem` - used by the web buttons
- `/receive_chain` - a peer pushing its chain
- `/nodes/register` - add peers
- `/fulfil` - redeem a token

## Consensus

Longest valid chain. When a node accepts a block it pushes its chain to peers
(`/receive_chain`); any node can also pull and reconcile via `/nodes/resolve`.
`replace_chain` re-checks every block (including recomputing each archive digest)
before switching, and rebuilds the ledger from the premine snapshot plus the
adopted chain's rewards.

## If this ever goes past prototype

- Swap the XOR payload cipher in `util.xor_cipher` for AES-GCM, and the wallet
  scheme for real ECDSA signatures. Both are one file each.
- `expected_difficulty()` is fixed; add a retarget if block times matter.
- `mock_fulfilment` is the one spot to wire a real shipping/delivery provider.
- All the token knobs are in `config.json`. Read the token note in the README
  before promising anyone anything about value.
