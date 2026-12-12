import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Wallet } from "ethers";
import {
  bridgeDepositMemo,
  type BridgeService,
  type ReleaseAuthorization,
} from "../src/bridge.ts";
import { FileBridgeStore } from "../src/bridge-store.ts";
import {
  EvmBurnWatcher,
  LoveriverDepositWatcher,
  LoveriverRpcReleaser,
  type EvmBurnSource,
} from "../src/bridge-adapters.ts";
import { createWallet } from "../src/wallet.ts";

const DEPOSIT = "flVJQT4j2KRW64QheBs3EqBcvARE6YCnJESo";
const BRIDGE = `0x${"ab".repeat(20)}`;
const EVM_CHAIN = 8453n;
const DEPOSIT_TX = "a".repeat(64);
const MINT_TX = `0x${"cd".repeat(32)}`;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<T>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out: ${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function depositService(onDeposit: () => void): BridgeService {
  return {
    async handleDeposit() {
      onDeposit();
      return MINT_TX;
    },
  } as unknown as BridgeService;
}

function burnService(onBurn: () => void): BridgeService {
  return {
    async handleBurn() {
      onBurn();
      return `0x${"ef".repeat(32)}`;
    },
  } as unknown as BridgeService;
}

function depositTransaction(recipient: string) {
  return {
    hash: DEPOSIT_TX,
    tx: {
      to: DEPOSIT,
      amount: "1000",
      memo: bridgeDepositMemo(EVM_CHAIN, recipient),
    },
  };
}

function depositBlock(recipient: string) {
  return { height: 100, transactions: [depositTransaction(recipient)] };
}

function holdUntilAbort(init?: RequestInit): Promise<Response> {
  const signal = init?.signal;
  assert.ok(signal);
  return new Promise<Response>((_resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

test("the deposit watcher waits for the configured confirmations", async () => {
  const recipient = Wallet.createRandom().address;
  let height = 100;
  let handled = 0;
  const service = depositService(() => {
    handled += 1;
  });
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/api/status")) return json({ height });
    if (url.endsWith("/api/block/100")) return json(depositBlock(recipient));
    throw new Error(`unexpected request ${url}`);
  }) as typeof fetch;
  const watcher = new LoveriverDepositWatcher({
    baseUrl: "http://loveriver.test",
    depositAddress: DEPOSIT,
    service,
    fromHeight: 100,
    confirmations: 2,
    fetch: fetchImpl,
  });

  assert.equal(await watcher.pollOnce(), 0, "an unconfirmed deposit was handled");
  assert.equal(handled, 0);

  height = 101;
  assert.equal(await watcher.pollOnce(), 1, "a confirmed deposit was not handled");
  assert.equal(handled, 1);
});

test("the deposit watcher retries after a failed poll", async () => {
  const recipient = Wallet.createRandom().address;
  let statusCalls = 0;
  let errors = 0;
  let resolveHandled!: () => void;
  const handled = new Promise<void>((resolve) => {
    resolveHandled = resolve;
  });
  const service = depositService(resolveHandled);
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/api/status")) {
      statusCalls += 1;
      if (statusCalls === 1) throw new Error("temporary API failure");
      return json({ height: 100 });
    }
    if (url.endsWith("/api/block/100")) return json(depositBlock(recipient));
    throw new Error(`unexpected request ${url}`);
  }) as typeof fetch;
  const watcher = new LoveriverDepositWatcher({
    baseUrl: "http://loveriver.test",
    depositAddress: DEPOSIT,
    service,
    fromHeight: 100,
    confirmations: 1,
    intervalMs: 5,
    fetch: fetchImpl,
    onError: () => {
      errors += 1;
    },
  });

  try {
    watcher.start();
    await withTimeout(handled, 1_000, "deposit retry");
    assert.equal(errors, 1, "the first poll error was not reported");
    assert.equal(statusCalls, 2, "the watcher did not retry the status request");
  } finally {
    watcher.stop();
  }
});

test("the deposit watcher aborts a stalled request after its timeout", { timeout: 1_000 }, async () => {
  const watcher = new LoveriverDepositWatcher({
    baseUrl: "http://loveriver.test",
    depositAddress: DEPOSIT,
    service: depositService(() => {}),
    timeoutMs: 20,
    fetch: ((_input, init) => holdUntilAbort(init)) as typeof fetch,
  });

  await assert.rejects(watcher.pollOnce(), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "bridge_timeout");
    assert.match((error as Error).message, /did not answer within 20 ms/);
    return true;
  });
});

test("the release sender aborts a stalled transaction after its timeout", { timeout: 1_000 }, async () => {
  const custody = createWallet("custody");
  const releaser = new LoveriverRpcReleaser({
    baseUrl: "http://loveriver.test",
    privateKey: custody.privateKey,
    depositAddress: custody.address,
    timeoutMs: 20,
    fetch: (async (input, init) => {
      if (String(input).endsWith(`/api/account/${encodeURIComponent(custody.address)}`)) {
        return json({ nonce: 0 });
      }
      return holdUntilAbort(init);
    }) as typeof fetch,
  });
  const auth: ReleaseAuthorization = {
    chainId: EVM_CHAIN,
    bridge: BRIDGE,
    loveriverChainId: "loveriver-entangle-1",
    depositAddress: custody.address,
    recipient: "flVF4Uyud5CAudsoi6R5j14QTkshqFrn8BBt",
    amount8: 1_000n,
    burnTxHash: `0x${"ab".repeat(32)}`,
    logIndex: 0,
  };

  await assert.rejects(releaser.release(auth, []), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "bridge_timeout");
    assert.match((error as Error).message, /did not answer within 20 ms/);
    return true;
  });
});

test("the deposit watcher scans more than 50 deposits and resumes from the cursor", async () => {
  const temp = mkdtempSync(join(tmpdir(), "nightowl-deposit-cursor-"));
  const cursorPath = join(temp, "cursor.json");
  const recipient = Wallet.createRandom().address;
  const deposits = Array.from({ length: 60 }, (_, index) => ({
    ...depositTransaction(recipient),
    hash: index.toString(16).padStart(64, "0"),
  }));
  let blockCalls = 0;
  let handled = 0;
  const service = depositService(() => {
    handled += 1;
  });
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/api/status")) return json({ height: 100 });
    if (url.endsWith("/api/block/100")) {
      blockCalls += 1;
      return json({ height: 100, transactions: deposits });
    }
    throw new Error(`unexpected request ${url}`);
  }) as typeof fetch;
  const watcher = new LoveriverDepositWatcher({
    baseUrl: "http://loveriver.test",
    depositAddress: DEPOSIT,
    service,
    fromHeight: 100,
    cursorPath,
    fetch: fetchImpl,
  });

  try {
    assert.equal(await watcher.pollOnce(), 60, "not every deposit in the block was handled");
    assert.equal(handled, 60);
    assert.equal(await watcher.pollOnce(), 0, "an already scanned block was read again");
    assert.equal(blockCalls, 1);

    let handledAfterRestart = 0;
    const restarted = new LoveriverDepositWatcher({
      baseUrl: "http://loveriver.test",
      depositAddress: DEPOSIT,
      service: depositService(() => {
        handledAfterRestart += 1;
      }),
      cursorPath,
      fetch: fetchImpl,
    });
    assert.equal(await restarted.pollOnce(), 0, "a restarted watcher rescanned the block");
    assert.equal(handledAfterRestart, 0);
    assert.equal(blockCalls, 1);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("the EVM burn watcher waits for its default confirmations", async () => {
  let latest = 10;
  let handled = 0;
  const service = burnService(() => {
    handled += 1;
  });
  const source: EvmBurnSource = {
    async latestBlock() {
      return latest;
    },
    async burnLogs() {
      return [{
        blockNumber: 10,
        transactionHash: `0x${"12".repeat(32)}`,
        logIndex: 2,
        amount8: 1_000n,
        recipient: "flVF4Uyud5CAudsoi6R5j14QTkshqFrn8BBt",
      }];
    },
  };
  const watcher = new EvmBurnWatcher({
    chainId: EVM_CHAIN,
    bridge: BRIDGE,
    source,
    service,
  });

  assert.equal(await watcher.pollOnce(), 0, "an unconfirmed burn was handled");
  assert.equal(handled, 0);

  latest = 11;
  assert.equal(await watcher.pollOnce(), 1, "a confirmed burn was not handled");
  assert.equal(handled, 1);
  assert.equal(await watcher.pollOnce(), 0, "the same burn was handled twice");
});

test("the EVM burn watcher retries after a failed poll", async () => {
  let latestCalls = 0;
  let errors = 0;
  let resolveHandled!: () => void;
  const handled = new Promise<void>((resolve) => {
    resolveHandled = resolve;
  });
  const service = burnService(resolveHandled);
  const source: EvmBurnSource = {
    async latestBlock() {
      latestCalls += 1;
      if (latestCalls === 1) throw new Error("temporary RPC failure");
      return 10;
    },
    async burnLogs() {
      return [{
        blockNumber: 10,
        transactionHash: `0x${"34".repeat(32)}`,
        logIndex: 0,
        amount8: 1_000n,
        recipient: "flVF4Uyud5CAudsoi6R5j14QTkshqFrn8BBt",
      }];
    },
  };
  const watcher = new EvmBurnWatcher({
    chainId: EVM_CHAIN,
    bridge: BRIDGE,
    source,
    service,
    confirmations: 0,
    intervalMs: 5,
    onError: () => {
      errors += 1;
    },
  });

  try {
    watcher.start();
    await withTimeout(handled, 1_000, "EVM retry");
    assert.equal(errors, 1, "the first poll error was not reported");
    assert.equal(latestCalls, 2, "the watcher did not retry the block request");
  } finally {
    watcher.stop();
  }
});

test("FileBridgeStore keeps a claim after a restart", () => {
  const temp = mkdtempSync(join(tmpdir(), "nightowl-bridge-store-"));
  const path = join(temp, "store.json");
  const key = `mint:${EVM_CHAIN}:${DEPOSIT_TX}`;
  try {
    const first = new FileBridgeStore(path);
    assert.equal(first.reserve(key), true);
    assert.equal(first.reserve(key), false);

    const restarted = new FileBridgeStore(path);
    assert.equal(restarted.reserve(key), false, "a restarted store forgot the claim");
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("FileBridgeStore recovers from a stale lock left by a crashed process", () => {
  const temp = mkdtempSync(join(tmpdir(), "nightowl-bridge-stale-lock-"));
  const path = join(temp, "store.json");
  const lockPath = `${path}.lock`;
  const key = `mint:${EVM_CHAIN}:${DEPOSIT_TX}`;
  const crashed = spawnSync(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
  try {
    assert.ok(crashed.pid, "could not create a dead PID for the stale lock");
    writeFileSync(lockPath, `${crashed.pid}\n`);

    const store = new FileBridgeStore(path);
    assert.equal(store.reserve(key), true, "the stale lock was not recovered");
    assert.equal(existsSync(lockPath), false, "the stale lock was left behind");
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
