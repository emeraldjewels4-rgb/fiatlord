import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { Interface, Transaction, getAddress, toBeHex } from "ethers";
import { defaultConfig, loadConfig } from "../src/config.ts";
import { generateKeyPair, isValidAddress } from "../src/crypto.ts";
import {
  burnAllFeeWallets,
  burnFeeWallet,
  createFeeWallet,
  feeWalletPath,
  listFeeWallets,
  readFeeWallet,
  setFeeWalletToken,
} from "../src/fee-wallet.ts";
import { assetFee, EVM_FEE_BPS, evmFeeBps, feeUnits, feeWalletFor } from "../src/fees.ts";
import { Mempool } from "../src/mempool.ts";
import { startNode } from "../src/node.ts";
import { State } from "../src/state.ts";
import type { FeePolicy } from "../src/state.ts";
import { createTransaction } from "../src/tx.ts";
import type { Block } from "../src/types.ts";
import { createWallet } from "../src/wallet.ts";
import { silentLogger, testConfig, tempDir } from "./helpers.ts";
import { stubNode, type Broadcast } from "./stub-node.ts";

const ZERO = "0".repeat(64);

function headerFor(miner: string, height = 1): Block["header"] {
  return {
    version: 1,
    chainId: "test",
    height,
    prevHash: ZERO,
    merkleRoot: ZERO,
    stateRoot: ZERO,
    timestamp: Date.now(),
    difficulty: 1,
    nonce: 0,
    miner,
  };
}

test("the NIGHTOWL protocol fee is a compiled 0.66 NIGHTOWL", () => {
  assert.equal(feeUnits(8), 66_000_000n);
  assert.equal(feeUnits(6), 660_000n);
  assert.equal(feeUnits(0), 0n, "a fee below one whole unit is zero at zero decimals");
});

test("EVM fees use the compiled basis-point rate for every asset", () => {
  const wallet = "0x00000000000000000000000000000000000000aa";
  const daiWallet = "0x00000000000000000000000000000000000000bb";
  const fees = {
    ...defaultConfig().fees,
    enabled: true,
    wallets: { usdc: wallet, dai: daiWallet },
  };

  assert.equal(evmFeeBps(), EVM_FEE_BPS);
  assert.equal(
    feeWalletFor(fees, "USDC"),
    wallet,
  );
  assert.deepEqual(assetFee(fees, "USDC", 10_000_000n), {
    asset: "usdc",
    amount: "10000",
    wallet,
    bps: EVM_FEE_BPS,
  });
  assert.deepEqual(assetFee(fees, "DAI", 10_000_000n), {
    asset: "dai",
    amount: "10000",
    wallet: daiWallet,
    bps: EVM_FEE_BPS,
  });
  assert.equal(assetFee(fees, "USDC", 999n), null, "a fee that floors to zero is no fee");
  assert.equal(assetFee({ ...fees, wallets: {} }, "USDC", 10_000_000n), null, "no wallet means no collectable fee");
});

test("an active protocol fee is deducted and credited to the fee wallet", () => {
  const sender = generateKeyPair();
  const recipient = generateKeyPair();
  const miner = generateKeyPair();
  const feeWallet = generateKeyPair();

  const state = State.fromAllocations([{ address: sender.address, amount: "100000000" }]);
  const tx = createTransaction(
    { to: recipient.address, amount: 250_000n, fee: 10_000n, nonce: 0, timestamp: Date.now() },
    sender.privateKey,
  );
  const policy: FeePolicy = {
    wallet: feeWallet.address,
    surcharge: 66_000_000n,
    activationHeight: 1,
  };

  const applied = state.applyBlock(
    { header: headerFor(miner.address), transactions: [tx] },
    5_000_000_000n,
    policy,
  );

  assert.equal(applied.fees, 10_000n);
  assert.equal(applied.surcharge, 66_000_000n);
  assert.equal(applied.state.balance(sender.address), 33_740_000n);
  assert.equal(applied.state.balance(recipient.address), 250_000n);
  assert.equal(applied.state.balance(miner.address), 5_000_010_000n);
  assert.equal(applied.state.balance(feeWallet.address), 66_000_000n);
  assert.equal(applied.state.totalSupply(), 5_100_000_000n);
});

test("the protocol fee is not charged before its activation height", () => {
  const sender = generateKeyPair();
  const recipient = generateKeyPair();
  const miner = generateKeyPair();
  const feeWallet = generateKeyPair();

  const state = State.fromAllocations([{ address: sender.address, amount: "100000000" }]);
  const tx = createTransaction(
    { to: recipient.address, amount: 250_000n, fee: 10_000n, nonce: 0, timestamp: Date.now() },
    sender.privateKey,
  );
  const applied = state.applyBlock(
    { header: headerFor(miner.address), transactions: [tx] },
    5_000_000_000n,
    { wallet: feeWallet.address, surcharge: 66_000_000n, activationHeight: 2 },
  );

  assert.equal(applied.surcharge, 0n);
  assert.equal(applied.state.balance(sender.address), 99_740_000n);
  assert.equal(applied.state.balance(feeWallet.address), 0n);
});

test("a transfer to the configured NIGHTOWL burn address destroys supply and pays no surcharge", () => {
  const sender = generateKeyPair();
  const miner = generateKeyPair();
  const feeWallet = generateKeyPair();
  const burn = generateKeyPair();

  const state = State.fromAllocations([{ address: sender.address, amount: "100000000" }]);
  const tx = createTransaction(
    { to: burn.address, amount: 99_990_000n, fee: 10_000n, nonce: 0, timestamp: Date.now() },
    sender.privateKey,
  );
  const applied = state.applyBlock(
    { header: headerFor(miner.address), transactions: [tx] },
    5_000_000_000n,
    {
      wallet: feeWallet.address,
      surcharge: 66_000_000n,
      activationHeight: 1,
      burnAddress: burn.address,
    },
  );

  assert.equal(applied.state.balance(sender.address), 0n);
  assert.equal(applied.state.balance(burn.address), 0n);
  assert.equal(applied.state.balance(feeWallet.address), 0n);
  assert.equal(applied.state.totalSupply(), 5_000_010_000n);
});

test("block selection will not include a transaction that cannot pay the surcharge", () => {
  const sender = generateKeyPair();
  const recipient = generateKeyPair();

  const state = State.fromAllocations([{ address: sender.address, amount: "260000" }]);
  const tx = createTransaction(
    { to: recipient.address, amount: 250_000n, fee: 10_000n, nonce: 0, timestamp: Date.now() },
    sender.privateKey,
  );
  const mempool = new Mempool(10);
  assert.doesNotThrow(() => mempool.add(tx, state));

  assert.equal(mempool.selectForBlock(state, 10).length, 1);
  assert.equal(mempool.selectForBlock(state, 10, 66_000_000n).length, 0);
});

test("block selection exempts the burn address from the surcharge", () => {
  const sender = generateKeyPair();
  const burn = generateKeyPair();

  const state = State.fromAllocations([{ address: sender.address, amount: "260000" }]);
  const tx = createTransaction(
    { to: burn.address, amount: 250_000n, fee: 10_000n, nonce: 0, timestamp: Date.now() },
    sender.privateKey,
  );
  const mempool = new Mempool(10);
  mempool.add(tx, state);

  assert.equal(mempool.selectForBlock(state, 10, 66_000_000n, burn.address).length, 1);
});

test("burn-all uses each EVM fee wallet's recorded ERC-20 contract", async () => {
  const config = await testConfig();
  config.fees.dir = join(await tempDir(), "fee-wallets");
  const tokens = {
    usdc: "0x00000000000000000000000000000000000000a1",
    dai: "0x00000000000000000000000000000000000000b2",
  };
  const burns = {
    usdc: "0x00000000000000000000000000000000000000c3",
    dai: "0x00000000000000000000000000000000000000d4",
  };

  // A wallet created before token metadata existed is upgraded in place.
  await createFeeWallet(config, "usdc");
  await setFeeWalletToken(config, "usdc", tokens.usdc);
  await createFeeWallet(config, "dai", { token: tokens.dai });
  config.fees.burnAddresses = burns;

  const stored = await listFeeWallets(config);
  assert.deepEqual(
    Object.fromEntries(stored.map((wallet) => [wallet.asset, wallet.token])),
    tokens,
  );

  const sent: string[] = [];
  const rpc = await startEvmRpc(sent);
  try {
    const results = await burnAllFeeWallets(config, {
      rpcUrl: rpc.url,
      evmRpcUrl: rpc.url,
      token: "0x00000000000000000000000000000000000000e5",
      deleteKey: false,
      waitTimeoutMs: 5_000,
    });

    assert.deepEqual(
      results.map((result) => [result.asset, result.ok]),
      [
        ["dai", true],
        ["usdc", true],
      ],
    );
    assert.equal(sent.length, 2);

    const transfer = new Interface(["function transfer(address,uint256) returns (bool)"]);
    const calls = sent.map((raw) => {
      const tx = Transaction.from(raw);
      assert.ok(tx.to);
      const decoded = transfer.parseTransaction({ data: tx.data });
      assert.ok(decoded);
      return {
        token: getAddress(tx.to),
        recipient: getAddress(String(decoded.args[0])),
        amount: decoded.args[1],
      };
    });
    const byToken = new Map(calls.map((call) => [call.token, call]));

    assert.equal(byToken.size, 2);
    assert.equal(byToken.get(getAddress(tokens.usdc))?.recipient, getAddress(burns.usdc));
    assert.equal(byToken.get(getAddress(tokens.dai))?.recipient, getAddress(burns.dai));
    assert.equal(byToken.get(getAddress(tokens.usdc))?.amount, 1_000_000n);
    assert.equal(byToken.get(getAddress(tokens.dai))?.amount, 1_000_000n);
  } finally {
    await rpc.close();
  }
});

test("burn-all skips an asset with no burn address", async () => {
  const config = await testConfig();
  config.fees.dir = join(await tempDir(), "fee-wallets");
  config.fees.burnAddresses = {};
  await createFeeWallet(config, "nightowl");

  // An unreachable RPC proves the skip happens before any network call.
  const results = await burnAllFeeWallets(config, {
    rpcUrl: "http://127.0.0.1:1",
    deleteKey: false,
  });

  assert.deepEqual(results, [
    {
      asset: "nightowl",
      ok: true,
      skipped: true,
      reason: "no burn address configured",
    },
  ]);
  assert.equal((await listFeeWallets(config)).length, 1, "the key is not deleted");
});

test("burn-all treats a blank burn-address override as unset and uses the config", async () => {
  const config = await testConfig();
  config.fees.dir = join(await tempDir(), "fee-wallets");
  const burn = generateKeyPair().address;
  config.fees.burnAddresses = { NIGHTOWL: burn };
  await createFeeWallet(config, "nightowl");

  const broadcast: Broadcast[] = [];
  const node = await stubNode(10, broadcast);
  try {
    for (const override of ["", "   "]) {
      const results = await burnAllFeeWallets(config, {
        rpcUrl: node.base,
        burnAddress: override,
        waitTimeoutMs: 1_000,
        pollIntervalMs: 10,
        deleteKey: false,
      });
      assert.equal(results.length, 1);
      assert.equal(results[0]!.ok, true);
      assert.equal(results[0]!.skipped, undefined);
      assert.equal(results[0]!.result?.burnAddress, burn);
      assert.equal(results[0]!.result?.amount, "999900000");
    }
    assert.equal(broadcast.length, 2);
    assert.ok(broadcast.every((entry) => entry.to === burn));
  } finally {
    await node.close();
  }
});

test("a blank burn address never sends or deletes a fee wallet key", async () => {
  const config = await testConfig();
  config.fees.dir = join(await tempDir(), "fee-wallets");
  config.fees.burnAddresses = { nightowl: "   " };
  await createFeeWallet(config, "nightowl");

  const results = await burnAllFeeWallets(config, {
    rpcUrl: "http://127.0.0.1:1",
    burnAddress: "",
    deleteKey: false,
  });
  assert.deepEqual(results, [
    {
      asset: "nightowl",
      ok: true,
      skipped: true,
      reason: "no burn address configured",
    },
  ]);
  await assert.rejects(
    () => burnFeeWallet(config, "nightowl", { rpcUrl: "http://127.0.0.1:1" }),
    /no burn address for nightowl/,
  );
  assert.equal((await listFeeWallets(config)).length, 1, "the key is not deleted");
});

test("an invalid burn-address override fails the burn and keeps the key", async () => {
  const config = await testConfig();
  config.fees.dir = join(await tempDir(), "fee-wallets");
  config.fees.burnAddresses = { nightowl: generateKeyPair().address };
  await createFeeWallet(config, "nightowl");

  // An unreachable RPC proves the address check happens before any network call.
  const results = await burnAllFeeWallets(config, {
    rpcUrl: "http://127.0.0.1:1",
    burnAddress: "not-an-address",
  });
  assert.equal(results.length, 1);
  assert.equal(results[0]!.ok, false);
  assert.match(results[0]!.error ?? "", /not a valid NIGHTOWL address/);
  assert.equal((await listFeeWallets(config)).length, 1, "the key is not deleted");
});

test("monthly Ember and Tide fee-wallet burns credit the burn address, keep supply unchanged, and respect the 21,000,000 cap", async () => {
  for (const { configName, nativeKey, symbol } of [
    { configName: "ember", nativeKey: "embr", symbol: "EMBR" },
    { configName: "tide", nativeKey: "tide", symbol: "TIDE" },
  ] as const) {
    const config = loadConfig(join(import.meta.dirname, "..", `${configName}.config.json`), {});
    assert.equal(config.genesis.maxSupply, "2100000000000000", `${symbol} has the 21,000,000 coin cap`);
    const burnAddress = config.fees.burnAddresses[nativeKey];
    assert.ok(
      burnAddress !== undefined && isValidAddress(burnAddress),
      `${configName} config sets a ${symbol} burn address`,
    );

    const feeWallet = createWallet();
    const miner = createWallet();
    const dataDir = await tempDir();
    const feesDir = join(dataDir, "fee-wallets");
    await mkdir(feesDir, { recursive: true });
    await writeFile(
      join(feesDir, `${nativeKey}.json`),
      JSON.stringify({ ...feeWallet, version: 1, asset: nativeKey, kind: "native" }),
      { mode: 0o600 },
    );

    // Use a zero block reward so this test isolates the fee transfer. Start
    // below the live 21,000,000 cap.
    const startSupply = 20_000_000n * 100_000_000n;
    config.dataDir = dataDir;
    config.p2p.host = "127.0.0.1";
    config.p2p.port = 0;
    config.p2p.peers = [];
    config.rpc.host = "127.0.0.1";
    config.rpc.port = 0;
    config.rpc.mineEnabled = true;
    config.mining = { enabled: false, minerKey: miner.privateKey };
    config.genesis.blockReward = "0";
    config.genesis.allocations = [{ address: feeWallet.address, amount: startSupply.toString() }];
    config.genesis.coins = [];
    config.genesis.difficulty = 2;
    config.genesis.minDifficulty = 1;
    config.genesis.timestamp = Date.now() - 3_600_000;
    config.fees.dir = feesDir;
    config.fees.wallets = { [nativeKey]: feeWallet.address };

    const node = await startNode({
      config,
      mine: false,
      nodeId: "e3e3e3e3e3e3e3e3",
      log: silentLogger,
    });
    const base = `http://127.0.0.1:${node.ports.rpc}`;
    try {
      assert.equal(node.chain.stateView.totalSupply(), startSupply, `${symbol} starts below the live cap`);
      let results: Awaited<ReturnType<typeof burnAllFeeWallets>> | undefined;
      const burn = burnAllFeeWallets(config, {
        rpcUrl: base,
        waitTimeoutMs: 5_000,
        pollIntervalMs: 10,
      }).then((rows) => {
        results = rows;
        return rows;
      });

      // The monthly burn waits for confirmation, so mine once it is in the mempool.
      const deadline = Date.now() + 5_000;
      while (node.mempool.size === 0 && results === undefined && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      if (results !== undefined) {
        assert.fail(`${symbol} burn did not reach the mempool: ${JSON.stringify(results)}`);
      }
      assert.equal(node.mempool.size, 1, `${symbol} burn is in the mempool`);
      const mined = await fetch(`${base}/api/mine`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      assert.equal(mined.status, 200);
      assert.equal(((await mined.json()) as { mined: boolean }).mined, true);

      const rows = await burn;
      assert.deepEqual(
        rows.map((row) => [row.asset, row.ok, row.skipped]),
        [[nativeKey, true, undefined]],
      );
      const result = rows[0]!.result!;
      const minimumFee = 66_000_000n;
      const burned = startSupply - minimumFee;
      assert.equal(result.burnAddress, burnAddress, "the burn uses the configured burn address");
      assert.equal(result.amount, burned.toString());
      assert.equal(result.keyDeleted, true, "the key is deleted after confirmation");
      assert.equal(node.chain.stateView.balance(burnAddress), burned, "the burn address is credited");
      assert.equal(
        node.chain.stateView.balance(feeWallet.address),
        minimumFee,
        "the minimum fee stays in the fee wallet",
      );
      assert.equal(node.chain.stateView.balance(miner.address), 0n, "the block reward is zero in this burn test");
      assert.equal(node.chain.stateView.totalSupply(), startSupply, "the burn leaves total supply unchanged");
      assert.ok(
        node.chain.stateView.totalSupply() <= 21_000_000n * 100_000_000n,
        "supply stays within the 21,000,000 cap",
      );
      assert.equal((await listFeeWallets(config)).length, 0, "the burned fee-wallet key is removed");

      const account = await fetch(`${base}/api/account/${encodeURIComponent(burnAddress)}`);
      assert.equal(account.status, 200);
      assert.equal(
        ((await account.json()) as { balance: string }).balance,
        burned.toString(),
        "the node reports the credited burn balance",
      );

      // A later block still has zero block reward in this test, so total supply
      // stays unchanged after the burn.
      const nextMined = await fetch(`${base}/api/mine`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      assert.equal(nextMined.status, 200);
      assert.equal(((await nextMined.json()) as { mined: boolean }).mined, true);
      assert.equal(node.chain.height, 2);
      assert.equal(node.chain.stateView.totalSupply(), startSupply, "total supply stays unchanged after another block");
      assert.equal(node.chain.stateView.balance(burnAddress), burned, "the credited burn balance stays");
    } finally {
      await node.stop();
      await rm(dataDir, { recursive: true, force: true });
    }
  }
});

test("fee wallets are stored per asset and readable without exposing keys in summaries", async () => {
  const config = await testConfig();
  config.fees.dir = join(await tempDir(), "fee-wallets");

  const evm = await createFeeWallet(config, "usdc", {
    token: "0x00000000000000000000000000000000000000a1",
  });
  assert.equal(evm.kind, "evm");
  assert.equal(evm.token, "0x00000000000000000000000000000000000000a1");
  assert.equal((await readFeeWallet(config, "usdc")).token, evm.token);

  const nightowl = await createFeeWallet(config, "NIGHTOWL");
  assert.equal(nightowl.kind, "native");
  assert.equal(nightowl.token, undefined);
  await assert.rejects(
    () => createFeeWallet(config, "nightowl", { token: evm.token }),
    /NIGHTOWL fee wallets cannot use an ERC-20 token/,
  );

  const nightowlWallet = await readFeeWallet(config, "nightowl");
  assert.equal(nightowlWallet.address, nightowl.address);
  assert.ok(nightowlWallet.privateKey.length > 0);

  const listed = await listFeeWallets(config);
  assert.equal(listed.length, 2);
  assert.equal(listed.some((wallet) => wallet.asset === "nightowl"), true);
  assert.equal(listed.every((wallet) => !("privateKey" in wallet)), true);

  await assert.rejects(() => createFeeWallet(config, "btc"), /no BTC signer/);
});

test("an existing EVM fee wallet can record or replace its token", async () => {
  const config = await testConfig();
  config.fees.dir = join(await tempDir(), "fee-wallets");
  const created = await createFeeWallet(config, "USDC");
  const before = await readFeeWallet(config, "usdc");
  assert.equal(created.token, undefined);

  const first = await setFeeWalletToken(
    config,
    "USDC",
    "0x00000000000000000000000000000000000000a1",
  );
  assert.equal(first.asset, "usdc");
  assert.equal(first.token, "0x00000000000000000000000000000000000000a1");

  const recorded = await readFeeWallet(config, "usdc");
  assert.equal(recorded.token, first.token);
  assert.equal(recorded.privateKey, before.privateKey);
  assert.equal(recorded.address, created.address);

  await setFeeWalletToken(config, "usdc", "0x00000000000000000000000000000000000000b2");
  const replaced = await readFeeWallet(config, "usdc");
  assert.equal(replaced.token, "0x00000000000000000000000000000000000000b2");
  assert.equal(replaced.privateKey, before.privateKey);
  assert.equal(replaced.address, created.address);
});

test("setting a token refuses invalid contracts and non-EVM wallets", async () => {
  const config = await testConfig();
  config.fees.dir = join(await tempDir(), "fee-wallets");
  await createFeeWallet(config, "usdc");
  await createFeeWallet(config, "nightowl");

  await assert.rejects(
    () => setFeeWalletToken(config, "usdc", "0x1234"),
    /not an EVM address/,
  );
  assert.equal((await readFeeWallet(config, "usdc")).token, undefined);

  await assert.rejects(
    () => setFeeWalletToken(
      config,
      "nightowl",
      "0x00000000000000000000000000000000000000a1",
    ),
    /not an EVM wallet/,
  );
  await assert.rejects(
    () => setFeeWalletToken(
      config,
      "missing",
      "0x00000000000000000000000000000000000000a1",
    ),
    /cannot read fee wallet/,
  );
});

async function startEvmRpc(sent: string[]): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      const payload = JSON.parse(body) as
        | { id: number; method: string; params: unknown[] }
        | { id: number; method: string; params: unknown[] }[];
      const one = (call: { id: number; method: string; params: unknown[] }) => {
        const reply = (result: unknown) => ({ jsonrpc: "2.0", id: call.id, result });
        switch (call.method) {
          case "eth_chainId":
            return reply("0x1");
          case "eth_blockNumber":
            return reply("0x10");
          case "eth_getTransactionCount":
            return reply("0x0");
          case "eth_getBlockByNumber":
            return reply({
              number: "0x10",
              hash: `0x${"11".repeat(32)}`,
              parentHash: `0x${"33".repeat(32)}`,
              nonce: "0x0000000000000000",
              sha3Uncles: `0x${"44".repeat(32)}`,
              logsBloom: `0x${"00".repeat(256)}`,
              transactionsRoot: `0x${"55".repeat(32)}`,
              stateRoot: `0x${"66".repeat(32)}`,
              receiptsRoot: `0x${"77".repeat(32)}`,
              miner: "0x0000000000000000000000000000000000000000",
              difficulty: "0x0",
              totalDifficulty: "0x0",
              extraData: "0x",
              size: "0x0",
              gasLimit: "0x1c9c380",
              gasUsed: "0x0",
              timestamp: "0x64",
              baseFeePerGas: "0x3b9aca00",
              mixHash: `0x${"88".repeat(32)}`,
              transactions: [],
              uncles: [],
            });
          case "eth_maxPriorityFeePerGas":
            return reply("0x3b9aca00");
          case "eth_gasPrice":
            return reply("0x3b9aca00");
          case "eth_call":
            return reply(toBeHex(1_000_000n, 32));
          case "eth_estimateGas":
            return reply("0x5208");
          case "eth_sendRawTransaction": {
            const raw = String(call.params[0]);
            sent.push(raw);
            return reply(Transaction.from(raw).hash);
          }
          case "eth_getTransactionByHash": {
            const raw = sent.find((entry) => Transaction.from(entry).hash === call.params[0]);
            if (raw === undefined) return reply(null);
            const tx = Transaction.from(raw);
            const signature = tx.signature;
            return reply({
              hash: tx.hash,
              blockHash: `0x${"22".repeat(32)}`,
              blockNumber: "0x10",
              transactionIndex: "0x0",
              from: tx.from,
              to: tx.to,
              nonce: toBeHex(tx.nonce),
              gasLimit: toBeHex(tx.gasLimit),
              gasPrice: tx.gasPrice === null ? null : toBeHex(tx.gasPrice),
              maxFeePerGas: tx.maxFeePerGas === null ? null : toBeHex(tx.maxFeePerGas),
              maxPriorityFeePerGas:
                tx.maxPriorityFeePerGas === null ? null : toBeHex(tx.maxPriorityFeePerGas),
              value: toBeHex(tx.value),
              input: tx.data,
              type: tx.type === null ? null : toBeHex(tx.type),
              chainId: toBeHex(tx.chainId),
              v: "0x0",
              r: signature?.r ?? `0x${"00".repeat(32)}`,
              s: signature?.s ?? `0x${"00".repeat(32)}`,
            });
          }
          case "eth_getTransactionReceipt":
            return reply({
              transactionHash: call.params[0],
              blockHash: `0x${"22".repeat(32)}`,
              blockNumber: "0x10",
              transactionIndex: "0x0",
              status: "0x1",
              gasUsed: "0x5208",
              cumulativeGasUsed: "0x5208",
              logs: [],
              logsBloom: `0x${"00".repeat(256)}`,
            });
          default:
            return {
              jsonrpc: "2.0",
              id: call.id,
              error: { code: -32601, message: `unknown ${call.method}` },
            };
        }
      };
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(Array.isArray(payload) ? payload.map(one) : one(payload)));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("the test RPC did not bind a TCP port");
  }
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}
