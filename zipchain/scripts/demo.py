# Run the whole thing in one process, no servers. Mines a few blocks and
# redeems the prizes so you can sanity-check it quickly.
#   python scripts/demo.py

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from zipchain import store
from zipchain.block import Block
from zipchain.blockchain import Blockchain
from zipchain.puzzle import compute_archive_digest, decrypt_payload, encrypt_payload, mine
from zipchain.rewards import issue_redemption_token, mock_fulfilment, verify_token
from zipchain.util import canonical, now
from zipchain.wallet import new_wallet


def ensure_samples():
    if not store.load_archives_index():
        print("no archives yet, generating samples...")
        import admin
        admin.cmd_make_samples(type("A", (), {"count": 3})())


def main():
    ensure_samples()
    config = store.load_config()
    catalogue = store.load_catalogue()
    archives = store.load_archives_index()
    reserved = store.load_json(store.RESERVED_PATH, [])
    secret = config.get("node_secret", "dev-secret")

    chain = Blockchain(config, reserved)
    miner = new_wallet()
    ids = sorted(archives.keys())
    print(f"premine wallets: {len(reserved)}, miner {miner['address'][:12]}..")
    print(f"difficulty: {chain.expected_difficulty()} bits\n")

    for _ in range(6):
        height = chain.height + 1
        archive_id = ids[height % len(ids)]
        entry = archives[archive_id]
        zip_path = store.archive_path(entry["file"])

        digest = compute_archive_digest(zip_path)

        # prove the unlock works
        prize_plain = canonical({"item_id": entry["item_id"], "secret": entry["payload_secret"]})
        decrypt_payload(encrypt_payload(prize_plain, digest), digest)

        block = Block(height, now(), chain.last_block.hash, archive_id, digest,
                      miner["address"], chain.expected_difficulty(), 0, "")
        block.nonce, block.hash = mine(block.header_bytes(), block.target_bits)
        summary = chain.add_block(block, digest)

        item = next(i for i in catalogue if i["id"] == entry["item_id"])
        token = issue_redemption_token(secret, miner["address"], item, seed=block.hash)
        fulfil = mock_fulfilment(secret, token, catalogue)

        prize = summary["prize_wallet"]
        print(f"#{height} {archive_id}  nonce={block.nonce:<7} hash={block.hash[:16]}..  "
              f"+{summary['reward']}tok  prize wallet={prize['address'][:12]}..  "
              f"shop item={item['name']}  "
              f"price=${chain.token_price_aud()}")
        assert chain.ledger[prize["address"]] == summary["reward"]
        # the shop is still there for the demo; the block's prize is the wallet
        assert verify_token(secret, token)
        assert fulfil["status"] == "accepted"

    print(f"\nheight {chain.height}, {len(chain.wallets)} prize wallets paid "
          f"{sum(chain.ledger.values())} tokens, shop price ${chain.token_price_aud()} AUD")


if __name__ == "__main__":
    main()
