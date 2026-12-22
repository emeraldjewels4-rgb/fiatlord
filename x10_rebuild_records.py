#!/usr/bin/env python3
"""x10_rebuild_records - rebuild build/mined.json and build/multichain.json from chain data.

    python3 x10_rebuild_records.py

The script holds the deployment anchors (chain, contract address and deployment
transaction). It reads the MDC getters and solution logs on Optimism, then reads
each bridge deployment transaction and mint logs on Optimism, Polygon, Base and
Arbitrum. It writes build/mined.json and build/multichain.json.

Event logs are scanned for 1,000 blocks after each deployment block by default.
Use --event-window BLOCKS to change that range. The scan uses 100-block ranges
so public RPC log limits are respected.

Run `python3 x10_provenance.py`, `python3 x10_fuse.py check` and
`python3 x10_fuse.py sql` after this script.

Set X10_RPC_<CHAIN> (for example X10_RPC_OPTIMISM) to try a custom RPC endpoint
first. The default endpoints are public and need no key.
"""

import argparse
import os
import sys

import x10_provenance as prov

HERE = prov.HERE
MINED = prov.MINED
MULTI = prov.MULTI

DEFAULT_EVENT_WINDOW = 1000
LOG_RANGE = 100

TOTAL_SUPPLY_SELECTOR = "0x18160ddd"
MDC_GETTERS = {
    "target": "0xd4b83992",
    "halvingInterval": "0x6a47aa06",
    "retargetEvery": "0xb52c89b5",
    "targetSeconds": "0xf9ff4fc4",
}
SOLUTION_TOPIC = "0xbca593c1e8cd864ae25434ccebf4f523f2d40c187d46b6b0877f4a1f10ee6354"
MINT_TOPIC = "0x1a49076e0e8c733171c5360d78c9ae8e19fef5a0720b926e72f78b7cc37618cd"

MDC = {
    "chain": "optimism",
    "chainId": 10,
    "address": "0x8907169F11a724b01a4FE84CBF6719A635Ab507B",
    "deploymentTx": "39ce1d64fdc0bb14be1cc3e3444ce0e28549319fded00e5c8d59ed7746669bad",
}

BRIDGES = (
    {
        "chain": "optimism",
        "chainId": 10,
        "address": "0x8aC388f6e8f13c65e45B7264FE3B1Ab85dd277d8",
        "deploymentTx": "7b22101830ef46643a85c42dec0b5ee85e35cbeeb9a37d49a8420d3fb10a1ebf",
    },
    {
        "chain": "polygon",
        "chainId": 137,
        "address": "0x8aC388f6e8f13c65e45B7264FE3B1Ab85dd277d8",
        "deploymentTx": "8887135bbaa97abc8b93f19d6c912ee68783e1103f9edef334d9584cddfad1d1",
    },
    {
        "chain": "base",
        "chainId": 8453,
        "address": "0x8aC388f6e8f13c65e45B7264FE3B1Ab85dd277d8",
        "deploymentTx": "cc6e853776f0441735769d53903ad2eaa5ae2b23230bf409889080b9f8236b2e",
    },
    {
        "chain": "arbitrum",
        "chainId": 42161,
        "address": "0x8aC388f6e8f13c65e45B7264FE3B1Ab85dd277d8",
        "deploymentTx": "9539e2195507a41a75de949ff1af6a5061d70ad623611a86e1d1a07726d381b4",
    },
)


def uint_call(rpc, address, selector, label):
    raw = rpc.call("eth_call", [{"to": address, "data": selector}, "latest"])
    if not isinstance(raw, str) or not raw.startswith("0x") or len(raw) <= 2:
        raise prov.ProvenanceError(f"{rpc.chain}: {label} returned no value for {address}")
    return int(raw, 16)


def latest_block(rpc):
    raw = rpc.call("eth_blockNumber", [])
    if raw is None:
        raise prov.ProvenanceError(f"{rpc.chain}: eth_blockNumber returned no result")
    return prov.hex_int(raw)


def get_logs(rpc, address, topic, start_block, end_block):
    logs = []
    cursor = int(start_block)
    end = int(end_block)
    while cursor <= end:
        stop = min(cursor + LOG_RANGE - 1, end)
        query = {
            "address": address,
            "fromBlock": hex(cursor),
            "toBlock": hex(stop),
            "topics": [topic],
        }
        result = rpc.call("eth_getLogs", [query])
        if not isinstance(result, list):
            raise prov.ProvenanceError(
                f"{rpc.chain}: eth_getLogs returned no list for blocks {cursor}-{stop}"
            )
        logs.extend(result)
        cursor = stop + 1
    return logs


def log_order(log):
    return (
        prov.hex_int(log.get("blockNumber") or "0x0"),
        prov.hex_int(log.get("logIndex") or "0x0"),
    )


def deployment_anchor(rpc, anchor):
    chain_id = rpc.chain_id()
    if chain_id != int(anchor["chainId"]):
        raise prov.ProvenanceError(
            f"{rpc.chain}: chain id {chain_id} does not match anchor {anchor['chainId']}"
        )
    address = anchor["address"]
    rpc.require_code(address)
    tx = rpc.tx(anchor["deploymentTx"])
    receipt = rpc.receipt(anchor["deploymentTx"])
    tx_hash = prov.bare(tx.get("hash"))
    if tx_hash != prov.bare(anchor["deploymentTx"]):
        raise prov.ProvenanceError(f"{rpc.chain}: deployment transaction hash changed")
    block_number = prov.hex_int(tx["blockNumber"])
    if prov.hex_int(receipt["blockNumber"]) != block_number:
        raise prov.ProvenanceError(f"{rpc.chain}: deployment transaction and receipt block differ")
    if receipt.get("contractAddress") and receipt["contractAddress"].lower() != address.lower():
        raise prov.ProvenanceError(
            f"{rpc.chain}: deployment receipt address does not match anchor {address}"
        )
    return address, tx_hash, block_number


def build_mined(event_window):
    anchor = MDC
    rpc = prov.rpc_for(anchor["chain"])
    address, tx_hash, block_number = deployment_anchor(rpc, anchor)
    deployed_at = rpc.block(block_number)["timestamp"]

    getters = {
        name: uint_call(rpc, address, selector, f"{name}()")
        for name, selector in MDC_GETTERS.items()
    }
    total_supply = uint_call(rpc, address, TOTAL_SUPPLY_SELECTOR, "totalSupply()")

    end_block = min(latest_block(rpc), block_number + int(event_window))
    logs = get_logs(rpc, address, SOLUTION_TOPIC, block_number, end_block)
    logs.sort(key=log_order)
    if not logs:
        raise prov.ProvenanceError(
            f"{rpc.chain}: no solution logs from blocks {block_number}-{end_block}"
        )

    solutions = []
    for log in logs:
        if str(log.get("address") or "").lower() != address.lower():
            raise prov.ProvenanceError(f"{rpc.chain}: solution log has the wrong contract address")
        topics = log.get("topics") or []
        if len(topics) < 2 or str(topics[0]).lower() != SOLUTION_TOPIC:
            raise prov.ProvenanceError(f"{rpc.chain}: solution log has the wrong event topic")
        data = prov.bare(log.get("data") or "")
        if len(data) < 4 * 64:
            raise prov.ProvenanceError(f"{rpc.chain}: solution log data is too short")
        words = [data[i * 64:(i + 1) * 64] for i in range(4)]
        tx_hash_solution = "0x" + prov.bare(log.get("transactionHash"))
        receipt = rpc.receipt(tx_hash_solution)
        receipt_block = prov.hex_int(receipt["blockNumber"])
        if receipt_block != prov.hex_int(log.get("blockNumber") or receipt_block):
            raise prov.ProvenanceError(
                f"{rpc.chain}: solution log and receipt block differ for {tx_hash_solution}"
            )
        solutions.append({
            "chain": anchor["chain"],
            "tx": prov.bare(tx_hash_solution),
            "block": receipt_block,
            "miner": "0x" + str(topics[1])[-40:].lower(),
            "nonce": str(int(words[0], 16)),
            "hash": words[3].lower(),
            "prevHash": words[2].lower(),
            "reward": str(int(words[1], 16)),
            "gasUsed": prov.hex_int(receipt["gasUsed"]),
            "at": rpc.block(receipt_block)["timestamp"],
        })

    recorded_rewards = sum(int(row["reward"]) for row in solutions)
    if total_supply != recorded_rewards:
        raise prov.ProvenanceError(
            f"{rpc.chain}: totalSupply() {total_supply} does not match solution rewards "
            f"{recorded_rewards} in the scanned range; use a larger --event-window"
        )

    deployment = {
        "address": address,
        "tx": tx_hash,
        "block": block_number,
        "target": str(getters["target"]),
        "halvingInterval": getters["halvingInterval"],
        "retargetEvery": getters["retargetEvery"],
        "targetSeconds": getters["targetSeconds"],
        "deployedAt": deployed_at,
    }
    return {
        "deployments": {anchor["chain"]: deployment},
        "solutions": solutions,
    }


def build_bridged(anchor, event_window):
    rpc = prov.rpc_for(anchor["chain"])
    address, tx_hash, block_number = deployment_anchor(rpc, anchor)
    contract_name = prov.contract_string(rpc, address, prov.NAME_SELECTOR, "name")

    end_block = min(latest_block(rpc), block_number + int(event_window))
    logs = get_logs(rpc, address, MINT_TOPIC, block_number, end_block)
    logs.sort(key=log_order)
    if not logs:
        raise prov.ProvenanceError(
            f"{rpc.chain}: no mint logs from blocks {block_number}-{end_block}"
        )

    minted = 0
    mints = []
    seen = set()
    for log in logs:
        if str(log.get("address") or "").lower() != address.lower():
            raise prov.ProvenanceError(f"{rpc.chain}: mint log has the wrong contract address")
        topics = log.get("topics") or []
        if len(topics) < 3 or str(topics[0]).lower() != MINT_TOPIC:
            raise prov.ProvenanceError(f"{rpc.chain}: mint log has the wrong event layout")
        data = prov.bare(log.get("data") or "")
        if len(data) < 64:
            raise prov.ProvenanceError(f"{rpc.chain}: mint log data is too short")
        minted += int(data[:64], 16)
        mint_tx = prov.bare(log.get("transactionHash"))
        if not mint_tx:
            raise prov.ProvenanceError(f"{rpc.chain}: mint log has no transaction hash")
        if mint_tx not in seen:
            seen.add(mint_tx)
            mints.append(mint_tx)

    return {
        "chain": anchor["chain"],
        "chainId": int(anchor["chainId"]),
        "predicted": address,
        "contract": contract_name,
        "mintedPerChain": str(minted),
        "block": block_number,
        "txHash": tx_hash,
        "mints": mints,
    }


def build_bridged_all(event_window):
    return {
        "deployments": [build_bridged(anchor, event_window) for anchor in BRIDGES],
    }


def main(argv=None):
    parser = argparse.ArgumentParser(
        description="Rebuild build/mined.json and build/multichain.json from chain RPC and event logs."
    )
    parser.add_argument(
        "--event-window",
        type=int,
        default=DEFAULT_EVENT_WINDOW,
        metavar="BLOCKS",
        help=f"blocks after each deployment to scan for logs (default: {DEFAULT_EVENT_WINDOW})",
    )
    args = parser.parse_args(argv)
    if args.event_window < 1:
        parser.error("--event-window must be 1 or more")

    mined = build_mined(args.event_window)
    bridged = build_bridged_all(args.event_window)
    prov.write_json(MINED, mined)
    prov.write_json(MULTI, bridged)

    print(f"wrote {os.path.relpath(MINED, HERE)} ({len(mined['solutions'])} solutions)")
    print(
        f"wrote {os.path.relpath(MULTI, HERE)} "
        f"({len(bridged['deployments'])} chains, "
        f"{sum(len(row['mints']) for row in bridged['deployments'])} mints)"
    )
    print("next: python3 x10_provenance.py")
    print("      python3 x10_fuse.py check")
    print("      python3 x10_fuse.py sql")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (prov.ProvenanceError, OSError, ValueError, KeyError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        sys.exit(1)
