import os

from .util import sha256_hex


def new_wallet() -> dict:
    private_key = os.urandom(32).hex()
    public_key = sha256_hex(bytes.fromhex(private_key))
    address = sha256_hex(bytes.fromhex(public_key))[:40]
    return {"address": address, "public_key": public_key, "private_key": private_key}


def generate_wallets(count: int) -> list:
    return [new_wallet() for _ in range(count)]
