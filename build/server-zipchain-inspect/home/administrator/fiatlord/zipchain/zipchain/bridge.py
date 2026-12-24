"""The ZPC <-> wZPC bridge, on the node side.

`contracts/WrappedZPC.sol` already mints wZPC against an attestation, and
`redeem()` already burns it to name a ZPC address. What was missing is the half
that decides whether an attestation means anything: the token contract cannot
read the ZipChain ledger, so until now the scripts *composed* the line themselves
(`zipchain/transfer:from:to:units:nonce`) and the contract accepted whatever
string it was handed. An attestation nobody signs is a comment, not a proof.

This module is the other half:

  - a wrap moves ZPC out of the holder's ledger balance into the custodian's,
    and the node — not the caller — writes the transfer line for that movement
    and signs it with the node secret. The line plus the signature is what the
    custodian passes to `wrap()`, so every unit of wZPC points at a movement the
    node can be asked about.
  - a redeem burns on the EVM side and pays ZPC out of custody. The burn is named
    by a reference, and the payout is idempotent on that reference: a replayed
    request pays nothing the second time.
  - a Bitcoin leg, so ZPC can be bought with BTC rather than only mined. It
    follows the same rules as `payment_request.py`: integer satoshis, the 546 sat
    dust floor, a BIP21 URI, and idempotency keyed on the transaction id. ZPC is
    credited in whole coins only; the sub-coin remainder is carried against the
    address instead of being rounded away.

WHY THE SIGNATURE IS NOT ENOUGH ON ITS OWN

The contract cannot check an HMAC, so a signature does not make a mint trustless —
it makes it attributable. The custodian still decides what to mint, and the
custody balance is what backs the supply. What the signature buys is that no line
can be invented after the fact by anyone who is not the node, and that a minted
unit can always be traced to a ledger row that really exists.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import os

from .util import now

#: A transfer between two ledger addresses, the line the node signs.
TRANSFER_PREFIX = "zipchain/transfer"

#: Below this an output cannot be spent for less than it holds. Same floor as
#: payment_request.py, kept in step so a BTC deposit and a BTC request agree.
DUST_FLOOR_SAT = 546
SAT_PER_BTC = 100_000_000

#: Default BTC price of one ZPC, in satoshis (0.06 BTC). Overridable per node.
DEFAULT_SATS_PER_COIN = 6_000_000


class BridgeError(ValueError):
    """A bridge request that cannot be honoured. Nothing is moved when raised."""


def whole_units(value, label="units") -> int:
    """Coins are whole numbers on the node, so a fractional ask is a refusal."""
    if isinstance(value, bool) or not isinstance(value, (int, float, str)):
        raise BridgeError(f"{label} must be a whole number of ZPC, got {value!r}")
    try:
        number = float(value)
    except (TypeError, ValueError):
        raise BridgeError(f"{label} must be a number, got {value!r}")
    if number != int(number):
        raise BridgeError(
            f"{label} must be a whole number of ZPC: the ledger holds whole coins, "
            f"so {value} cannot be moved"
        )
    units = int(number)
    if units <= 0:
        raise BridgeError(f"{label} must be greater than zero, got {value}")
    return units


def transfer_line(src: str, dst: str, units: int, nonce: int) -> str:
    """The canonical line for one movement. The node builds it, not the caller."""
    return f"{TRANSFER_PREFIX}:{src}:{dst}:{int(units)}:{int(nonce)}"


def _sign(secret: str, line: str) -> str:
    return hmac.new(secret.encode("utf-8"), line.encode("utf-8"), hashlib.sha256).hexdigest()


class Bridge:
    """Wrap, redeem and BTC-funded issuance against one ledger.

    `ledger` is the node's own address -> whole-coin dict, passed by reference so
    a wrap is a real movement rather than a parallel accounting of one.
    """

    def __init__(self, ledger, custody: str, node_secret: str,
                 state_path: str | None = None,
                 sats_per_coin: int = DEFAULT_SATS_PER_COIN):
        if not custody:
            raise BridgeError("a bridge needs a custody address")
        if not node_secret:
            raise BridgeError("a bridge needs the node secret to sign attestations")
        if int(sats_per_coin) <= 0:
            raise BridgeError("sats_per_coin must be positive")
        self.ledger = ledger
        self.custody = custody
        self.secret = node_secret
        self.sats_per_coin = int(sats_per_coin)
        self.state_path = state_path
        self.state = self._empty()
        self._load()

    # ---------------------------------------------------------------- state
    @staticmethod
    def _empty() -> dict:
        return {
            "nonce": 0,
            "wraps": {},        # attestation line -> record
            "redeems": {},      # burn reference -> record
            "btc_credits": {},  # txid -> record
            "btc_remainder": {},  # zpc address -> satoshis not yet worth a coin
        }

    def _load(self) -> None:
        if not self.state_path or not os.path.isfile(self.state_path):
            return
        try:
            with open(self.state_path, encoding="utf-8") as handle:
                saved = json.load(handle)
        except (OSError, json.JSONDecodeError):
            return
        if isinstance(saved, dict):
            empty = self._empty()
            empty.update({k: v for k, v in saved.items() if k in empty})
            self.state = empty

    def _save(self) -> None:
        if not self.state_path:
            return
        directory = os.path.dirname(self.state_path)
        if directory:
            os.makedirs(directory, exist_ok=True)
        temp = f"{self.state_path}.tmp"
        with open(temp, "w", encoding="utf-8") as handle:
            json.dump(self.state, handle, indent=2, sort_keys=True)
        os.replace(temp, self.state_path)

    def _balance(self, address: str) -> int:
        return int(self.ledger.get(address, 0))

    def _move(self, src: str, dst: str, units: int) -> dict:
        """Move whole coins, returning the signed line that records it."""
        if self._balance(src) < units:
            raise BridgeError(
                f"insufficient ZPC: {src} holds {self._balance(src)}, {units} requested"
            )
        self.ledger[src] = self._balance(src) - units
        self.ledger[dst] = self._balance(dst) + units
        self.state["nonce"] = int(self.state.get("nonce", 0)) + 1
        nonce = self.state["nonce"]
        line = transfer_line(src, dst, units, nonce)
        return {"line": line, "signature": _sign(self.secret, line), "nonce": nonce}

    # ---------------------------------------------------------------- wrap
    def request_wrap(self, zpc_address: str, evm_recipient: str, units) -> dict:
        """Lock ZPC in custody and attest it, so the custodian can `wrap()`.

        The ZPC leaves `zpc_address` here, not on the EVM side: if the mint never
        happens the coins are sitting in custody with a signed line naming them,
        which is recoverable, whereas crediting the mint first would not be.
        """
        units = whole_units(units)
        if not zpc_address:
            raise BridgeError("a wrap needs the ZPC address holding the coins")
        if not evm_recipient:
            raise BridgeError("a wrap needs the EVM address to mint to")

        movement = self._move(zpc_address, self.custody, units)
        record = {
            "zpc_address": zpc_address,
            "evm_recipient": evm_recipient,
            "units": units,
            "nonce": movement["nonce"],
            "attestation": movement["line"],
            "signature": movement["signature"],
            "at": now(),
        }
        self.state["wraps"][movement["line"]] = record
        self._save()
        return {
            "status": "locked",
            "units": units,
            "attestation": movement["line"],
            "signature": movement["signature"],
            "custody": self.custody,
            "evm_recipient": evm_recipient,
            "call": "WrappedZPC.wrap(recipient, units, attestation)",
        }

    def verify_attestation(self, attestation: str, signature: str) -> bool:
        """True when this node signed exactly this line."""
        if not attestation or not signature:
            return False
        return hmac.compare_digest(_sign(self.secret, attestation), signature)

    def wrap_record(self, attestation: str) -> dict | None:
        return self.state["wraps"].get(attestation)

    # -------------------------------------------------------------- redeem
    def request_redeem(self, evm_holder: str, units, zpc_address: str,
                       burn_reference: str) -> dict:
        """Pay ZPC out of custody for a wZPC burn, once per burn.

        `burn_reference` is the EVM transaction that burned the tokens. It is the
        idempotency key: a resubmitted request returns the first answer and moves
        nothing, because paying twice for one burn is how a bridge is drained.
        """
        units = whole_units(units)
        if not evm_holder or not zpc_address:
            raise BridgeError("a redeem needs the EVM holder and the ZPC address to pay")
        if not burn_reference:
            raise BridgeError("a redeem needs the burn reference; without it a burn can be paid twice")

        already = self.state["redeems"].get(burn_reference)
        if already is not None:
            return {**already, "status": "already-paid", "already_paid": True}

        movement = self._move(self.custody, zpc_address, units)
        record = {
            "evm_holder": evm_holder,
            "zpc_address": zpc_address,
            "units": units,
            "burn_reference": burn_reference,
            "payout_attestation": movement["line"],
            "signature": movement["signature"],
            "at": now(),
        }
        self.state["redeems"][burn_reference] = record
        self._save()
        return {**record, "status": "paid", "already_paid": False}

    # ----------------------------------------------------------- bitcoin leg
    @staticmethod
    def _btc_amount(sats: int) -> str:
        """Exact BTC string for satoshis, without floating point anywhere."""
        whole, fraction = divmod(int(sats), SAT_PER_BTC)
        return f"{whole}.{fraction:08d}"

    def btc_deposit_request(self, zpc_address: str, btc_address: str,
                            sats) -> dict:
        """A BIP21 request whose payment buys whole ZPC at the node's rate."""
        if not zpc_address or not btc_address:
            raise BridgeError("a BTC deposit needs a ZPC address and a BTC address")
        sats = whole_units(sats, label="sats")
        if sats < DUST_FLOOR_SAT:
            raise BridgeError(
                f"a BTC deposit of {sats} sat is below the {DUST_FLOOR_SAT} sat dust floor "
                f"and could never be spent"
            )
        coins = sats // self.sats_per_coin
        if coins < 1:
            raise BridgeError(
                f"{sats} sat buys {coins} ZPC at {self.sats_per_coin} sat/coin; "
                f"send at least {self.sats_per_coin} sat"
            )
        amount = self._btc_amount(sats)
        return {
            "status": "request",
            "btc_address": btc_address,
            "zpc_address": zpc_address,
            "sats": sats,
            "amount_btc": amount,
            "sats_per_coin": self.sats_per_coin,
            "coins": coins,
            "bip21": f"bitcoin:{btc_address}?amount={amount}",
        }

    def credit_btc(self, txid: str, zpc_address: str, sats) -> dict:
        """Credit ZPC for a confirmed BTC payment, once per transaction."""
        if not txid:
            raise BridgeError("a BTC credit needs the transaction id")
        if not zpc_address:
            raise BridgeError("a BTC credit needs the ZPC address to pay")
        sats = whole_units(sats, label="sats")
        if sats < DUST_FLOOR_SAT:
            raise BridgeError(f"{sats} sat is below the {DUST_FLOOR_SAT} sat dust floor")

        already = self.state["btc_credits"].get(txid)
        if already is not None:
            return {**already, "status": "already-credited", "already_credited": True}

        carried = int(self.state["btc_remainder"].get(zpc_address, 0)) + sats
        coins, remainder = divmod(carried, self.sats_per_coin)
        # Whole coins only: the remainder is carried, never rounded into a coin
        # the payment did not buy.
        self.state["btc_remainder"][zpc_address] = remainder
        if coins:
            self.ledger[zpc_address] = self._balance(zpc_address) + coins
        record = {
            "txid": txid,
            "zpc_address": zpc_address,
            "sats": sats,
            "coins": coins,
            "remainder_sat": remainder,
            "at": now(),
        }
        self.state["btc_credits"][txid] = record
        self._save()
        return {**record, "status": "credited", "already_credited": False,
                "balance": self._balance(zpc_address)}

    # ---------------------------------------------------------------- status
    def status(self) -> dict:
        wrapped = sum(int(r["units"]) for r in self.state["wraps"].values())
        redeemed = sum(int(r["units"]) for r in self.state["redeems"].values())
        outstanding = wrapped - redeemed
        custody_balance = self._balance(self.custody)
        return {
            "custody": self.custody,
            "custody_balance": custody_balance,
            "wrapped_units": wrapped,
            "redeemed_units": redeemed,
            "outstanding_units": outstanding,
            "backed": custody_balance >= outstanding,
            "shortfall_units": max(0, outstanding - custody_balance),
            "wraps": len(self.state["wraps"]),
            "redeems": len(self.state["redeems"]),
            "btc_credits": len(self.state["btc_credits"]),
            "sats_per_coin": self.sats_per_coin,
            "dust_floor_sat": DUST_FLOOR_SAT,
        }
