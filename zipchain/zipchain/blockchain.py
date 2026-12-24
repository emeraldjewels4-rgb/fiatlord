from .block import Block
from .util import sha256_hex
from .wallet import new_wallet


# The genesis timestamp, fixed rather than taken from the clock.
#
# The header is hashed, so a clock value makes every initialisation of the chain
# a different chain, and a block mined against one is refused by the other with
# "prev_hash does not match tip". 2025-01-01T00:00:00Z, in seconds — the PHP and
# JavaScript nodes carry the same number, so all three agree on the genesis hash.
GENESIS_TIMESTAMP = 1735689600

# defaults, overridden by config.json
DEFAULT_CONFIG = {
    "difficulty_bits": 16,
    # One coin per accepted block, in whole coins. The halving schedule below is
    # kept for parity with the Workers and PHP nodes, but at a reward of one it
    # stays one for every height: 1 >> n is 0, and the floor takes it back to 1.
    "block_reward": 1,
    "halving_interval_blocks": 1000,
    "max_supply": None,  # no supply cap: ZPC is unlimited
    "reserved_premine_each": 100,
    "token": {
        "base_price_aud": 1.00,
        "price_increase_interval_blocks": 5,
        "price_increase_factor": 1.10,
        "rebound_threshold_pct": 24,
        "rebound_price_factor": 2.0,
    },
}


class Blockchain:
    def __init__(self, config=None, reserved_wallets=None):
        self.config = {**DEFAULT_CONFIG, **(config or {})}
        self.config["token"] = {**DEFAULT_CONFIG["token"], **self.config.get("token", {})}
        self.blocks = []
        self.ledger = {}            # address -> balance
        self.mined_supply = 0       # tokens from mining (premine not counted)
        self.wallets = []           # prize wallets, one per accepted block
        self._create_genesis(reserved_wallets or [])

    def _create_genesis(self, reserved_wallets):
        premine_each = self.config["reserved_premine_each"]
        for w in reserved_wallets:
            self.ledger[w["address"]] = self.ledger.get(w["address"], 0) + premine_each
        self.premine_ledger = dict(self.ledger)   # keep so we can rebuild on a reorg
        genesis = Block(0, GENESIS_TIMESTAMP, "0" * 64, "genesis", "0" * 64, "genesis",
                        self.config["difficulty_bits"], 0, "")
        genesis.hash = genesis.recompute_hash()   # genesis skips the PoW target
        self.blocks.append(genesis)

    @property
    def last_block(self):
        return self.blocks[-1]

    @property
    def height(self):
        return len(self.blocks) - 1

    def expected_difficulty(self):
        return self.config["difficulty_bits"]   # static for now, no retarget

    def reward_for(self, block_index, remaining=None):
        """The block reward at `block_index`: Bitcoin's halving, floored at one.

        A flat reward inflates at the same rate forever; a schedule that halved
        all the way to zero would stop paying for work and stop supply growing.
        Halving every era and flooring at one keeps both true — each era mints
        about half as much as the last, and the chain never stops inflating.
        The PHP and Workers nodes carry this same rule, so all three agree on
        what a block is worth and a block mined against one validates here.
        """
        interval = max(1, int(self.config.get("halving_interval_blocks", 1000)))
        reward = self.config["block_reward"] >> (block_index // interval)
        if reward <= 0:
            reward = 1
        # The cap is a hard stop, not a figure in a comment. Passing the remaining
        # supply is how a caller asks for a block paid out of what is left: the
        # last one pays the remainder, and past the cap a block pays nothing. The
        # schedule alone, with no argument, is what the price curve wants.
        if remaining is not None:
            reward = min(reward, max(0, remaining))
        return reward

    def add_block(self, block, archive_digest_truth):
        # archive_digest_truth is what WE computed from the real archive, so a
        # miner can't fake the contents.
        if block.index != self.height + 1:
            raise ValueError(f"bad index {block.index}, expected {self.height + 1}")
        if block.prev_hash != self.last_block.hash:
            raise ValueError("prev_hash does not match tip")
        if block.target_bits != self.expected_difficulty():
            raise ValueError("wrong difficulty")
        if block.archive_digest != archive_digest_truth:
            raise ValueError("archive_digest does not match the real archive")
        if not block.has_valid_pow():
            raise ValueError("invalid proof-of-work")

        self.blocks.append(block)
        reward = self.reward_for(block.index, self.remaining_supply())
        # The prize is a fresh wallet and the reward is paid into it, not into
        # the address that found the proof. Same rule as the PHP and Workers
        # nodes, so a block's value lands somewhere the miner can keep.
        prize = new_wallet()
        self.ledger[prize["address"]] = self.ledger.get(prize["address"], 0) + reward
        self.mined_supply += reward
        self.wallets.append(prize)
        return {
            "height": self.height,
            "miner": block.miner_address,
            "reward": reward,
            "balance": self.ledger[prize["address"]],
            "prize_wallet": prize,
        }

    @staticmethod
    def is_valid_chain(blocks, resolver):
        # resolver(archive_id) -> digest or None
        if not blocks or blocks[0].index != 0:
            return False
        for i in range(1, len(blocks)):
            b, prev = blocks[i], blocks[i - 1]
            if b.index != prev.index + 1 or b.prev_hash != prev.hash:
                return False
            if not b.has_valid_pow():
                return False
            truth = resolver(b.archive_id)
            if truth is None or b.archive_digest != truth:
                return False
        return True

    def replace_chain(self, new_blocks, resolver):
        # longest valid chain wins
        if len(new_blocks) <= len(self.blocks):
            return False
        if not self.is_valid_chain(new_blocks, resolver):
            return False
        reward = self.config["block_reward"]
        self.blocks = new_blocks
        self.ledger = dict(self.premine_ledger)
        for b in new_blocks[1:]:
            self.ledger[b.miner_address] = self.ledger.get(b.miner_address, 0) + self.reward_for(b.index)
        # Per-block, not flat: with a halving schedule the reward depends on the
        # height, so replaying the chain has to replay the same schedule.
        self.mined_supply = sum(self.reward_for(b.index) for b in new_blocks[1:])
        return True

    # in-system shop price. NOT a market value - see README. we only control
    # what the token sells for inside this app.
    def token_price_aud(self):
        t = self.config["token"]
        steps = self.height // max(1, t["price_increase_interval_blocks"])
        price = t["base_price_aud"] * (t["price_increase_factor"] ** steps)
        if self.minted_pct() >= t["rebound_threshold_pct"]:
            price *= t["rebound_price_factor"]
        return round(price, 4)

    def minted_pct(self):
        # Price curve uses the old scale; supply itself is unlimited.
        scale = self.config.get("max_supply") or 1_000_000
        return 100.0 * self.mined_supply / max(1, scale)

    def premined_supply(self) -> int:
        """Coins handed to reserved wallets at genesis, counted apart from mining."""
        return sum(self.premine_ledger.values())

    def capped_supply(self) -> int:
        """What the cap governs: mined plus premined, the same two buckets PHP caps."""
        return self.mined_supply + self.premined_supply()

    def remaining_supply(self):
        cap = self.config.get("max_supply")
        if cap is None:
            return None
        return max(0, int(cap) - self.capped_supply())

    def mining_rules(self) -> dict:
        """The mining rules as data, in the shape the PHP and Workers nodes answer.

        A miner asking what the next block pays should get the node's own answer
        rather than a paragraph in a README that drifts from the constants.
        """
        height = self.height
        next_index = height + 1
        interval = max(1, int(self.config.get("halving_interval_blocks", 1000)))
        era = next_index // interval
        remaining = self.remaining_supply()
        return {
            "ok": True,
            "chain": self.config.get("chain_name", "ZipChain"),
            "height": height,
            "next_block": next_index,
            "rules": {
                "pow": "sha256(header || nonce) < 2^(256 - difficulty_bits)",
                "difficulty_bits": self.expected_difficulty(),
                "reward_now": self.reward_for(next_index, remaining),
                "reward_floor": 1,
                "halving_interval_blocks": interval,
                "era": era,
                "next_halving_height": (era + 1) * interval,
                "blocks_until_halving": (era + 1) * interval - next_index,
                "supply_cap": self.config.get("max_supply"),
                "cap_enforced": False,
                "cap_rule": "no supply cap: every block pays its scheduled reward, and spent or burned coins are minted back at once",
            },
            "mined_supply": self.mined_supply,
            "premined_supply": self.premined_supply(),
            "remaining_supply": remaining,
            "token_price_aud": self.token_price_aud(),
            "minted_pct": round(self.minted_pct(), 4),
        }

    def to_dict(self):
        return {
            "height": self.height,
            "blocks": [b.to_dict() for b in self.blocks],
            "ledger": self.ledger,
            "mined_supply": self.mined_supply,
            "wallets_issued": len(self.wallets),
            "block_reward": self.reward_for(self.height + 1, self.remaining_supply()),
            "halving_interval_blocks": self.config["halving_interval_blocks"],
            "token_price_aud": self.token_price_aud(),
            "minted_pct": round(self.minted_pct(), 4),
        }

    @staticmethod
    def blocks_from_dicts(dicts):
        return [Block.from_dict(d) for d in dicts]
