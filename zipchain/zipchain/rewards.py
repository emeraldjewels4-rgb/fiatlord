# Redemption tokens + the (mock) fulfilment call.
# A winner gets an HMAC-signed token tied to a catalogue item; fulfilment just
# checks the signature and pretends to ship. Replace mock_fulfilment() with a
# real provider call when you have one.

import hashlib
import hmac

from .util import canonical, sha256_hex, now


def _sign(node_secret, payload):
    return hmac.new(node_secret.encode(), canonical(payload), hashlib.sha256).hexdigest()


def issue_redemption_token(node_secret, winner, item, seed):
    payload = {
        "token_id": sha256_hex(f"{winner}:{item['id']}:{seed}".encode())[:32],
        "winner": winner,
        "item_id": item["id"],
        "item_name": item["name"],
        "item_type": item.get("type", "physical"),
        "issued_at": now(),
    }
    payload["signature"] = _sign(node_secret, payload)
    return payload


def verify_token(node_secret, token):
    if "signature" not in token:
        return False
    payload = {k: v for k, v in token.items() if k != "signature"}
    return hmac.compare_digest(_sign(node_secret, payload), token["signature"])


def mock_fulfilment(node_secret, token, catalogue):
    if not verify_token(node_secret, token):
        return {"status": "rejected", "reason": "invalid or forged redemption token"}
    item = next((i for i in catalogue if i["id"] == token["item_id"]), None)
    if item is None:
        return {"status": "rejected", "reason": "item no longer in catalogue"}
    tracking = sha256_hex(f"{token['token_id']}:{now()}".encode())[:18].upper()
    return {
        "status": "accepted",
        "tracking_id": tracking,
        "shipped_to": token["winner"],
        "item": item,
        "message": f"'{item['name']}' queued for fulfilment ({item.get('type', 'physical')}).",
    }
