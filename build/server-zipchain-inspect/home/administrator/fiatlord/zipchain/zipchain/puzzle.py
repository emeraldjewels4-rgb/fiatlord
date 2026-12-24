# The zip-based PoW.
#
# A miner grabs the archive, unzips it, hashes the contents -> archive_digest.
# That digest doubles as the key for the block's encrypted payload, so you can
# only read the prize after actually unzipping. On top of that the miner has to
# grind a nonce until SHA256(header||nonce) drops below the target - that's what
# decides who gets the block.

import zipfile

from .util import sha256_hex, xor_cipher


def target_from_bits(bits: int) -> int:
    return 1 << (256 - bits)


def hash_meets_target(hash_hex: str, bits: int) -> bool:
    return int(hash_hex, 16) < target_from_bits(bits)


def compute_archive_digest(zip_path: str) -> str:
    # hash every file in the archive, sorted by name so it's deterministic
    buf = bytearray()
    with zipfile.ZipFile(zip_path, "r") as zf:
        for name in sorted(zf.namelist()):
            if name.endswith("/"):
                continue
            with zf.open(name, "r") as f:
                data = f.read()
            buf.extend(sha256_hex(name.encode("utf-8")).encode())
            buf.extend(sha256_hex(data).encode())
    return sha256_hex(bytes(buf))


def pow_hash(header_bytes: bytes, nonce: int) -> str:
    return sha256_hex(header_bytes + str(nonce).encode("utf-8"))


def mine(header_bytes: bytes, bits: int, start_nonce: int = 0, max_iters: int = 50_000_000):
    nonce = start_nonce
    end = start_nonce + max_iters
    while nonce < end:
        h = pow_hash(header_bytes, nonce)
        if hash_meets_target(h, bits):
            return nonce, h
        nonce += 1
    return None  # gave up


def encrypt_payload(plaintext: bytes, archive_digest: str) -> str:
    return xor_cipher(plaintext, archive_digest).hex()


def decrypt_payload(cipher_hex: str, archive_digest: str) -> bytes:
    return xor_cipher(bytes.fromhex(cipher_hex), archive_digest)
