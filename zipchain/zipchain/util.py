import hashlib
import json
import time


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def canonical(obj) -> bytes:
    # sorted keys + no spaces so two nodes serialize a block the same way
    return json.dumps(obj, sort_keys=True, separators=(",", ":")).encode("utf-8")


def now() -> int:
    return int(time.time())


def _keystream(key: bytes, length: int) -> bytes:
    out = bytearray()
    counter = 0
    while len(out) < length:
        out.extend(hashlib.sha256(key + counter.to_bytes(8, "big")).digest())
        counter += 1
    return bytes(out[:length])


def xor_cipher(data: bytes, key_hex: str) -> bytes:
    # simple keystream XOR. fine for the prototype - swap for AES if this ever
    # needs to protect anything real.
    key = bytes.fromhex(key_hex)
    stream = _keystream(key, len(data))
    return bytes(a ^ b for a, b in zip(data, stream))
