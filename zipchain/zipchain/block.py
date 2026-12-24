from dataclasses import dataclass, asdict

from .util import canonical
from .puzzle import pow_hash, hash_meets_target


@dataclass
class Block:
    index: int
    timestamp: int
    prev_hash: str
    archive_id: str
    archive_digest: str
    miner_address: str
    target_bits: int
    nonce: int
    hash: str

    def header_bytes(self) -> bytes:
        # everything except nonce/hash - the miner appends a nonce to this
        header = {
            "index": self.index,
            "timestamp": self.timestamp,
            "prev_hash": self.prev_hash,
            "archive_id": self.archive_id,
            "archive_digest": self.archive_digest,
            "miner_address": self.miner_address,
            "target_bits": self.target_bits,
        }
        return canonical(header)

    def recompute_hash(self) -> str:
        return pow_hash(self.header_bytes(), self.nonce)

    def has_valid_pow(self) -> bool:
        return self.hash == self.recompute_hash() and hash_meets_target(self.hash, self.target_bits)

    def to_dict(self) -> dict:
        return asdict(self)

    @staticmethod
    def from_dict(d: dict) -> "Block":
        return Block(
            index=d["index"],
            timestamp=d["timestamp"],
            prev_hash=d["prev_hash"],
            archive_id=d["archive_id"],
            archive_digest=d["archive_digest"],
            miner_address=d["miner_address"],
            target_bits=d["target_bits"],
            nonce=d["nonce"],
            hash=d["hash"],
        )
