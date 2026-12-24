import assert from "node:assert/strict";
import { test } from "node:test";
import { Wallet } from "ethers";
import { blockRewardAt } from "../src/block.ts";
import { generateKeyPair } from "../src/crypto.ts";
import { chainAddressOfEthAddress, ethAddressOfChainAddress, unitsToWei } from "../src/evm-address.ts";
import { EVM_FORK_HEIGHT, setEvmForkHeightForTests } from "../src/evm-tx.ts";
import { setNightowlForkHeightForTests } from "../src/nightowl-fork.ts";
import { startNode } from "../src/node.ts";
import { silentLogger, tempDir, testConfig, waitFor } from "./helpers.ts";

const CHAIN_ID = 7712;
const GAS_PRICE = 32_000_000_000_000n;
const GAS_LIMIT = 21_000n;
const TO = "0x1111111111111111111111111111111111111111";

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

function secpKey(): Wallet {
  return new Wallet(`0x${generateKeyPair().publicKey}`);
}

async function startEvmNode(): Promise<Awaited<ReturnType<typeof startNode>>> {
  const config = await testConfig({
    evm: {
      enabled: true,
      host: "127.0.0.1",
      port: 0,
      chainId: CHAIN_ID,
      gasPrice: GAS_PRICE.toString(),
    },
    mining: { enabled: false, minerKey: null },
  });
  return startNode({ config, mine: false, log: silentLogger });
}

test("mines an EVM transfer, splits its fee and confirms it", async () => {
  setEvmForkHeightForTests(0);
  setNightowlForkHeightForTests(0);
  const signer = secpKey();
  const miner = generateKeyPair();
  const treasury = generateKeyPair().address;
  const config = await testConfig({
    evm: {
      enabled: true,
      host: "127.0.0.1",
      port: 0,
      chainId: CHAIN_ID,
      gasPrice: GAS_PRICE.toString(),
    },
    mining: { enabled: false, minerKey: miner.privateKey },
  });
  config.fees.wallets = { nightowl: treasury };
  const node = await startNode({ config, mine: false, log: silentLogger });
  const address = chainAddressOfEthAddress(signer.address);
  const recipient = chainAddressOfEthAddress(TO);
  node.chain.stateView.credit(address, 1_000_000_000n);

  try {
    const raw = await signer.signTransaction({
      type: 0,
      chainId: CHAIN_ID,
      nonce: 0,
      gasPrice: GAS_PRICE,
      gasLimit: GAS_LIMIT,
      to: TO,
      value: 10n ** 18n,
    });
    const hash = await result(`http://127.0.0.1:${node.ports.evmRpc}`, "eth_sendRawTransaction", [raw]);
    assert.equal(typeof hash, "string");
    assert.equal(node.mempool.evmAll().length, 1);

    const mine = await fetch(`http://127.0.0.1:${node.ports.rpc}/api/mine`, { method: "POST" });
    assert.equal(mine.status, 200, `mine returned HTTP ${mine.status}`);
    await waitFor(() => node.chain.height === 1, "the EVM block to be mined");

    const block = node.chain.blockAt(1)!;
    assert.equal(block.header.version, 3);
    assert.equal(block.evmTransactions?.length, 1);
    assert.equal(block.evmTransactions?.[0], raw, "the block carries the signed bytes");

    const base = `http://127.0.0.1:${node.ports.evmRpc}`;
    const receipt = (await result(base, "eth_getTransactionReceipt", [hash])) as Record<string, unknown>;
    assert.equal(receipt.status, "0x1");
    assert.equal(receipt.blockNumber, "0x1");
    assert.equal(receipt.gasUsed, "0x5208");
    assert.equal(receipt.effectiveGasPrice, `0x${GAS_PRICE.toString(16)}`);

    const confirmed = (await result(base, "eth_getTransactionByHash", [hash])) as Record<string, unknown>;
    assert.equal(confirmed.blockNumber, "0x1");
    assert.equal(confirmed.from, signer.address.toLowerCase());
    assert.equal(confirmed.to, TO);

    const state = node.chain.stateView;
    const fee = 67_200_000n;
    assert.equal(state.balance(address), 1_000_000_000n - 100_000_000n - fee);
    assert.equal(state.balance(recipient), 100_000_000n);
    assert.equal(state.balance(treasury), (fee * 8_000n) / 10_000n, "the treasury takes 80%");
    assert.equal(
      state.balance(miner.address),
      blockRewardAt(config, 1, 1_000_000_000n) + fee - (fee * 8_000n) / 10_000n,
      "the miner takes the reward plus 20% of the fee",
    );
    assert.equal(node.mempool.evmAll().length, 0, "the confirmed transfer leaves the mempool");

    const evmAddress = ethAddressOfChainAddress(address);
    assert.equal(await result(base, "eth_getTransactionCount", [evmAddress, "pending"]), "0x1");
    assert.equal(await result(base, "eth_getBlockTransactionCountByNumber", ["0x1"]), "0x1");
    assert.equal(
      await result(base, "eth_getBalance", [signer.address]),
      `0x${unitsToWei(1_000_000_000n - 100_000_000n - fee).toString(16)}`,
    );
  } finally {
    setEvmForkHeightForTests(null);
    setNightowlForkHeightForTests(null);
    await node.stop();
  }
});

test("an accepted EVM transfer reaches a peer", async () => {
  setEvmForkHeightForTests(0);
  const signer = secpKey();
  const address = chainAddressOfEthAddress(signer.address);
  const configA = await testConfig({
    evm: {
      enabled: true,
      host: "127.0.0.1",
      port: 0,
      chainId: CHAIN_ID,
      gasPrice: GAS_PRICE.toString(),
    },
    mining: { enabled: false, minerKey: null },
  });
  const nodeA = await startNode({ config: configA, mine: false, nodeId: "a1a1a1a1a1a1a1a1", log: silentLogger });
  let nodeB: Awaited<ReturnType<typeof startNode>> | null = null;

  try {
    nodeA.chain.stateView.credit(address, 1_000_000_000n);
    const configB = {
      ...configA,
      dataDir: await tempDir(),
      evm: { ...configA.evm, port: 0 },
      p2p: { ...configA.p2p, peers: [`127.0.0.1:${nodeA.ports.p2p}`] },
    };
    nodeB = await startNode({ config: configB, mine: false, nodeId: "b2b2b2b2b2b2b2b2", log: silentLogger });
    nodeB.chain.stateView.credit(address, 1_000_000_000n);
    await waitFor(
      () => nodeA.p2p.peerCount === 1 && nodeB!.p2p.peerCount === 1,
      "the two nodes to connect",
    );

    const raw = await signer.signTransaction({
      type: 0,
      chainId: CHAIN_ID,
      nonce: 0,
      gasPrice: GAS_PRICE,
      gasLimit: GAS_LIMIT,
      to: TO,
      value: 10n ** 18n,
    });
    const hash = await result(`http://127.0.0.1:${nodeA.ports.evmRpc}`, "eth_sendRawTransaction", [raw]);

    await waitFor(() => nodeB!.mempool.evmAll().length === 1, "B to receive the EVM transfer");
    assert.equal(nodeB.mempool.evmAll()[0]!.hash, hash);
    assert.equal(nodeB.mempool.evmAll()[0]!.from, address);
  } finally {
    setEvmForkHeightForTests(null);
    await nodeB?.stop();
    await nodeA.stop();
  }
});

test("refuses a transfer before the version-3 height", async () => {
  const signer = secpKey();
  const node = await startEvmNode();
  const base = `http://127.0.0.1:${node.ports.evmRpc}`;

  try {
    const raw = await signer.signTransaction({
      type: 0,
      chainId: CHAIN_ID,
      nonce: 0,
      gasPrice: GAS_PRICE,
      gasLimit: GAS_LIMIT,
      to: TO,
      value: 10n ** 18n,
    });

    const answer = await rpc(base, "eth_sendRawTransaction", [raw]);
    assert.equal(answer.error?.code, -32000);
    assert.match(answer.error?.message ?? "", new RegExp(`start at block ${EVM_FORK_HEIGHT}`));
    assert.equal(node.mempool.size, 0);

    assert.equal(await result(base, "eth_chainId"), "0x1e20", "reads are unchanged");
  } finally {
    await node.stop();
  }
});

test("refuses the wrong chain, a low fee and a value below one unit", async () => {
  setEvmForkHeightForTests(0);
  const signer = secpKey();
  const node = await startEvmNode();
  const address = chainAddressOfEthAddress(signer.address);
  node.chain.stateView.credit(address, 1_000_000_000n);
  const base = `http://127.0.0.1:${node.ports.evmRpc}`;

  try {
    const base_ = {
      type: 0 as const,
      nonce: 0,
      gasLimit: GAS_LIMIT,
      to: TO,
      value: 10n ** 18n,
    };
    const wrongChain = await signer.signTransaction({ ...base_, chainId: 5, gasPrice: GAS_PRICE });
    const wrongChainAnswer = await rpc(base, "eth_sendRawTransaction", [wrongChain]);
    assert.match(wrongChainAnswer.error?.message ?? "", /chain id 5/);

    const lowFee = await signer.signTransaction({ ...base_, chainId: CHAIN_ID, gasPrice: 1_000_000_000n });
    const lowFeeAnswer = await rpc(base, "eth_sendRawTransaction", [lowFee]);
    assert.match(lowFeeAnswer.error?.message ?? "", /below the 0.66 NIGHTOWL minimum/);

    const dust = await signer.signTransaction({ ...base_, chainId: CHAIN_ID, gasPrice: GAS_PRICE, value: 1n });
    const dustAnswer = await rpc(base, "eth_sendRawTransaction", [dust]);
    assert.match(dustAnswer.error?.message ?? "", /value_below_unit|not a whole number/);

    assert.equal(node.mempool.size, 0);
  } finally {
    setEvmForkHeightForTests(null);
    await node.stop();
  }
});
