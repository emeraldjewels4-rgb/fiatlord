# ZipChain node. Serves challenges + archives, accepts blocks, hands out
# redemption tokens, syncs with peers, and has a mock fulfilment endpoint.
# stdlib http.server only.
#   python node.py --port 5000
#   python node.py --port 5001 --peers http://127.0.0.1:5000

import argparse
import json
import math
import os
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

from zipchain import store
from zipchain.block import Block
from zipchain.bridge import Bridge
from zipchain.blockchain import Blockchain
from zipchain.puzzle import compute_archive_digest, encrypt_payload, mine
from zipchain.rewards import issue_redemption_token, mock_fulfilment, verify_token
from zipchain.util import canonical, now

WEB_INDEX = os.path.join(store.ROOT, "web", "index.html")


class Node:
    def __init__(self, port: int, peers: list[str]):
        self.port = port
        self.peers = set(peers)
        self.config = store.load_config()
        self.catalogue = store.load_catalogue()
        self.archives_index = store.load_archives_index()
        self.reserved = store.load_json(store.RESERVED_PATH, [])
        self.node_secret = self.config.get("node_secret", "dev-secret")
        self.chain = Blockchain(self.config, self.reserved)
        bridge_cfg = self.config.get("bridge") or {}
        self.bridge = Bridge(
            self.chain.ledger,
            bridge_cfg.get("custody") or "zpc-custody",
            self.node_secret,
            state_path=store.chain_path(self.port) + ".bridge.json",
            sats_per_coin=int(bridge_cfg.get("sats_per_coin") or 6_000_000),
        )
        self.btc_address = bridge_cfg.get("btc_address") or ""
        self._digest_cache: dict[str, str] = {}
        self._load_chain()

    def _load_chain(self):
        saved = store.load_json(store.chain_path(self.port), None)
        if saved and saved.get("blocks"):
            blocks = Blockchain.blocks_from_dicts(saved["blocks"])
            if Blockchain.is_valid_chain(blocks, self.archive_digest):
                self.chain.replace_chain(blocks, self.archive_digest)

    def _save_chain(self):
        store.save_json(store.chain_path(self.port), self.chain.to_dict())

    def archive_digest(self, archive_id: str):
        # our own digest of the archive (cached). None if we don't have it.
        if archive_id in self._digest_cache:
            return self._digest_cache[archive_id]
        entry = self.archives_index.get(archive_id)
        if not entry:
            return None
        digest = compute_archive_digest(store.archive_path(entry["file"]))
        self._digest_cache[archive_id] = digest
        return digest

    def archive_for_height(self, height: int):
        # rotate through the library by height
        ids = sorted(self.archives_index.keys())
        if not ids:
            return None
        return ids[height % len(ids)]

    def current_challenge(self):
        next_index = self.chain.height + 1
        archive_id = self.archive_for_height(next_index)
        if archive_id is None:
            return None
        entry = self.archives_index[archive_id]
        digest = self.archive_digest(archive_id)
        # payload is keyed by the digest, so it only opens once you've unzipped
        prize_plain = canonical({
            "item_id": entry["item_id"],
            "secret": entry.get("payload_secret", "PRIZE"),
            "note": "You decompressed the archive and unlocked the prize payload!",
        })
        return {
            "index": next_index,
            "prev_hash": self.chain.last_block.hash,
            "archive_id": archive_id,
            "archive_url": f"/archive?id={archive_id}",
            "target_bits": self.chain.expected_difficulty(),
            "encrypted_payload": encrypt_payload(prize_plain, digest),
            "item_id": entry["item_id"],
        }

    def submit_block(self, block_dict, want_item_id=None):
        block = Block.from_dict(block_dict)
        truth = self.archive_digest(block.archive_id)
        if truth is None:
            raise ValueError("unknown archive_id")
        summary = self.chain.add_block(block, truth)  # raises if the block is bad
        self._save_chain()

        # hand the winner a token for the prize tied to this archive
        entry = self.archives_index.get(block.archive_id, {})
        item_id = want_item_id or entry.get("item_id")
        item = next((i for i in self.catalogue if i["id"] == item_id), None)
        token = None
        if item is not None:
            token = issue_redemption_token(
                self.node_secret, block.miner_address, item, seed=block.hash
            )
        self._broadcast_chain()
        return {
            "accepted": True,
            "summary": summary,
            "prize_wallet": summary.get("prize_wallet"),
            "redemption_token": token,
        }

    # used by the web "Mine" button - same logic as miner.py, just run in-process
    def web_mine(self, address):
        challenge = self.current_challenge()
        if challenge is None:
            raise ValueError("no archives registered")
        archive_id = challenge["archive_id"]
        digest = self.archive_digest(archive_id)
        block = Block(challenge["index"], now(), challenge["prev_hash"], archive_id,
                      digest, address, challenge["target_bits"], 0, "")
        block.nonce, block.hash = mine(block.header_bytes(), block.target_bits)
        result = self.submit_block(block.to_dict())
        item = next((i for i in self.catalogue if i["id"] == challenge["item_id"]), None)
        return {
            "height": result["summary"]["height"],
            "hash": block.hash,
            "nonce": block.nonce,
            "reward": result["summary"]["reward"],
            "balance": result["summary"]["balance"],
            "prize": item["name"] if item else None,
            "prize_wallet": result["summary"].get("prize_wallet"),
            "redemption_token": result["redemption_token"],
            "price": self.chain.token_price_aud(),
        }

    # web "Redeem" button - spend tokens on a catalogue item
    def web_redeem(self, address, item_id):
        item = next((i for i in self.catalogue if i["id"] == item_id), None)
        if item is None:
            raise ValueError("unknown item")
        price = self.chain.token_price_aud()
        cost = max(1, math.ceil(item["price_aud"] / max(price, 0.0001)))
        balance = self.chain.ledger.get(address, 0)
        if balance < cost:
            return {"status": "rejected", "reason": "not enough tokens",
                    "cost": cost, "balance": balance}
        self.chain.ledger[address] = balance - cost
        # Refill: coins spent are minted back to the buyer at once, so the
        # spent amount is replaced immediately and supply stays unlimited.
        self.chain.ledger[address] += cost
        self.chain.refill_supply = getattr(self.chain, "refill_supply", 0) + cost
        token = issue_redemption_token(self.node_secret, address, item, seed=f"{address}:{item_id}:{balance}")
        fulfil = mock_fulfilment(self.node_secret, token, self.catalogue)
        self._save_chain()
        return {"status": "accepted", "cost": cost, "refilled": cost,
                "balance": self.chain.ledger[address], "fulfilment": fulfil}

    # --- peer sync ---
    def _broadcast_chain(self):
        payload = {"blocks": self.chain.to_dict()["blocks"]}
        for peer in list(self.peers):
            try:
                _post_json(f"{peer}/receive_chain", payload, timeout=3)
            except Exception:
                pass  # best-effort; resolve() can reconcile later

    def receive_chain(self, blocks_dicts: list) -> bool:
        blocks = Blockchain.blocks_from_dicts(blocks_dicts)
        replaced = self.chain.replace_chain(blocks, self.archive_digest)
        if replaced:
            self._save_chain()
        return replaced

    def resolve(self) -> dict:
        replaced = False
        for peer in list(self.peers):
            try:
                data = _get_json(f"{peer}/chain", timeout=3)
                if self.receive_chain(data["blocks"]):
                    replaced = True
            except Exception:
                pass
        return {"replaced": replaced, "height": self.chain.height}


# --- http server ---
NODE = None


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):  # quieter console
        pass

    def _send(self, code: int, obj):
        body = json.dumps(obj, indent=2).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _body(self) -> dict:
        length = int(self.headers.get("Content-Length", 0))
        if not length:
            return {}
        return json.loads(self.rfile.read(length).decode("utf-8"))

    def do_GET(self):
        u = urlparse(self.path)
        q = parse_qs(u.query)
        try:
            if u.path == "/" or u.path == "/index.html":
                with open(WEB_INDEX, "rb") as f:
                    html = f.read()
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(html)))
                self.end_headers()
                self.wfile.write(html)
            elif u.path == "/info":
                self._send(200, {
                    "service": "ZipChain node",
                    "coin_name": NODE.config.get("coin_name", "ZipCoin"),
                    "coin_symbol": NODE.config.get("coin_symbol", "ZPC"),
                    "port": NODE.port,
                    "height": NODE.chain.height,
                    "peers": sorted(NODE.peers),
                    "archives": sorted(NODE.archives_index.keys()),
                })
            elif u.path == "/catalogue":
                self._send(200, NODE.catalogue)
            elif u.path == "/chain":
                self._send(200, NODE.chain.to_dict())
            elif u.path == "/mining":
                # The mining rules as data, the shape PHP and the Worker answer:
                # a miner asks the node what the next block pays, and the node
                # answers from the same constants that decide it.
                self._send(200, NODE.chain.mining_rules())
            elif u.path == "/challenge":
                ch = NODE.current_challenge()
                if ch is None:
                    self._send(503, {"error": "no archives registered; run admin.py"})
                else:
                    self._send(200, ch)
            elif u.path == "/archives":
                self._send(200, {
                    aid: {"item_id": e["item_id"], "file": e["file"]}
                    for aid, e in NODE.archives_index.items()
                })
            elif u.path == "/archive":
                aid = (q.get("id") or [""])[0]
                entry = NODE.archives_index.get(aid)
                if not entry:
                    self._send(404, {"error": "unknown archive id"})
                    return
                with open(store.archive_path(entry["file"]), "rb") as f:
                    data = f.read()
                self.send_response(200)
                self.send_header("Content-Type", "application/zip")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
            elif u.path == "/price":
                self._send(200, {
                    "token_price_aud": NODE.chain.token_price_aud(),
                    "minted_pct": round(NODE.chain.minted_pct(), 4),
                    "mined_supply": NODE.chain.mined_supply,
                })
            elif u.path == "/balances":
                self._send(200, NODE.chain.ledger)
            elif u.path == "/nodes/resolve":
                self._send(200, NODE.resolve())
            elif u.path == "/bridge":
                # custody balance, wrapped units and whether the two agree
                self._send(200, NODE.bridge.status())
            else:
                self._send(404, {"error": "not found"})
        except Exception as e:
            self._send(500, {"error": str(e)})

    def do_POST(self):
        u = urlparse(self.path)
        try:
            body = self._body()
            if u.path == "/block":
                result = NODE.submit_block(body["block"], body.get("item_id"))
                self._send(201, result)
            elif u.path == "/mine":
                self._send(200, NODE.web_mine(body.get("address") or "web-miner"))
            elif u.path == "/redeem":
                self._send(200, NODE.web_redeem(body["address"], body["item_id"]))
            elif u.path == "/receive_chain":
                replaced = NODE.receive_chain(body["blocks"])
                self._send(200, {"replaced": replaced, "height": NODE.chain.height})
            elif u.path == "/nodes/register":
                for p in body.get("peers", []):
                    NODE.peers.add(p.rstrip("/"))
                self._send(200, {"peers": sorted(NODE.peers)})
            elif u.path == "/fulfil":
                result = mock_fulfilment(NODE.node_secret, body["token"], NODE.catalogue)
                self._send(200, result)
            elif u.path == "/bridge/wrap":
                # lock ZPC in custody and hand back the node's own signed line
                result = NODE.bridge.request_wrap(
                    body["zpc_address"], body["evm_recipient"], body["units"]
                )
                NODE._save_chain()
                self._send(200, result)
            elif u.path == "/bridge/redeem":
                result = NODE.bridge.request_redeem(
                    body["evm_holder"], body["units"], body["zpc_address"], body["burn"]
                )
                NODE._save_chain()
                self._send(200, result)
            elif u.path == "/bridge/verify":
                # did this node sign exactly this line? The escrow cannot check
                # an HMAC, so this is where a mint's attestation is confirmed.
                self._send(200, {"valid": NODE.bridge.verify_attestation(
                    body.get("attestation") or "", body.get("signature") or "")})
            elif u.path == "/bridge/btc/request":
                result = NODE.bridge.btc_deposit_request(
                    body["zpc_address"],
                    body.get("btc_address") or NODE.btc_address,
                    body["sats"],
                )
                self._send(200, result)
            elif u.path == "/bridge/btc/credit":
                # an operator credits a confirmed bitcoin payment; once per txid
                result = NODE.bridge.credit_btc(
                    body["txid"], body["zpc_address"], body["sats"]
                )
                NODE._save_chain()
                self._send(200, result)
            else:
                self._send(404, {"error": "not found"})
        except ValueError as e:
            self._send(400, {"error": str(e)})
        except Exception as e:
            self._send(500, {"error": str(e)})


def _get_json(url: str, timeout: float = 5):
    with urllib.request.urlopen(url, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def _post_json(url: str, obj, timeout: float = 5):
    data = json.dumps(obj).encode("utf-8")
    req = urllib.request.Request(url, data=data, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def main():
    global NODE
    ap = argparse.ArgumentParser(description="ZipChain node")
    ap.add_argument("--port", type=int, default=5000)
    ap.add_argument("--peers", nargs="*", default=[])
    args = ap.parse_args()
    NODE = Node(args.port, [p.rstrip("/") for p in args.peers])
    server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    print(f"ZipChain node listening on http://127.0.0.1:{args.port}")
    print(f"  height={NODE.chain.height}  archives={sorted(NODE.archives_index.keys())}  peers={sorted(NODE.peers)}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nshutting down")


if __name__ == "__main__":
    main()
