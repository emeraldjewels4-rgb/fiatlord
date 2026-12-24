# Miner client. One cycle = grab challenge, download+unzip+hash the archive,
# decrypt the prize, grind a nonce, submit the block, redeem the token.
#   python miner.py --node http://127.0.0.1:5000
#   python miner.py --node http://127.0.0.1:5000 --loop 3
#
# The same miner works against the deployed chain, which is the PHP node at
# /api/zipchain and answers with the same rules but a newer challenge shape
# (`height` instead of `index`, `archive.url`, no published prize payload):
#   python miner.py --node https://<site-domain>/api/zipchain --loop 1

import argparse
import json
import os
import tempfile
import time
import urllib.parse
import urllib.request

from zipchain.block import Block
from zipchain.puzzle import compute_archive_digest, decrypt_payload, mine
from zipchain.util import now
from zipchain.wallet import new_wallet


def get_json(url: str):
    with urllib.request.urlopen(url, timeout=10) as r:
        return json.loads(r.read().decode("utf-8"))


def post_json(url: str, obj):
    data = json.dumps(obj).encode("utf-8")
    req = urllib.request.Request(url, data=data, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=30) as r:
        return r.status, json.loads(r.read().decode("utf-8"))


def download(url: str) -> bytes:
    with urllib.request.urlopen(url, timeout=30) as r:
        return r.read()


def absolute(node_url: str, path: str) -> str:
    """An archive URL is either absolute already, absolute from the origin, or
    relative to the node. A node mounted at /api/zipchain publishes the second
    kind, so joining it onto the node URL would ask for /api/zipchain/api/..."""
    if path.startswith("http://") or path.startswith("https://"):
        return path
    if path.startswith("/"):
        parts = urllib.parse.urlsplit(node_url)
        return f"{parts.scheme}://{parts.netloc}{path}"
    return f"{node_url}/{path}"


def run_cycle(node_url: str, address: str) -> bool:
    print("-" * 64)
    print(f"[miner {address[:10]}..] fetching challenge from {node_url}")
    challenge = get_json(f"{node_url}/challenge")
    # The Python node names the next index; the PHP and Worker nodes publish the
    # current height. Accept either so one miner serves all three.
    index = challenge.get("index", int(challenge.get("height", 0)) + 1)
    archive_url = challenge.get("archive_url") or challenge.get("archive", {}).get("url")
    if not archive_url:
        raise RuntimeError("the challenge did not name an archive to download")
    print(f"  height to mine : #{index}")
    print(f"  archive        : {challenge['archive_id']}")
    print(f"  difficulty bits: {challenge['target_bits']}")

    # download + unzip + hash
    archive_href = absolute(node_url, archive_url)
    print(f"  archive url    : {archive_href}")
    zip_bytes = download(archive_href)
    tmp = os.path.join(tempfile.gettempdir(), f"zipchain_{challenge['archive_id']}.zip")
    with open(tmp, "wb") as f:
        f.write(zip_bytes)
    archive_digest = compute_archive_digest(tmp)
    print(f"  archive_digest : {archive_digest[:24]}... ({len(zip_bytes)} bytes downloaded)")

    # the digest unlocks the prize payload, where the node publishes one. The
    # deployed node does not: the digest is the key, so handing the ciphertext
    # out would hand out the puzzle the proof is meant to be.
    if challenge.get("encrypted_payload"):
        try:
            unlocked = json.loads(decrypt_payload(challenge["encrypted_payload"], archive_digest))
            print(f"  UNLOCKED prize : item={unlocked['item_id']} secret={unlocked['secret']}")
        except Exception:
            print("  (could not decrypt payload - digest mismatch)")
    else:
        print("  prize payload  : not published by this node")

    # grind for a winning nonce
    block = Block(
        index=index,
        timestamp=now(),
        prev_hash=challenge["prev_hash"],
        archive_id=challenge["archive_id"],
        archive_digest=archive_digest,
        miner_address=address,
        target_bits=challenge["target_bits"],
        nonce=0,
        hash="",
    )
    print("  mining ...", end="", flush=True)
    t0 = time.time()
    result = mine(block.header_bytes(), block.target_bits)
    if result is None:
        print(" exhausted nonce range without a solution.")
        return False
    block.nonce, block.hash = result
    print(f" WIN! nonce={block.nonce} hash={block.hash[:20]}... ({time.time()-t0:.2f}s)")

    status, resp = post_json(f"{node_url}/block", {"block": block.to_dict()})
    # 201 from the Python node, 200 from the PHP and Worker nodes.
    if status not in (200, 201) or not resp.get("accepted"):
        print(f"  block rejected: {resp}")
        return False
    # The Python node wraps the result in `summary`; the others answer flat.
    summary = resp.get("summary", resp)
    print(f"  block accepted : height #{summary['height']}, +{summary['reward']} ZPC")

    # The prize is a fresh wallet with the reward paid into it. It is in this
    # response and nowhere else: save the key now.
    wallet = resp.get("prize_wallet") or summary.get("prize_wallet")
    if wallet is None:
        print("  (this node returned no prize wallet)")
        return True
    print(f"  prize wallet   : {wallet['address']}  +{wallet.get('paid', summary['reward'])} ZPC")
    print(f"  private key    : {wallet['private_key']}")
    print("  (save the key now — the node will not show it again)")
    return True


def main():
    ap = argparse.ArgumentParser(description="ZipChain miner")
    ap.add_argument("--node", default="http://127.0.0.1:5000")
    ap.add_argument("--address", default=None, help="miner address (generated if omitted)")
    ap.add_argument("--loop", type=int, default=1, help="number of blocks to mine")
    args = ap.parse_args()

    address = args.address or new_wallet()["address"]
    node = args.node.rstrip("/")
    print(f"ZipChain miner starting. address={address}")
    mined = 0
    for _ in range(args.loop):
        try:
            if run_cycle(node, address):
                mined += 1
        except Exception as e:
            print(f"  cycle error: {e}")
            time.sleep(1)
    print("-" * 64)
    print(f"done. blocks won this run: {mined}/{args.loop}")


if __name__ == "__main__":
    main()
