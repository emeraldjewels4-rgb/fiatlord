import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Wallet } from "ethers";
import { generateKeyPair } from "../src/crypto.ts";
import { chainAddressOfEthAddress } from "../src/evm-address.ts";
import { EVM_CHAIN_ID, decodeEvmTransaction } from "../src/evm-tx.ts";
import { startNode } from "../src/node.ts";
import { createWallet } from "../src/wallet.ts";
import { silentLogger, testConfig } from "./helpers.ts";
import { stubNode, type Broadcast } from "./stub-node.ts";

const execFileAsync = promisify(execFile);
const CHAIN_DIR = fileURLToPath(new URL("..", import.meta.url));
const TO = "0x1111111111111111111111111111111111111111";

interface IndexFixture {
  indexPath: string;
  nightowl: ReturnType<typeof createWallet>;
  evm: { address: string; privateKey: string };
  secrets: string[];
}

async function makeIndex(t: test.TestContext): Promise<IndexFixture> {
  const dir = await mkdtemp(join(tmpdir(), "drughub-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const nightowl = createWallet("operator-01");
  const evm = Wallet.createRandom();
  const nightowlFile = join(dir, "operator-01.nightowl.json");
  const evmFile = join(dir, "operator-01.evm.json");
  await writeFile(nightowlFile, JSON.stringify(nightowl), { mode: 0o600 });
  await writeFile(
    evmFile,
    JSON.stringify({
      label: "operator-01",
      version: 1,
      address: evm.address,
      privateKey: evm.privateKey,
      createdAt: new Date().toISOString(),
    }),
    { mode: 0o600 },
  );
  const indexPath = join(dir, "index.csv");
  await writeFile(
    indexPath,
    [
      "role,label,nightowl_address,nightowl_file,evm_address,evm_file,evm_chain_address,amount_nightowl",
      [
        "operators",
        "operator-01",
        nightowl.address,
        nightowlFile,
        evm.address,
        evmFile,
        chainAddressOfEthAddress(evm.address),
        "100",
      ].join(","),
    ].join("\n") + "\n",
  );
  return { indexPath, nightowl, evm, secrets: [nightowl.privateKey, evm.privateKey] };
}

async function stubEvmRpc(): Promise<{
  base: string;
  methods: string[];
  raw: () => string | undefined;
  close: () => Promise<void>;
}> {
  const methods: string[] = [];
  let raw: string | undefined;
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => {
      body += chunk.toString("utf8");
    });
    request.on("end", () => {
      const call = JSON.parse(body) as { id: number; method: string; params: unknown[] };
      methods.push(call.method);
      let result: unknown;
      if (call.method === "eth_chainId") result = `0x${EVM_CHAIN_ID.toString(16)}`;
      else if (call.method === "eth_getTransactionCount") result = "0x0";
      else if (call.method === "eth_gasPrice") result = "0x1d1a94a2000";
      else if (call.method === "eth_sendRawTransaction") {
        raw = String(call.params[0]);
        result = `0x${"cd".repeat(32)}`;
      } else {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: call.id,
            error: { code: -32601, message: `unsupported ${call.method}` },
          }),
        );
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: call.id, result }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    base: `http://127.0.0.1:${port}`,
    methods,
    raw: () => raw,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test("drughub send sends a NIGHTOWL transfer by label without printing keys", async (t) => {
  const index = await makeIndex(t);
  const broadcast: Broadcast[] = [];
  const node = await stubNode(100, broadcast);
  t.after(() => node.close());
  const recipient = createWallet("recipient").address;

  const { stdout } = await execFileAsync(
    process.execPath,
    [
      "src/cli.ts",
      "drughub",
      "send",
      "operator-01",
      "--to",
      recipient,
      "--amount",
      "1",
      "--index",
      index.indexPath,
      "--rpc",
      node.base,
    ],
    { cwd: CHAIN_DIR },
  );

  assert.equal(broadcast.length, 1);
  const tx = broadcast[0]! as Broadcast & { from?: string };
  assert.equal(tx.from, index.nightowl.address);
  assert.equal(tx.to, recipient);
  assert.equal(tx.amount, "100000000");
  assert.equal(tx.fee, "100000", "before the fork the default send fee is 0.001 NIGHTOWL");
  assert.match(stdout, /asset\s+nightowl/);
  assert.match(stdout, new RegExp(`from\\s+${index.nightowl.address}`));
  assert.match(stdout, /amount\s+1 NIGHTOWL/);
  assert.match(stdout, /tx\s+[0-9a-f]{64}/);
  for (const secret of index.secrets) {
    assert.equal(stdout.includes(secret), false, "CLI output must not include a key");
  }
});

test("drughub send --asset evm sends by label without printing keys", async (t) => {
  const index = await makeIndex(t);
  const rpc = await stubEvmRpc();
  t.after(() => rpc.close());

  const { stdout } = await execFileAsync(
    process.execPath,
    [
      "src/cli.ts",
      "drughub",
      "send",
      "operator-01",
      "--asset",
      "evm",
      "--to",
      TO,
      "--amount",
      "1",
      "--index",
      index.indexPath,
      "--evm-rpc",
      rpc.base,
    ],
    { cwd: CHAIN_DIR },
  );

  assert.deepEqual(rpc.methods, [
    "eth_chainId",
    "eth_getTransactionCount",
    "eth_gasPrice",
    "eth_sendRawTransaction",
  ]);
  const raw = rpc.raw();
  assert.ok(raw);
  const decoded = decodeEvmTransaction(raw, EVM_CHAIN_ID);
  assert.equal(decoded.from, index.evm.address.toLowerCase());
  assert.equal(decoded.to.toLowerCase(), TO);
  assert.equal(decoded.value, 10n ** 18n, "1 NIGHTOWL becomes 10^18 wei");
  assert.match(stdout, /asset\s+evm/);
  assert.match(stdout, new RegExp(`from\\s+${index.evm.address}`));
  assert.match(stdout, /value\s+1 NIGHTOWL \(1000000000000000000 wei\)/);
  assert.match(stdout, /tx\s+0x[0-9a-f]{64}/);
  for (const secret of index.secrets) {
    assert.equal(stdout.includes(secret), false, "CLI output must not include a key");
  }
});

test("drughub balance prints one wallet's NIGHTOWL and EVM chain address balance", async (t) => {
  const index = await makeIndex(t);
  const miner = generateKeyPair();
  const config = await testConfig({ mining: { enabled: false, minerKey: miner.privateKey } });
  const node = await startNode({ config, mine: false, log: silentLogger });
  t.after(() => node.stop());

  const evmChainAddress = chainAddressOfEthAddress(index.evm.address);
  node.chain.stateView.credit(index.nightowl.address, 1_000_000_000n);
  node.chain.stateView.credit(evmChainAddress, 200_000_000n);

  const { stdout } = await execFileAsync(
    process.execPath,
    [
      "src/cli.ts",
      "drughub",
      "balance",
      "operator-01",
      "--index",
      index.indexPath,
      "--rpc",
      `http://127.0.0.1:${node.ports.rpc}`,
    ],
    { cwd: CHAIN_DIR },
  );

  assert.deepEqual(JSON.parse(stdout), {
    label: "operator-01",
    role: "operators",
    nightowlAddress: index.nightowl.address,
    nightowlBalance: "1000000000",
    evmChainAddress,
    evmChainBalance: "200000000",
  });
  for (const secret of index.secrets) {
    assert.equal(stdout.includes(secret), false, "CLI output must not include a key");
  }
});

test("drughub balances prints every indexed wallet and EVM chain address balance", async (t) => {
  const index = await makeIndex(t);
  const miner = generateKeyPair();
  const config = await testConfig({ mining: { enabled: false, minerKey: miner.privateKey } });
  const node = await startNode({ config, mine: false, log: silentLogger });
  t.after(() => node.stop());

  const evmChainAddress = chainAddressOfEthAddress(index.evm.address);
  node.chain.stateView.credit(index.nightowl.address, 1_000_000_000n);
  node.chain.stateView.credit(evmChainAddress, 200_000_000n);

  const { stdout } = await execFileAsync(
    process.execPath,
    [
      "src/cli.ts",
      "drughub",
      "balances",
      "--index",
      index.indexPath,
      "--rpc",
      `http://127.0.0.1:${node.ports.rpc}`,
    ],
    { cwd: CHAIN_DIR },
  );

  const rows = JSON.parse(stdout) as Array<Record<string, unknown>>;
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.label, "operator-01");
  assert.equal(rows[0]!.nightowlAddress, index.nightowl.address);
  assert.equal(rows[0]!.nightowlBalance, "1000000000");
  assert.equal(rows[0]!.evmChainAddress, evmChainAddress);
  assert.equal(rows[0]!.evmChainBalance, "200000000");
  for (const secret of index.secrets) {
    assert.equal(stdout.includes(secret), false, "CLI output must not include a key");
  }
});

test("drughub balances --check reports matching balances", async (t) => {
  const index = await makeIndex(t);
  const miner = generateKeyPair();
  const config = await testConfig({ mining: { enabled: false, minerKey: miner.privateKey } });
  const node = await startNode({ config, mine: false, log: silentLogger });
  t.after(() => node.stop());

  const evmChainAddress = chainAddressOfEthAddress(index.evm.address);
  node.chain.stateView.credit(index.nightowl.address, 10_000_000_000n);
  node.chain.stateView.credit(evmChainAddress, 10_000_000_000n);

  const { stdout } = await execFileAsync(
    process.execPath,
    [
      "src/cli.ts",
      "drughub",
      "balances",
      "--check",
      "--index",
      index.indexPath,
      "--rpc",
      `http://127.0.0.1:${node.ports.rpc}`,
    ],
    { cwd: CHAIN_DIR },
  );

  assert.deepEqual(JSON.parse(stdout), { checked: 1, skipped: 0, mismatches: [] });
  for (const secret of index.secrets) {
    assert.equal(stdout.includes(secret), false, "CLI output must not include a key");
  }
});

test("drughub balances --check reports mismatches and exits 1", async (t) => {
  const index = await makeIndex(t);
  const miner = generateKeyPair();
  const config = await testConfig({ mining: { enabled: false, minerKey: miner.privateKey } });
  const node = await startNode({ config, mine: false, log: silentLogger });
  t.after(() => node.stop());

  const evmChainAddress = chainAddressOfEthAddress(index.evm.address);
  node.chain.stateView.credit(index.nightowl.address, 1_000_000_000n);
  node.chain.stateView.credit(evmChainAddress, 200_000_000n);

  await assert.rejects(
    execFileAsync(
      process.execPath,
      [
        "src/cli.ts",
        "drughub",
        "balances",
        "--check",
        "--index",
        index.indexPath,
        "--rpc",
        `http://127.0.0.1:${node.ports.rpc}`,
      ],
      { cwd: CHAIN_DIR },
    ),
    (error: Error & { code?: number; stdout?: string; stderr?: string }) => {
      assert.equal(error.code, 1);
      const report = JSON.parse(error.stdout ?? "") as {
        checked: number;
        skipped: number;
        mismatches: Array<Record<string, unknown>>;
      };
      assert.equal(report.checked, 1);
      assert.equal(report.skipped, 0);
      assert.deepEqual(report.mismatches, [
        {
          label: "operator-01",
          role: "operators",
          addressType: "nightowl",
          address: index.nightowl.address,
          expected: "100",
          actual: "10",
          expectedUnits: "10000000000",
          actualUnits: "1000000000",
        },
        {
          label: "operator-01",
          role: "operators",
          addressType: "evmChain",
          address: evmChainAddress,
          expected: "100",
          actual: "2",
          expectedUnits: "10000000000",
          actualUnits: "200000000",
        },
      ]);
      for (const secret of index.secrets) {
        assert.equal((error.stdout ?? "").includes(secret), false, "CLI output must not include a key");
        assert.equal((error.stderr ?? "").includes(secret), false, "errors must not include a key");
      }
      return true;
    },
  );
});

test("drughub send refuses an unknown label without printing keys", async (t) => {
  const index = await makeIndex(t);
  await assert.rejects(
    execFileAsync(
      process.execPath,
      [
        "src/cli.ts",
        "drughub",
        "send",
        "nobody",
        "--to",
        "flVH14y7F8xLjMapVez3iFRwtuTT2cthQA3m",
        "--amount",
        "1",
        "--index",
        index.indexPath,
        "--rpc",
        "http://127.0.0.1:1",
      ],
      { cwd: CHAIN_DIR },
    ),
    (error: Error & { stderr?: string }) => {
      assert.match(error.stderr ?? "", /unknown Drughub wallet label/);
      for (const secret of index.secrets) {
        assert.equal((error.stderr ?? "").includes(secret), false, "errors must not include a key");
      }
      return true;
    },
  );
});
