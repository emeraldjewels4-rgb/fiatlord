#!/usr/bin/env python3
"""x10_provenance - rebuild build/provenance.json from the on-chain source transactions.

    python3 x10_provenance.py

The script reads build/mined.json and build/multichain.json. For every mined
deployment, solution transaction, bridge deployment and mint transaction in
those records, it reads the receipt, block header, event logs and contract
name/symbol from public EVM JSON-RPC. It writes build/provenance.json.

Run `python3 x10_fuse.py check` and `python3 x10_fuse.py sql` after this script
so the mirror feed and SQL use the new provenance block.

Set X10_RPC_<CHAIN> (for example X10_RPC_OPTIMISM) to try a custom RPC endpoint
first. The default endpoints are public and need no key.
"""

import json
import os
import sys
import time
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
BUILD = os.path.join(HERE, "build")
MINED = os.path.join(BUILD, "mined.json")
MULTI = os.path.join(BUILD, "multichain.json")
PROVENANCE = os.path.join(BUILD, "provenance.json")

RPC_URLS = {
    "optimism": (
        "https://mainnet.optimism.io",
        "https://optimism.drpc.org",
    ),
    "polygon": (
        "https://polygon.drpc.org",
        "https://polygon-mainnet.gateway.tatum.io",
        "https://polygon-bor-rpc.publicnode.com",
    ),
    "base": (
        "https://base.drpc.org",
        "https://base-mainnet.gateway.tatum.io",
        "https://mainnet.base.org",
    ),
    "arbitrum": (
        "https://arb1.arbitrum.io/rpc",
        "https://arbitrum.drpc.org",
    ),
}

NAME_SELECTOR = "0x06fdde03"
SYMBOL_SELECTOR = "0x95d89b41"
TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"
BRIDGED_SERIES = "LWCBridged"  # Legacy x10 mirror label; not an on-chain getter.
METHOD = "Read from public EVM JSON-RPC using transaction receipts, block headers, event logs, and eth_call state reads."


class ProvenanceError(Exception):
    """A source transaction or its chain data does not match the records."""


def bare(value):
    text = str(value).strip().lower()
    return text[2:] if text.startswith("0x") else text


def hex_int(value):
    if isinstance(value, int):
        return value
    return int(str(value), 16)


def load_json(path):
    try:
        with open(path, encoding="utf-8") as fh:
            return json.load(fh)
    except OSError as exc:
        raise ProvenanceError(f"cannot read {os.path.relpath(path, HERE)}: {exc}") from exc
    except json.JSONDecodeError as exc:
        raise ProvenanceError(f"{os.path.relpath(path, HERE)} is not valid JSON: {exc}") from exc


class Rpc:
    """Small JSON-RPC client with endpoint fallback and read caching."""

    def __init__(self, chain, urls):
        self.chain = chain
        self.urls = urls
        self._chain_id = None
        self._blocks = {}
        self._txs = {}
        self._receipts = {}

    def call(self, method, params):
        payload = {"jsonrpc": "2.0", "id": 1, "method": method, "params": params}
        attempts = max(3, len(self.urls) * 2)
        last_error = "no endpoint"
        for attempt in range(attempts):
            url = self.urls[attempt % len(self.urls)]
            request = urllib.request.Request(
                url,
                data=json.dumps(payload).encode("utf-8"),
                headers={
                    "content-type": "application/json",
                    "user-agent": "x10-provenance/1",
                },
            )
            try:
                with urllib.request.urlopen(request, timeout=30) as response:
                    data = json.load(response)
                if "error" in data:
                    raise ProvenanceError(str(data["error"]))
                time.sleep(0.1)
                return data.get("result")
            except Exception as exc:  # retry the next endpoint or attempt
                last_error = f"{url}: {exc}"
                time.sleep(0.5 + 0.5 * attempt)
        raise ProvenanceError(f"{self.chain}: {method} failed: {last_error}")

    def chain_id(self):
        if self._chain_id is None:
            raw = self.call("eth_chainId", [])
            if raw is None:
                raise ProvenanceError(f"{self.chain}: eth_chainId returned no result")
            self._chain_id = hex_int(raw)
        return self._chain_id

    def tx(self, tx_hash):
        tx_hash = "0x" + bare(tx_hash)
        if tx_hash not in self._txs:
            result = self.call("eth_getTransactionByHash", [tx_hash])
            if not isinstance(result, dict):
                raise ProvenanceError(f"{self.chain}: transaction {tx_hash} not found")
            self._txs[tx_hash] = result
        return self._txs[tx_hash]

    def receipt(self, tx_hash):
        tx_hash = "0x" + bare(tx_hash)
        if tx_hash not in self._receipts:
            result = self.call("eth_getTransactionReceipt", [tx_hash])
            if not isinstance(result, dict):
                raise ProvenanceError(f"{self.chain}: receipt {tx_hash} not found")
            if hex_int(result.get("status", "0x1")) != 1:
                raise ProvenanceError(f"{self.chain}: transaction {tx_hash} failed")
            self._receipts[tx_hash] = result
        return self._receipts[tx_hash]

    def block(self, number):
        number = int(number)
        if number not in self._blocks:
            result = self.call("eth_getBlockByNumber", [hex(number), False])
            if not isinstance(result, dict):
                raise ProvenanceError(f"{self.chain}: block {number} not found")
            self._blocks[number] = {
                "number": number,
                "timestamp": hex_int(result["timestamp"]),
            }
        return self._blocks[number]

    def require_code(self, address):
        result = self.call("eth_getCode", [address, "latest"])
        if not isinstance(result, str) or len(result) <= 2:
            raise ProvenanceError(f"{self.chain}: no contract code at {address}")


def decode_abi_string(raw):
    if not isinstance(raw, str) or not raw.startswith("0x"):
        raise ProvenanceError(f"bad string result from eth_call: {raw!r}")
    data = bytes.fromhex(raw[2:])
    if len(data) < 64:
        return data.rstrip(b"\x00").decode("utf-8", "replace")
    offset = int.from_bytes(data[:32], "big")
    if offset + 32 <= len(data):
        length = int.from_bytes(data[offset:offset + 32], "big")
        if offset + 32 + length <= len(data):
            return data[offset + 32:offset + 32 + length].decode("utf-8", "replace")
    return data[:32].rstrip(b"\x00").decode("utf-8", "replace")


def contract_string(rpc, address, selector, label):
    raw = rpc.call("eth_call", [{"to": address, "data": selector}, "latest"])
    text = decode_abi_string(raw)
    if not text:
        raise ProvenanceError(f"{rpc.chain}: {label}() is empty for {address}")
    return text


def rpc_for(chain):
    urls = list(RPC_URLS.get(chain, ()))
    override = os.environ.get(f"X10_RPC_{str(chain).upper()}")
    if override:
        urls.insert(0, override)
    if not urls:
        raise ProvenanceError(f"no RPC endpoints configured for chain {chain!r}")
    return Rpc(chain, tuple(urls))


def build_mined_source(rpc, deployment, solutions):
    address = deployment["address"]
    rpc.require_code(address)
    deploy_tx = rpc.tx(deployment["tx"])
    deploy_receipt = rpc.receipt(deployment["tx"])
    tx_block = hex_int(deploy_tx["blockNumber"])
    receipt_block = hex_int(deploy_receipt["blockNumber"])
    if tx_block != int(deployment["block"]) or receipt_block != tx_block:
        raise ProvenanceError(
            f"{rpc.chain}: mined deployment block {tx_block} does not match build/mined.json"
        )
    if deploy_receipt.get("contractAddress") and deploy_receipt["contractAddress"].lower() != address.lower():
        raise ProvenanceError(f"{rpc.chain}: mined deployment address does not match build/mined.json")
    deploy_block = rpc.block(tx_block)
    if deploy_block["timestamp"] != int(deployment["deployedAt"]):
        raise ProvenanceError(f"{rpc.chain}: mined deployment timestamp does not match build/mined.json")

    result = {
        "chainId": rpc.chain_id(),
        "contract": address,
        "contractName": contract_string(rpc, address, NAME_SELECTOR, "name"),
        "symbol": contract_string(rpc, address, SYMBOL_SELECTOR, "symbol"),
    }

    topic = None
    source_solutions = []
    for row in sorted(solutions, key=lambda item: int(item["block"])):
        tx_hash = "0x" + bare(row["tx"])
        receipt = rpc.receipt(tx_hash)
        block_number = hex_int(receipt["blockNumber"])
        if block_number != int(row["block"]):
            raise ProvenanceError(
                f"{rpc.chain}: solution {tx_hash} block {block_number} does not match build/mined.json"
            )
        gas_used = hex_int(receipt["gasUsed"])
        if gas_used != int(row["gasUsed"]):
            raise ProvenanceError(f"{rpc.chain}: solution {tx_hash} gasUsed does not match build/mined.json")
        block = rpc.block(block_number)
        if block["timestamp"] != int(row["at"]):
            raise ProvenanceError(f"{rpc.chain}: solution {tx_hash} timestamp does not match build/mined.json")

        expected_miner = str(row["miner"]).lower()
        expected_prev = bare(row["prevHash"])
        expected_hash = bare(row["hash"])
        matched = None
        for log in receipt.get("logs") or []:
            if str(log.get("address") or "").lower() != address.lower():
                continue
            topics = log.get("topics") or []
            data = bare(log.get("data") or "")
            if len(topics) < 2 or len(data) < 4 * 64:
                continue
            words = [data[i * 64:(i + 1) * 64] for i in range(4)]
            miner = "0x" + str(topics[1])[-40:].lower()
            if miner == expected_miner and words[2].lower() == expected_prev and words[3].lower() == expected_hash:
                matched = (str(topics[0]).lower(), miner, words)
                break
        if matched is None:
            raise ProvenanceError(f"{rpc.chain}: solution event log not found in {tx_hash}")

        event_topic, miner, words = matched
        nonce = int(words[0], 16)
        reward = int(words[1], 16)
        if nonce != int(row["nonce"]):
            raise ProvenanceError(f"{rpc.chain}: solution {tx_hash} nonce does not match build/mined.json")
        if reward != int(row["reward"]):
            raise ProvenanceError(f"{rpc.chain}: solution {tx_hash} reward does not match build/mined.json")
        if topic is None:
            topic = event_topic
        elif topic != event_topic:
            raise ProvenanceError(f"{rpc.chain}: solution event topic changed at {tx_hash}")

        source_solutions.append({
            "tx": tx_hash,
            "block": block_number,
            "timestamp": block["timestamp"],
            "miner": miner,
            "nonce": str(nonce),
            "hash": words[3].lower(),
            "prevHash": words[2].lower(),
            "reward": str(reward),
            "gasUsed": gas_used,
        })

    if topic is not None:
        result["solutionEventTopic"] = topic
    result["deployment"] = {
        "tx": "0x" + bare(deploy_tx["hash"]),
        "block": tx_block,
        "timestamp": deploy_block["timestamp"],
        "deployer": str(deploy_tx["from"]).lower(),
    }
    result["solutions"] = source_solutions
    return result


def build_bridged_source(rpc, row):
    address = row["predicted"]
    rpc.require_code(address)
    record_chain_id = int(row["chainId"])
    chain_id = rpc.chain_id()
    if chain_id != record_chain_id:
        raise ProvenanceError(
            f"{rpc.chain}: chain id {chain_id} does not match build/multichain.json ({record_chain_id})"
        )
    deploy_tx = rpc.tx(row["txHash"])
    deploy_receipt = rpc.receipt(row["txHash"])
    tx_block = hex_int(deploy_tx["blockNumber"])
    receipt_block = hex_int(deploy_receipt["blockNumber"])
    if tx_block != int(row["block"]) or receipt_block != tx_block:
        raise ProvenanceError(
            f"{rpc.chain}: bridge deployment block {tx_block} does not match build/multichain.json"
        )
    deploy_block = rpc.block(tx_block)

    result = {
        "chain": rpc.chain,
        "chainId": chain_id,
        "contract": address,
        "contractName": contract_string(rpc, address, NAME_SELECTOR, "name"),
        "symbol": contract_string(rpc, address, SYMBOL_SELECTOR, "symbol"),
        "series": BRIDGED_SERIES,
    }

    topic = None
    source_mints = []
    for mint_hash in row.get("mints") or []:
        tx_hash = "0x" + bare(mint_hash)
        receipt = rpc.receipt(tx_hash)
        block_number = hex_int(receipt["blockNumber"])
        block = rpc.block(block_number)
        mint_topics = []
        for log in receipt.get("logs") or []:
            if str(log.get("address") or "").lower() != address.lower():
                continue
            topics = log.get("topics") or []
            if not topics:
                continue
            topic0 = str(topics[0]).lower()
            if topic0 != TRANSFER_TOPIC:
                mint_topics.append(topic0)
        if not mint_topics:
            raise ProvenanceError(f"{rpc.chain}: mint event log not found in {tx_hash}")
        if any(item != mint_topics[0] for item in mint_topics):
            raise ProvenanceError(f"{rpc.chain}: more than one mint event topic in {tx_hash}")
        if topic is None:
            topic = mint_topics[0]
        elif topic != mint_topics[0]:
            raise ProvenanceError(f"{rpc.chain}: mint event topic changed at {tx_hash}")
        source_mints.append({
            "tx": tx_hash,
            "block": block_number,
            "timestamp": block["timestamp"],
        })

    if topic is not None:
        result["mintEventTopic"] = topic
    result["deployment"] = {
        "tx": "0x" + bare(deploy_tx["hash"]),
        "block": tx_block,
        "timestamp": deploy_block["timestamp"],
        "deployer": str(deploy_tx["from"]).lower(),
    }
    result["mints"] = source_mints
    return result


def build_provenance(mined_record, bridge_record):
    now = int(time.time())
    mined_deployments = mined_record.get("deployments") or {}
    mined_solutions = mined_record.get("solutions") or []
    payload = {
        "format": "x10-fuse-provenance/1",
        "collectedAt": now,
        "collectedAtUtc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now)),
        "method": METHOD,
        "records": {
            "mined": "build/mined.json",
            "bridged": "build/multichain.json",
        },
        "mined": {},
        "bridged": [],
    }
    for chain in sorted(mined_deployments):
        rpc = rpc_for(chain)
        chain_solutions = [row for row in mined_solutions if row.get("chain") == chain]
        payload["mined"][chain] = build_mined_source(rpc, mined_deployments[chain], chain_solutions)
    for row in bridge_record.get("deployments") or []:
        payload["bridged"].append(build_bridged_source(rpc_for(row["chain"]), row))
    return payload


def write_json(path, payload):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8", newline="\n") as fh:
        json.dump(payload, fh, indent=2)
        fh.write("\n")


def main():
    mined_record = load_json(MINED)
    bridge_record = load_json(MULTI)
    payload = build_provenance(mined_record, bridge_record)
    write_json(PROVENANCE, payload)
    mined_txs = sum(
        1 + len(source.get("solutions") or [])
        for source in payload["mined"].values()
    )
    bridge_txs = sum(
        1 + len(source.get("mints") or [])
        for source in payload["bridged"]
    )
    print(f"wrote {os.path.relpath(PROVENANCE, HERE)}")
    print(f"  mined source transactions: {mined_txs}")
    print(f"  bridge source transactions: {bridge_txs}")
    print("next: python3 x10_fuse.py check")
    print("      python3 x10_fuse.py sql")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (ProvenanceError, OSError, ValueError, KeyError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        sys.exit(1)
