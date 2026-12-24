"""Checks for the ZPC <-> wZPC bridge.

The properties that matter, in the order a bridge usually breaks:

  - a wrap is a real movement, not a note: coins leave the holder and reach
    custody in the same call, and the attestation is signed by the node.
  - nothing fractional gets through. The ledger is whole coins and the contract
    multiplies by 1e18 itself, so half a coin is a bug on one side or the other.
  - a redeem pays once per burn reference. Paying twice for one burn is the
    classic way a bridge is drained.
  - the BTC leg does not invent coins: sub-coin satoshis are carried, not rounded.

    PYTHONPATH=. python -m unittest tests.test_bridge
"""

import hmac
import hashlib
import os
import tempfile
import unittest

from zipchain.bridge import (
    DEFAULT_SATS_PER_COIN,
    DUST_FLOOR_SAT,
    Bridge,
    BridgeError,
    transfer_line,
)

SECRET = "test-node-secret"


def signed(secret, line):
    return hmac.new(secret.encode(), line.encode(), hashlib.sha256).hexdigest()


class BridgeTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.state_path = os.path.join(self.dir.name, "bridge.json")
        self.ledger = {"zpc-alice": 10, "zpc-custody": 0}
        self.bridge = Bridge(self.ledger, "zpc-custody", SECRET, self.state_path)

    def tearDown(self):
        self.dir.cleanup()

    # -------------------------------------------------------------- wrapping
    def test_wrap_moves_zpc_into_custody_and_attests_it(self):
        result = self.bridge.request_wrap("zpc-alice", "0xEvmAlice", 4)

        self.assertEqual(self.ledger["zpc-alice"], 6, "coins must leave the holder")
        self.assertEqual(self.ledger["zpc-custody"], 4, "coins must arrive in custody")
        self.assertEqual(result["units"], 4)

        line = result["attestation"]
        self.assertEqual(line, transfer_line("zpc-alice", "zpc-custody", 4, 1))
        self.assertTrue(line.startswith("zipchain/transfer:"))
        self.assertTrue(self.bridge.verify_attestation(line, result["signature"]))
        self.assertEqual(result["signature"], signed(SECRET, line))

    def test_a_tampered_line_does_not_verify(self):
        result = self.bridge.request_wrap("zpc-alice", "0xEvmAlice", 2)
        forged = transfer_line("zpc-alice", "zpc-custody", 900, 1)
        self.assertFalse(self.bridge.verify_attestation(forged, result["signature"]))
        self.assertFalse(self.bridge.verify_attestation(result["attestation"], "0" * 64))

    def test_fractional_and_zero_units_are_refused(self):
        for bad in (1.5, "2.25", 0, -3):
            with self.subTest(units=bad):
                with self.assertRaises(BridgeError):
                    self.bridge.request_wrap("zpc-alice", "0xEvmAlice", bad)
        self.assertEqual(self.ledger["zpc-alice"], 10, "a refused wrap moves nothing")

    def test_wrap_beyond_the_balance_is_refused(self):
        with self.assertRaises(BridgeError):
            self.bridge.request_wrap("zpc-alice", "0xEvmAlice", 11)
        self.assertEqual(self.ledger["zpc-alice"], 10)
        self.assertEqual(self.ledger["zpc-custody"], 0)

    def test_each_wrap_gets_its_own_nonce_and_line(self):
        first = self.bridge.request_wrap("zpc-alice", "0xEvmAlice", 1)
        second = self.bridge.request_wrap("zpc-alice", "0xEvmAlice", 1)
        self.assertNotEqual(first["attestation"], second["attestation"])
        self.assertEqual(second["attestation"].rsplit(":", 1)[1], "2")

    # -------------------------------------------------------------- redeeming
    def test_redeem_pays_out_of_custody_once_per_burn(self):
        self.bridge.request_wrap("zpc-alice", "0xEvmAlice", 5)
        self.ledger["zpc-bob"] = 0

        paid = self.bridge.request_redeem("0xEvmBob", 3, "zpc-bob", "0xburn-1")
        self.assertEqual(paid["status"], "paid")
        self.assertEqual(self.ledger["zpc-bob"], 3)
        self.assertEqual(self.ledger["zpc-custody"], 2)

        replay = self.bridge.request_redeem("0xEvmBob", 3, "zpc-bob", "0xburn-1")
        self.assertTrue(replay["already_paid"], "a replayed burn must report the first payment")
        self.assertEqual(self.ledger["zpc-bob"], 3, "a replay must not pay again")
        self.assertEqual(self.ledger["zpc-custody"], 2)

    def test_redeem_without_a_burn_reference_is_refused(self):
        self.bridge.request_wrap("zpc-alice", "0xEvmAlice", 5)
        with self.assertRaises(BridgeError):
            self.bridge.request_redeem("0xEvmBob", 1, "zpc-bob", "")

    def test_redeem_beyond_custody_is_refused(self):
        self.bridge.request_wrap("zpc-alice", "0xEvmAlice", 2)
        with self.assertRaises(BridgeError):
            self.bridge.request_redeem("0xEvmBob", 3, "zpc-bob", "0xburn-2")
        self.assertEqual(self.ledger["zpc-custody"], 2)
        self.assertNotIn("zpc-bob", self.ledger)

    # ------------------------------------------------------------------ state
    def test_state_survives_a_restart_and_backing_stays_true(self):
        self.bridge.request_wrap("zpc-alice", "0xEvmAlice", 6)
        self.bridge.request_redeem("0xEvmBob", 2, "zpc-bob", "0xburn-3")

        reopened = Bridge(self.ledger, "zpc-custody", SECRET, self.state_path)
        status = reopened.status()
        self.assertEqual(status["wrapped_units"], 6)
        self.assertEqual(status["redeemed_units"], 2)
        self.assertEqual(status["outstanding_units"], 4)
        self.assertEqual(status["custody_balance"], 4)
        self.assertTrue(status["backed"], "custody must cover what is outstanding")

        # The burn reference is remembered across the restart, so a replay after
        # a crash still cannot pay twice.
        replay = reopened.request_redeem("0xEvmBob", 2, "zpc-bob", "0xburn-3")
        self.assertTrue(replay["already_paid"])

    # ------------------------------------------------------------- btc leg
    def test_btc_request_refuses_dust_and_sub_coin_payments(self):
        with self.assertRaises(BridgeError):
            self.bridge.btc_deposit_request("zpc-alice", "bc1qexample", DUST_FLOOR_SAT - 1)
        with self.assertRaises(BridgeError):
            self.bridge.btc_deposit_request("zpc-alice", "bc1qexample", DEFAULT_SATS_PER_COIN - 1)

    def test_btc_request_is_a_bip21_for_the_exact_amount(self):
        request = self.bridge.btc_deposit_request(
            "zpc-alice", "bc1qexample", DEFAULT_SATS_PER_COIN * 3
        )
        self.assertEqual(request["coins"], 3)
        self.assertEqual(request["amount_btc"], "0.18000000")
        self.assertEqual(
            request["bip21"], "bitcoin:bc1qexample?amount=0.18000000"
        )

    def test_btc_credit_is_idempotent_and_carries_the_remainder(self):
        self.ledger["zpc-alice"] = 0
        half = DEFAULT_SATS_PER_COIN // 2

        first = self.bridge.credit_btc("tx-1", "zpc-alice", half)
        self.assertEqual(first["coins"], 0, "half a coin is not a coin")
        self.assertEqual(first["remainder_sat"], half)
        self.assertEqual(self.ledger["zpc-alice"], 0)

        replay = self.bridge.credit_btc("tx-1", "zpc-alice", half)
        self.assertTrue(replay["already_credited"])
        self.assertEqual(self.ledger["zpc-alice"], 0, "the same txid must not pay twice")

        second = self.bridge.credit_btc("tx-2", "zpc-alice", half)
        self.assertEqual(second["coins"], 1, "two halves make the coin they paid for")
        self.assertEqual(second["remainder_sat"], 0)
        self.assertEqual(self.ledger["zpc-alice"], 1)

    def test_btc_credit_needs_a_txid(self):
        with self.assertRaises(BridgeError):
            self.bridge.credit_btc("", "zpc-alice", DEFAULT_SATS_PER_COIN)


if __name__ == "__main__":
    unittest.main()
