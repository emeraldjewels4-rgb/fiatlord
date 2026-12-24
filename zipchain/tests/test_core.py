# core tests:  python -m unittest discover -s tests

import os
import sys
import tempfile
import unittest
import zipfile

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from zipchain.block import Block
from zipchain.blockchain import Blockchain
from zipchain.puzzle import (compute_archive_digest, decrypt_payload,
                             encrypt_payload, hash_meets_target, mine)
from zipchain.rewards import (issue_redemption_token, mock_fulfilment,
                              verify_token)
from zipchain.util import now
from zipchain.wallet import generate_wallets, new_wallet

EASY_BITS = 12  # fast for tests


def make_zip(contents: dict) -> str:
    path = os.path.join(tempfile.mkdtemp(), "t.zip")
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as zf:
        for name, data in contents.items():
            zf.writestr(name, data)
    return path


class PuzzleTests(unittest.TestCase):
    def test_archive_digest_deterministic_and_content_sensitive(self):
        z1 = make_zip({"a.txt": b"hello", "b.txt": b"world"})
        z2 = make_zip({"a.txt": b"hello", "b.txt": b"world"})
        z3 = make_zip({"a.txt": b"hello", "b.txt": b"WORLD"})
        self.assertEqual(compute_archive_digest(z1), compute_archive_digest(z2))
        self.assertNotEqual(compute_archive_digest(z1), compute_archive_digest(z3))

    def test_payload_unlock_roundtrip(self):
        digest = compute_archive_digest(make_zip({"x": b"data"}))
        cipher = encrypt_payload(b"secret-prize", digest)
        self.assertEqual(decrypt_payload(cipher, digest), b"secret-prize")
        # wrong key -> garbage (not the original)
        self.assertNotEqual(decrypt_payload(cipher, "00" * 32), b"secret-prize")

    def test_mine_produces_valid_pow(self):
        header = b"some-header"
        nonce, h = mine(header, EASY_BITS)
        self.assertTrue(hash_meets_target(h, EASY_BITS))


class BlockChainTests(unittest.TestCase):
    def _mined_block(self, chain, digest, archive_id="lib1"):
        b = Block(chain.height + 1, now(), chain.last_block.hash, archive_id,
                  digest, new_wallet()["address"], chain.expected_difficulty(), 0, "")
        b.nonce, b.hash = mine(b.header_bytes(), b.target_bits)
        return b

    def setUp(self):
        self.config = {"difficulty_bits": EASY_BITS, "block_reward": 1}
        self.digest = compute_archive_digest(make_zip({"f": b"abc"}))

    def test_add_valid_block_pays_a_new_prize_wallet(self):
        chain = Blockchain(self.config)
        b = self._mined_block(chain, self.digest)
        summary = chain.add_block(b, self.digest)
        self.assertEqual(chain.height, 1)
        self.assertEqual(summary["reward"], 1)
        # the prize is a wallet, and the reward went into it
        prize = summary["prize_wallet"]
        self.assertEqual(chain.ledger[prize["address"]], 1)
        self.assertNotIn(b.miner_address, chain.ledger)
        self.assertEqual(len(chain.wallets), 1)
        self.assertTrue(prize["address"] and prize["private_key"])

    def test_reject_wrong_archive_digest(self):
        chain = Blockchain(self.config)
        b = self._mined_block(chain, self.digest)
        with self.assertRaises(ValueError):
            chain.add_block(b, "ff" * 32)  # node's truth differs -> reject

    def test_reject_tampered_block(self):
        chain = Blockchain(self.config)
        b = self._mined_block(chain, self.digest)
        b.nonce += 1  # breaks the proof-of-work
        with self.assertRaises(ValueError):
            chain.add_block(b, self.digest)

    def test_consensus_adopts_longer_chain(self):
        a = Blockchain(self.config)
        a.add_block(self._mined_block(a, self.digest), self.digest)
        a.add_block(self._mined_block(a, self.digest), self.digest)
        b = Blockchain(self.config)
        replaced = b.replace_chain(a.blocks, lambda aid: self.digest)
        self.assertTrue(replaced)
        self.assertEqual(b.height, a.height)
        self.assertEqual(b.last_block.hash, a.last_block.hash)


    def test_supply_is_unlimited_and_blocks_keep_paying(self):
        chain = Blockchain(self.config)
        self.assertIsNone(chain.remaining_supply())
        for _ in range(3):
            chain.add_block(self._mined_block(chain, self.digest), self.digest)
        self.assertEqual(chain.mined_supply, 3)
        self.assertIsNone(chain.remaining_supply())
        # No cap: every accepted block keeps paying the scheduled reward.
        summary = chain.add_block(self._mined_block(chain, self.digest), self.digest)
        self.assertEqual(summary["reward"], 1)
        self.assertEqual(chain.reward_for(chain.height + 1, chain.remaining_supply()), 1)

    def test_mining_rules_report_the_schedule_without_a_cap(self):
        chain = Blockchain(self.config)
        rules = chain.mining_rules()
        self.assertTrue(rules["ok"])
        self.assertEqual(rules["next_block"], 1)
        self.assertEqual(rules["rules"]["reward_now"], 1)
        self.assertIsNone(rules["rules"]["supply_cap"])
        self.assertFalse(rules["rules"]["cap_enforced"])
        self.assertEqual(rules["rules"]["era"], 0)
        self.assertEqual(rules["rules"]["next_halving_height"], 1000)
        self.assertEqual(rules["rules"]["blocks_until_halving"], 999)
        self.assertIsNone(rules["remaining_supply"])


class RewardTests(unittest.TestCase):
    def setUp(self):
        self.secret = "test-secret"
        self.catalogue = [{"id": "art-001", "name": "Print", "type": "physical", "price_aud": 10}]

    def test_token_issue_verify_and_fulfil(self):
        token = issue_redemption_token(self.secret, "winner-addr", self.catalogue[0], seed="abc")
        self.assertTrue(verify_token(self.secret, token))
        result = mock_fulfilment(self.secret, token, self.catalogue)
        self.assertEqual(result["status"], "accepted")
        self.assertIn("tracking_id", result)

    def test_forged_token_rejected(self):
        token = issue_redemption_token(self.secret, "winner-addr", self.catalogue[0], seed="abc")
        token["winner"] = "attacker-addr"  # tamper after signing
        self.assertFalse(verify_token(self.secret, token))
        self.assertEqual(mock_fulfilment(self.secret, token, self.catalogue)["status"], "rejected")


class WalletTests(unittest.TestCase):
    def test_each_block_mints_a_distinct_wallet(self):
        chain = Blockchain({"difficulty_bits": EASY_BITS, "block_reward": 1})
        digest = compute_archive_digest(make_zip({"f": b"abc"}))
        seen = set()
        for _ in range(3):
            b = Block(chain.height + 1, 0, chain.last_block.hash, "lib1", digest,
                      new_wallet()["address"], chain.expected_difficulty(), 0, "")
            b.nonce, b.hash = mine(b.header_bytes(), b.target_bits)
            summary = chain.add_block(b, digest)
            address = summary["prize_wallet"]["address"]
            self.assertNotIn(address, seen)
            seen.add(address)
        self.assertEqual(len(chain.wallets), 3)
        self.assertEqual(sum(chain.ledger.values()), 3)

    def test_unique_wallets(self):
        ws = generate_wallets(5)
        self.assertEqual(len({w["address"] for w in ws}), 5)


if __name__ == "__main__":
    unittest.main(verbosity=2)
