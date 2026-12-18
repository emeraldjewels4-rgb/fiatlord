/**
 * End-to-end bridge test.
 *
 * It starts a local Loveriver node and a local Ganache EVM chain, deploys the
 * real NightOwlBridge contract, then runs the watcher and adapters in both
 * directions:
 *
 *   Loveriver deposit -> watcher -> EVM mint
 *   EVM burn -> watcher -> Loveriver release
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BrowserProvider, ContractFactory, Wallet, getAddress } from "ethers";
import { startNode } from "../src/node.ts";
import { defaultConfig } from "../src/config.ts";
import { createWallet } from "../src/wallet.ts";
import { createTransaction } from "../src/tx.ts";
import {
  BridgeService,
  MemoryBridgeStore,
  bridgeDepositMemo,
  signDigest,
} from "../src/bridge.ts";
import { FileBridgeStore } from "../src/bridge-store.ts";
import {
  EvmBurnWatcher,
  JsonRpcEvmBridge,
  LoveriverDepositWatcher,
  LoveriverRpcReleaser,
} from "../src/bridge-adapters.ts";

const require = createRequire(import.meta.url);
const ganache = require("ganache");
const solc = require("solc");

const CONTRACT_PATH = fileURLToPath(new URL("../../contracts/NightOwlBridge.sol", import.meta.url));
const UNIT_SCALE = 10n ** 10n;
const FEE8 = 100_000n;
const AMOUNT8 = 1_500_000_000n; // 15 NIGHTOWL

function compileBridge(): { abi: any[]; bytecode: string } {
  const input = {
    language: "Solidity",
    sources: { "NightOwlBridge.sol": { content: readFileSync(CONTRACT_PATH, "utf8") } },
    settings: {
      optimizer: { enabled: false, runs: 200 },
      outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } },
    },
  };
  const output = JSON.parse(solc.compile(JSON.stringify(input))) as {
    errors?: { severity: string; formattedMessage: string }[];
    contracts: Record<string, Record<string, { abi: unknown[]; evm: { bytecode: { object: string } } }>>;
  };
  const errors = (output.errors ?? []).filter((error) => error.severity === "error");
  if (errors.length > 0) throw new Error(errors.map((error) => error.formattedMessage).join("\n"));
  const contract = output.contracts["NightOwlBridge.sol"]!.NightOwlBridge!;
  return { abi: contract.abi, bytecode: `0x${contract.evm.bytecode.object}` };
}

async function getJson<T>(url: string): Promise<T> {
  const response = await fetch(url);
  const body = (await response.json()) as T & { error?: string };
  if (!response.ok) throw new Error(body.error ?? `GET ${url} failed with ${response.status}`);
  return body;
}

async function postJson<T>(url: string, body: unknown): Promise<T> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const result = (await response.json()) as T & { error?: string };
  if (!response.ok) throw new Error(result.error ?? `POST ${url} failed with ${response.status}`);
  return result;
}

test("bridge ends with a deposit mint and a burn release", { timeout: 120_000 }, async () => {
  const temp = mkdtempSync(join(tmpdir(), "nightowl-bridge-e2e-"));
  let node: Awaited<ReturnType<typeof startNode>> | null = null;
  let rawEvmProvider: { disconnect?: () => Promise<void> } | null = null;

  try {
    const { abi, bytecode } = compileBridge();
    rawEvmProvider = ganache.provider({
      logging: { quiet: true },
      wallet: { deterministic: true },
    });
    const provider = new BrowserProvider(rawEvmProvider as never);
    const initial = (rawEvmProvider as unknown as { getInitialAccounts(): Record<string, { secretKey: string }> })
      .getInitialAccounts();
    const accounts = Object.entries(initial).map(([address, account]) => ({
      address: getAddress(address),
      key: account.secretKey,
    }));
    const owner = new Wallet(accounts[0]!.key, provider);
    const validatorWallets = accounts
      .slice(1, 4)
      .map((account) => new Wallet(account.key, provider))
      .sort((a, b) => (BigInt(a.address) < BigInt(b.address) ? -1 : 1));
    const validators = validatorWallets.map((wallet) => wallet.address);
    const evmRecipient = new Wallet(accounts[4]!.key, provider);
    const factory = new ContractFactory(abi, bytecode, owner);
    const bridge = await factory.deploy(owner.address, validators, 2);
    await bridge.waitForDeployment();
    const bridgeAddress = await bridge.getAddress();
    const evmChainId = (await provider.getNetwork()).chainId;

    const depositor = createWallet("depositor");
    const custody = createWallet("custody");
    const releaseRecipient = createWallet("release-recipient");
    const miner = createWallet("miner");
    const minerPath = join(temp, "miner.json");
    writeFileSync(minerPath, JSON.stringify(miner));

    const config = defaultConfig();
    config.chainId = "bridge-e2e";
    config.dataDir = join(temp, "loveriver");
    config.genesis.timestamp = Date.now() - 60_000;
    config.genesis.difficulty = 1;
    config.genesis.minDifficulty = 1;
    config.genesis.maxSupply = undefined;
    config.genesis.allocations = [
      { address: depositor.address, amount: "1000000000000" },
      { address: custody.address, amount: "1000000000000" },
    ];
    config.p2p.host = "127.0.0.1";
    config.p2p.port = 0;
    config.rpc.host = "127.0.0.1";
    config.rpc.port = 0;
    config.rpc.mineEnabled = true;
    config.mining.enabled = false;
    config.mining.minerKey = null;

    node = await startNode({ config, mine: false, minerKey: minerPath });
    const baseUrl = `http://127.0.0.1:${node.ports.rpc}`;

    const storePath = join(temp, "bridge-store.json");
    const store = new FileBridgeStore(storePath);
    const evmBridge = new JsonRpcEvmBridge({
      provider,
      signer: owner,
      bridge: bridgeAddress,
      waitForReceipt: true,
    });
    const releaseService = new LoveriverRpcReleaser({
      baseUrl,
      privateKey: custody.privateKey,
      depositAddress: custody.address,
      fee8: FEE8,
    });
    const service = new BridgeService({
      loveriverChainId: config.chainId,
      depositAddress: custody.address,
      chains: { [evmChainId.toString()]: { bridge: bridgeAddress } },
      validators,
      threshold: 2,
      signer: {
        async sign(digest) {
          return signDigest(digest, validatorWallets.slice(0, 2));
        },
      },
      store,
      evm: evmBridge,
      loveriver: releaseService,
    });

    const contractConfig = await evmBridge.readConfig(evmChainId, bridgeAddress);
    assert.deepEqual(
      contractConfig.validators.map((validator) => getAddress(validator)),
      validators,
    );
    assert.equal(BigInt(contractConfig.threshold), 2n);

    const depositTx = createTransaction(
      {
        to: custody.address,
        amount: AMOUNT8,
        fee: FEE8,
        nonce: 0,
        memo: bridgeDepositMemo(evmChainId, evmRecipient.address),
      },
      depositor.privateKey,
    );
    const mismatchedService = new BridgeService({
      loveriverChainId: config.chainId,
      depositAddress: custody.address,
      chains: { [evmChainId.toString()]: { bridge: bridgeAddress } },
      validators: validators.slice(0, 2),
      threshold: 2,
      signer: {
        async sign(digest) {
          return signDigest(digest, validatorWallets.slice(0, 2));
        },
      },
      store: new MemoryBridgeStore(),
      evm: evmBridge,
      loveriver: releaseService,
    });
    await assert.rejects(
      () =>
        mismatchedService.handleDeposit({
          txHash: `0x${"aa".repeat(32)}`,
          to: custody.address,
          amount8: AMOUNT8,
          memo: bridgeDepositMemo(evmChainId, evmRecipient.address),
        }),
      /validators .* do not match the deployed contract/,
    );
    assert.equal(await evmBridge.balanceOf(evmRecipient.address), 0n);

    const accepted = await postJson<{ accepted: boolean; hash: string }>(`${baseUrl}/api/tx`, depositTx);
    assert.equal(accepted.accepted, true);
    await postJson(`${baseUrl}/api/mine`, {});

    const depositWatcher = new LoveriverDepositWatcher({
      baseUrl,
      depositAddress: custody.address,
      service,
      fromHeight: 1,
      confirmations: 1,
    });
    assert.equal(await depositWatcher.pollOnce(), 1, "deposit was not processed");
    assert.equal(await evmBridge.balanceOf(evmRecipient.address), AMOUNT8 * UNIT_SCALE);
    assert.equal(await depositWatcher.pollOnce(), 0, "deposit was processed twice");
    const durableStore = new FileBridgeStore(storePath);
    assert.equal(
      durableStore.reserve(`mint:${evmChainId}:${accepted.hash.startsWith("0x") ? accepted.hash : `0x${accepted.hash}`}`),
      false,
      "the replay claim was not durable",
    );
    console.log("deposit passed: Loveriver deposit minted wrapped NIGHTOWL on EVM");

    const holderBridge = new JsonRpcEvmBridge({
      provider,
      signer: evmRecipient,
      bridge: bridgeAddress,
      waitForReceipt: true,
    });
    const burnTx = await holderBridge.burn(AMOUNT8, releaseRecipient.address);
    assert.match(burnTx, /^0x[0-9a-f]{64}$/);
    // Mine one more EVM block so the burn has the watcher's default one confirmation.
    await provider.send("evm_mine", []);
    const burnWatcher = new EvmBurnWatcher({
      chainId: evmChainId,
      bridge: bridgeAddress,
      provider,
      service,
      fromBlock: 0,
    });
    assert.equal(await burnWatcher.pollOnce(), 1, "burn was not released");
    await postJson(`${baseUrl}/api/mine`, {});

    const account = await getJson<{ balance: string }>(
      `${baseUrl}/api/account/${encodeURIComponent(releaseRecipient.address)}`,
    );
    assert.equal(BigInt(account.balance), AMOUNT8, "release did not reach Loveriver");
    assert.equal(await evmBridge.balanceOf(evmRecipient.address), 0n);
    console.log("withdrawal passed: EVM burn released native NIGHTOWL on Loveriver");
  } finally {
    await node?.stop();
    await rawEvmProvider?.disconnect?.().catch(() => undefined);
    rmSync(temp, { recursive: true, force: true });
  }
});
