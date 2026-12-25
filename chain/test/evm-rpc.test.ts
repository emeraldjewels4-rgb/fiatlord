import assert from "node:assert/strict";
import { test } from "node:test";
import { JsonRpcProvider } from "ethers";
import { blockHash } from "../src/block.ts";
import { ethAddressOfChainAddress } from "../src/evm-address.ts";
import { startNode } from "../src/node.ts";
import { createTransaction, txHash } from "../src/tx.ts";
import { newWallet, silentLogger, testConfig } from "./helpers.ts";

interface RpcAnswer {
  result?: unknown;
  error?: { code: number; message: string };
}

async function rpc(base: string, method: string, params: unknown[] = []): Promise<RpcAnswer> {
  const response = await fetch(base, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  assert.equal(response.status, 200, `${method} returned HTTP ${response.status}`);
  return (await response.json()) as RpcAnswer;
}

async function result(base: string, method: string, params: unknown[] = []): Promise<unknown> {
  const answer = await rpc(base, method, params);
  assert.equal(answer.error, undefined, `${method} failed: ${answer.error?.message}`);
  return answer.result;
}

const wei = (units: bigint): string => `0x${(units * 10n ** 10n).toString(16)}`;

async function callRaw(
  base: string,
  method: string,
  params: unknown[] = [],
): Promise<{ status: number; retryAfter: string | null; body: RpcAnswer }> {
  const response = await fetch(base, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params }),
  });
  return {
    status: response.status,
    retryAfter: response.headers.get("retry-after"),
    body: (await response.json()) as RpcAnswer,
  };
}

async function evmNode() {
  const funder = newWallet();
  const config = await testConfig({
    evm: {
      enabled: true,
      host: "127.0.0.1",
      port: 0,
      chainId: 7777,
      gasPrice: "32000000000000",
    },
    mining: { enabled: false, minerKey: null },
  });
  config.genesis.allocations = [{ address: funder.address, amount: "1000000000" }];
  const node = await startNode({ config, mine: false, nodeId: "f1f1f1f1f1f1f1f1", log: silentLogger });
  return { node, base: `http://127.0.0.1:${node.ports.evmRpc}` };
}

test("serves chain id, balances, nonces and read-only constants", async () => {
  const funder = newWallet();
  const config = await testConfig({
    evm: {
      enabled: true,
      host: "127.0.0.1",
      port: 0,
      chainId: 7777,
      gasPrice: "32000000000000",
    },
    mining: { enabled: false, minerKey: newWallet().privateKey },
  });
  config.genesis.allocations = [{ address: funder.address, amount: "1000000000" }];

  const node = await startNode({ config, mine: false, nodeId: "abcabcabcabcabca", log: silentLogger });
  const base = `http://127.0.0.1:${node.ports.evmRpc}`;

  try {
    assert.ok(node.ports.evmRpc, "the EVM endpoint should listen on a port");
    assert.equal(await result(base, "eth_chainId"), "0x1e61");
    assert.equal(await result(base, "net_version"), "7777");
    assert.match(String(await result(base, "web3_clientVersion")), /loveweb/);
    assert.equal(await result(base, "eth_blockNumber"), "0x0");

    const accounts = await result(base, "eth_accounts");
    assert.deepEqual(accounts, []);

    const address = ethAddressOfChainAddress(funder.address);
    assert.equal(await result(base, "eth_getBalance", [address, "latest"]), wei(1_000_000_000n));
    assert.equal(await result(base, "eth_getBalance", [address]), wei(1_000_000_000n));
    assert.equal(await result(base, "eth_getTransactionCount", [address, "latest"]), "0x0");
    assert.equal(
      await result(base, "eth_getBalance", [`0x${"11".repeat(20)}`, "latest"]),
      "0x0",
      "an address with no account reads as zero",
    );
    assert.equal(await result(base, "eth_getCode", [address, "latest"]), "0x");
    assert.equal(await result(base, "eth_estimateGas", [{ from: address, value: "0x1" }]), "0x5208");
    assert.equal(
      await result(base, "eth_gasPrice"),
      `0x${BigInt("32000000000000").toString(16)}`,
    );

    const call = await rpc(base, "eth_call", [{ to: address, data: "0x" }, "latest"]);
    assert.equal(call.error?.code, -32000);
    assert.match(call.error?.message ?? "", /no EVM contracts/);

    const send = await rpc(base, "eth_sendRawTransaction", ["0x00"]);
    assert.equal(send.error?.code, -32000);
    assert.match(send.error?.message ?? "", /transfers start at block/);

    const unknown = await rpc(base, "eth_getBalance", ["nope", "latest"]);
    assert.equal(unknown.error?.code, -32602);
  } finally {
    await node.stop();
  }
});

test("serves blocks, transactions and receipts in EVM shape", async () => {
  const funder = newWallet();
  const recipient = newWallet();
  const miner = newWallet();
  const config = await testConfig({
    evm: {
      enabled: true,
      host: "127.0.0.1",
      port: 0,
      chainId: 7777,
      gasPrice: "32000000000000",
    },
    mining: { enabled: false, minerKey: miner.privateKey },
  });
  config.genesis.allocations = [{ address: funder.address, amount: "10000000000" }];

  const node = await startNode({ config, mine: false, nodeId: "defdefdefdefdefa", log: silentLogger });
  const evm = `http://127.0.0.1:${node.ports.evmRpc}`;
  const api = `http://127.0.0.1:${node.ports.rpc}`;

  try {
    const tx = createTransaction(
      {
        to: recipient.address,
        amount: 1_000_000_000n,
        fee: 1_000_000n,
        nonce: 0,
        timestamp: Date.now(),
      },
      funder.privateKey,
    );

    const submitted = await fetch(`${api}/api/tx`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(tx),
    });
    assert.equal(submitted.status, 202);
    const mined = await fetch(`${api}/api/mine`, { method: "POST" });
    assert.equal(mined.status, 200);

    assert.equal(await result(evm, "eth_blockNumber"), "0x1");

    const block = (await result(evm, "eth_getBlockByNumber", ["latest", false])) as {
      number: string;
      hash: string;
      miner: string;
      transactions: string[];
    };
    assert.equal(block.number, "0x1");
    assert.equal(block.miner, ethAddressOfChainAddress(miner.address));
    assert.deepEqual(block.transactions, [`0x${txHash(tx)}`]);

    const byHash = (await result(evm, "eth_getBlockByHash", [
      `0x${blockHash(node.chain.blockAt(1)!.header)}`,
      false,
    ])) as { number: string };
    assert.equal(byHash.number, "0x1");

    const hash = `0x${txHash(tx)}`;
    const found = (await result(evm, "eth_getTransactionByHash", [hash])) as {
      from: string;
      to: string;
      value: string;
      blockNumber: string;
      nonce: string;
    };
    assert.equal(found.from, ethAddressOfChainAddress(funder.address));
    assert.equal(found.to, ethAddressOfChainAddress(recipient.address));
    assert.equal(found.value, wei(1_000_000_000n));
    assert.equal(found.blockNumber, "0x1");
    assert.equal(found.nonce, "0x0");

    const receipt = (await result(evm, "eth_getTransactionReceipt", [hash])) as {
      status: string;
      gasUsed: string;
      transactionHash: string;
    };
    assert.equal(receipt.status, "0x1");
    assert.equal(receipt.gasUsed, "0x5208");
    assert.equal(receipt.transactionHash, hash);

    assert.equal(
      await result(evm, "eth_getTransactionCount", [
        ethAddressOfChainAddress(funder.address),
        "latest",
      ]),
      "0x1",
    );
    assert.equal(
      await result(evm, "eth_getBalance", [
        ethAddressOfChainAddress(recipient.address),
        "latest",
      ]),
      wei(1_000_000_000n),
    );

    const history = (await result(evm, "eth_feeHistory", ["0x2", "latest"])) as {
      oldestBlock: string;
      baseFeePerGas: string[];
    };
    assert.equal(history.oldestBlock, "0x0");
    assert.equal(history.baseFeePerGas.length, 3);

    // A real EVM client must accept the payload shapes, not only our own JSON.
    const provider = new JsonRpcProvider(evm, undefined, { staticNetwork: true });
    try {
      assert.equal(await provider.getBlockNumber(), 1);
      assert.equal(
        await provider.getBalance(ethAddressOfChainAddress(recipient.address)),
        1_000_000_000n * 10n ** 10n,
      );
      assert.equal((await provider.getBlock(1))?.number, 1);
      const remoteTx = await provider.getTransaction(hash);
      assert.equal(remoteTx?.from.toLowerCase(), ethAddressOfChainAddress(funder.address));
      assert.equal(remoteTx?.value, 1_000_000_000n * 10n ** 10n);
      const remoteReceipt = await provider.getTransactionReceipt(hash);
      assert.equal(remoteReceipt?.status, 1);
    } finally {
      provider.destroy();
    }

    const batch = await fetch(evm, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify([
        { jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] },
        { jsonrpc: "2.0", id: 2, method: "eth_blockNumber", params: [] },
      ]),
    });
    assert.equal(batch.status, 200);
    const answers = (await batch.json()) as { id: number; result: string }[];
    assert.equal(answers.length, 2);
    assert.equal(answers[0]!.result, "0x1e61");
    assert.equal(answers[1]!.result, "0x1");
  } finally {
    await node.stop();
  }
});

test("rate limits reads per IP with JSON-RPC -32005 and HTTP 429", async () => {
  const previous = process.env.CHAIN_EVM_RPC_RATE_LIMIT;
  process.env.CHAIN_EVM_RPC_RATE_LIMIT = "3";
  const { node, base } = await evmNode();
  try {
    for (let i = 0; i < 3; i += 1) {
      const answer = await callRaw(base, "eth_chainId");
      assert.equal(answer.status, 200, `read ${i + 1} should be allowed`);
      assert.equal(answer.body.result, "0x1e61");
    }
    const limited = await callRaw(base, "eth_chainId");
    assert.equal(limited.status, 429, "the fourth read should be rate limited");
    assert.equal(limited.body.error?.code, -32005);
    assert.match(limited.body.error?.message ?? "", /rate limit exceeded/);
    assert.ok(limited.retryAfter, "a Retry-After header should be sent");
    assert.ok(Number(limited.retryAfter) >= 1);

    const send = await callRaw(base, "eth_sendRawTransaction", ["0x00"]);
    assert.equal(send.status, 200, "the send path has its own budget");
    assert.equal(send.body.error?.code, -32000);
  } finally {
    if (previous === undefined) delete process.env.CHAIN_EVM_RPC_RATE_LIMIT;
    else process.env.CHAIN_EVM_RPC_RATE_LIMIT = previous;
    await node.stop();
  }
});

test("rate limits eth_sendRawTransaction per IP separately from reads", async () => {
  const previous = process.env.CHAIN_EVM_RPC_SEND_RATE_LIMIT;
  process.env.CHAIN_EVM_RPC_SEND_RATE_LIMIT = "2";
  const { node, base } = await evmNode();
  try {
    for (let i = 0; i < 2; i += 1) {
      const answer = await callRaw(base, "eth_sendRawTransaction", ["0x00"]);
      assert.equal(answer.status, 200, `send ${i + 1} should reach transaction validation`);
      assert.equal(answer.body.error?.code, -32000);
    }
    const limited = await callRaw(base, "eth_sendRawTransaction", ["0x00"]);
    assert.equal(limited.status, 429, "the third send should be rate limited");
    assert.equal(limited.body.error?.code, -32005);
    assert.match(limited.body.error?.message ?? "", /eth_sendRawTransaction/);
    assert.ok(Number(limited.retryAfter) >= 1);

    const read = await callRaw(base, "eth_chainId");
    assert.equal(read.status, 200, "reads keep their own generous budget");
    assert.equal(read.body.result, "0x1e61");
  } finally {
    if (previous === undefined) delete process.env.CHAIN_EVM_RPC_SEND_RATE_LIMIT;
    else process.env.CHAIN_EVM_RPC_SEND_RATE_LIMIT = previous;
    await node.stop();
  }
});

test("rate limits proxied clients by the last X-Forwarded-For entry", async () => {
  const previous = process.env.CHAIN_EVM_RPC_RATE_LIMIT;
  process.env.CHAIN_EVM_RPC_RATE_LIMIT = "3";
  const { node, base } = await evmNode();
  const call = (forwarded: string): Promise<Response> =>
    fetch(base, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": forwarded },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
    });
  try {
    for (let i = 0; i < 3; i += 1) {
      const ok = await call("198.51.100.1");
      assert.equal(ok.status, 200, `proxied read ${i + 1} should be allowed`);
    }
    // nginx appends the real client address, so a spoofed prefix is ignored.
    const limited = await call("203.0.113.7, 198.51.100.1");
    assert.equal(limited.status, 429, "the same real client is still limited");
    assert.equal(((await limited.json()) as RpcAnswer).error?.code, -32005);

    const other = await call("198.51.100.2");
    assert.equal(other.status, 200, "a different proxied client has its own bucket");
  } finally {
    if (previous === undefined) delete process.env.CHAIN_EVM_RPC_RATE_LIMIT;
    else process.env.CHAIN_EVM_RPC_RATE_LIMIT = previous;
    await node.stop();
  }
});

test("does not start the EVM endpoint unless it is enabled", async () => {
  const config = await testConfig();
  const node = await startNode({ config, mine: false, nodeId: "9999999999999999", log: silentLogger });
  try {
    assert.equal(config.evm.enabled, false);
    assert.equal(node.ports.evmRpc, null);
    assert.equal(node.evmRpc, null);
  } finally {
    await node.stop();
  }
});
