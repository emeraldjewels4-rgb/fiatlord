import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { Wallet } from "ethers";
import { generateKeyPair } from "../src/crypto.ts";
import { loadDrughubSigner } from "../src/drughub-signer.ts";
import { ChainError } from "../src/errors.ts";
import { chainAddressOfEthAddress } from "../src/evm-address.ts";
import { EVM_CHAIN_ID, decodeEvmTransaction, setEvmForkHeightForTests } from "../src/evm-tx.ts";
import { setNightowlForkHeightForTests } from "../src/nightowl-fork.ts";
import { startNode } from "../src/node.ts";
import { verifyTransaction } from "../src/tx.ts";
import { createWallet } from "../src/wallet.ts";
import { silentLogger, testConfig, waitFor } from "./helpers.ts";

const TO = "0x1111111111111111111111111111111111111111";

interface FixtureRow {
  label: string;
  nightowlAddress: string;
  evmAddress: string;
  evmChainAddress: string;
}

async function writeKey(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

function csvCell(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

async function makeFixture(
  roles: ReadonlyArray<{ role: string; label: string }>,
): Promise<{ dir: string; indexPath: string; rows: FixtureRow[]; secrets: string[] }> {
  const dir = await mkdtemp(join(tmpdir(), "drughub-signer-"));
  const rows: FixtureRow[] = [];
  const secrets: string[] = [];
  const lines = [
    "role,label,nightowl_address,nightowl_file,evm_address,evm_file,evm_chain_address,amount_nightowl",
  ];

  for (const { role, label } of roles) {
    const nightowl = createWallet(label);
    const evm = Wallet.createRandom();
    const nightowlFile = `wallets/${label}.nightowl.json`;
    const evmFile = `wallets/${label}.evm.json`;
    await writeKey(join(dir, nightowlFile), nightowl);
    await writeKey(join(dir, evmFile), {
      label,
      version: 1,
      address: evm.address,
      privateKey: evm.privateKey,
      createdAt: new Date().toISOString(),
    });
    secrets.push(nightowl.privateKey, evm.privateKey);
    const evmChainAddress = chainAddressOfEthAddress(evm.address);
    rows.push({
      label,
      nightowlAddress: nightowl.address,
      evmAddress: evm.address,
      evmChainAddress,
    });
    lines.push(
      [
        role,
        label,
        nightowl.address,
        nightowlFile,
        evm.address,
        evmFile,
        evmChainAddress,
        role === "faucet" ? "" : "100",
      ]
        .map(csvCell)
        .join(","),
    );
  }

  const indexPath = join(dir, "index.csv");
  await writeFile(indexPath, `${lines.join("\n")}\n`);
  return { dir, indexPath, rows, secrets };
}

test("loads Drughub wallets from index.csv and signs by label without exposing keys", async (t) => {
  const fixture = await makeFixture([
    { role: "operators", label: "operator-01" },
    { role: "admins", label: "admin-01" },
    { role: "users", label: "user-00001" },
    { role: "faucet", label: "faucet" },
  ]);
  t.after(() => rm(fixture.dir, { recursive: true, force: true }));

  const signer = loadDrughubSigner({ indexPath: fixture.indexPath, baseDir: fixture.dir });
  assert.equal(signer.size, 4);
  assert.deepEqual(
    signer.list().map((wallet) => wallet.label),
    ["operator-01", "admin-01", "user-00001", "faucet"],
  );
  const info = signer.get("operator-01");
  assert.equal(info.role, "operators");
  assert.equal(info.nightowlAddress, fixture.rows[0]!.nightowlAddress);
  assert.equal(info.evmAddress, fixture.rows[0]!.evmAddress);
  assert.equal(info.evmChainAddress, fixture.rows[0]!.evmChainAddress);
  assert.equal(info.amountNightowl, "100");
  assert.equal(signer.get("faucet").amountNightowl, null);

  const publicJson = JSON.stringify(signer.list());
  for (const secret of fixture.secrets) {
    assert.equal(publicJson.includes(secret), false, "public metadata must not include a key");
  }

  const recipient = createWallet("recipient");
  const tx = signer.signNightowl("operator-01", {
    to: recipient.address,
    amount: 100_000_000n,
    fee: 1_000_000n,
    nonce: 0,
  });
  assert.equal(tx.from, fixture.rows[0]!.nightowlAddress);
  assert.equal(verifyTransaction(tx), true);
  assert.equal(JSON.stringify(tx).includes(fixture.secrets[0]!), false);

  const raw = signer.signEvm("admin-01", { to: TO, value: 10n ** 18n, nonce: 0 });
  const decoded = decodeEvmTransaction(raw, EVM_CHAIN_ID);
  assert.equal(decoded.from, fixture.rows[1]!.evmAddress.toLowerCase());
  assert.equal(decoded.value, 10n ** 18n);

  assert.throws(
    () => signer.get("missing"),
    (error: unknown) => error instanceof ChainError && error.code === "wallet_not_found",
  );
});

test("rejects index rows whose keys do not match their addresses, without showing keys", async (t) => {
  const fixture = await makeFixture([{ role: "operators", label: "operator-01" }]);
  t.after(() => rm(fixture.dir, { recursive: true, force: true }));
  const original = await readFile(fixture.indexPath, "utf8");
  const row = fixture.rows[0]!;

  async function expectInvalid(csv: string, code: string): Promise<void> {
    await writeFile(fixture.indexPath, csv);
    assert.throws(
      () => {
        const signer = loadDrughubSigner({ indexPath: fixture.indexPath, baseDir: fixture.dir });
        const recipient = createWallet("recipient");
        signer.signNightowl("operator-01", {
          to: recipient.address,
          amount: 100_000_000n,
          fee: 1_000_000n,
          nonce: 0,
        });
      },
      (error: unknown) =>
        error instanceof ChainError &&
        error.code === code &&
        !fixture.secrets.some((secret) => error.message.includes(secret)),
    );
  }

  await expectInvalid(
    original.replace(row.nightowlAddress, createWallet("other").address),
    "drughub_wallet_invalid",
  );
  await expectInvalid(
    original.replace(row.evmAddress, Wallet.createRandom().address),
    "drughub_wallet_invalid",
  );
  await expectInvalid(`${original}${original.split("\n")[1]}\n`, "drughub_index_invalid");
});

test("loads public index data without key files until signing", async (t) => {
  const fixture = await makeFixture([{ role: "operators", label: "operator-01" }]);
  t.after(() => rm(fixture.dir, { recursive: true, force: true }));
  await rm(join(fixture.dir, "wallets", "operator-01.nightowl.json"));
  await rm(join(fixture.dir, "wallets", "operator-01.evm.json"));

  const signer = loadDrughubSigner({ indexPath: fixture.indexPath, baseDir: fixture.dir });
  assert.equal(signer.get("operator-01").nightowlAddress, fixture.rows[0]!.nightowlAddress);
  assert.equal(signer.get("operator-01").evmAddress, fixture.rows[0]!.evmAddress);
  assert.throws(
    () =>
      signer.signNightowl("operator-01", {
        to: createWallet("recipient").address,
        amount: 100_000_000n,
        fee: 1_000_000n,
        nonce: 0,
      }),
    (error: unknown) =>
      error instanceof ChainError &&
      error.code === "drughub_wallet_invalid" &&
      !fixture.secrets.some((secret) => error.message.includes(secret)),
  );
});

test("reads NIGHTOWL balances by label for wallet and EVM chain addresses", async (t) => {
  const fixture = await makeFixture([
    { role: "operators", label: "operator-01" },
    { role: "users", label: "user-00001" },
  ]);
  t.after(() => rm(fixture.dir, { recursive: true, force: true }));

  const miner = generateKeyPair();
  const config = await testConfig({ mining: { enabled: false, minerKey: miner.privateKey } });
  const node = await startNode({ config, mine: false, log: silentLogger });
  t.after(() => node.stop());

  const operator = fixture.rows[0]!;
  const user = fixture.rows[1]!;
  node.chain.stateView.credit(operator.nightowlAddress, 1_000_000_000n);
  node.chain.stateView.credit(operator.evmChainAddress, 200_000_000n);
  node.chain.stateView.credit(user.nightowlAddress, 300_000_000n);
  const signer = loadDrughubSigner({
    indexPath: fixture.indexPath,
    baseDir: fixture.dir,
    rpcUrl: `http://127.0.0.1:${node.ports.rpc}`,
  });

  const one = await signer.balance("operator-01");
  assert.deepEqual(one, {
    label: "operator-01",
    role: "operators",
    nightowlAddress: operator.nightowlAddress,
    nightowlBalance: "1000000000",
    evmChainAddress: operator.evmChainAddress,
    evmChainBalance: "200000000",
  });

  const all = await signer.balances();
  assert.deepEqual(
    all.map((entry) => entry.label),
    ["operator-01", "user-00001"],
  );
  assert.equal(all[1]!.nightowlBalance, "300000000");
  assert.equal(all[1]!.evmChainBalance, "0");

  const output = JSON.stringify([one, all]);
  for (const secret of fixture.secrets) {
    assert.equal(output.includes(secret), false, "balance results must not include a key");
  }
  await assert.rejects(
    () => signer.balance("missing"),
    (error: unknown) => error instanceof ChainError && error.code === "wallet_not_found",
  );
});

test("sends a NIGHTOWL transfer by label to a running node", async (t) => {
  const fixture = await makeFixture([
    { role: "operators", label: "operator-01" },
    { role: "users", label: "user-00001" },
  ]);
  t.after(() => rm(fixture.dir, { recursive: true, force: true }));

  const miner = generateKeyPair();
  const config = await testConfig({ mining: { enabled: false, minerKey: miner.privateKey } });
  const node = await startNode({ config, mine: false, log: silentLogger });
  t.after(() => node.stop());

  const operator = fixture.rows[0]!;
  node.chain.stateView.credit(operator.nightowlAddress, 1_000_000_000n);
  const signer = loadDrughubSigner({
    indexPath: fixture.indexPath,
    baseDir: fixture.dir,
    rpcUrl: `http://127.0.0.1:${node.ports.rpc}`,
  });
  const recipient = createWallet("recipient").address;

  const result = await signer.sendNightowl("operator-01", {
    to: recipient,
    amount: 100_000_000n,
  });
  assert.equal(result.label, "operator-01");
  assert.equal(result.role, "operators");
  assert.equal(result.from, operator.nightowlAddress);
  assert.equal(result.fee, "100000", "before the fork the default send fee is 0.001 NIGHTOWL");
  assert.equal(result.nonce, 0);
  assert.match(result.hash, /^[0-9a-f]{64}$/);
  assert.equal(JSON.stringify(result).includes(fixture.secrets[0]!), false);

  const mine = await fetch(`http://127.0.0.1:${node.ports.rpc}/api/mine`, { method: "POST" });
  assert.equal(mine.status, 200);
  await waitFor(() => node.chain.height === 1, "the NIGHTOWL transfer block");
  assert.equal(node.chain.stateView.balance(recipient), 100_000_000n);
  assert.equal(
    node.chain.stateView.balance(operator.nightowlAddress),
    1_000_000_000n - 100_000_000n - 100_000n,
  );
});

test("sends an EVM transfer by label to a running node", async (t) => {
  const fixture = await makeFixture([{ role: "operators", label: "operator-01" }]);
  t.after(() => rm(fixture.dir, { recursive: true, force: true }));
  setEvmForkHeightForTests(0);
  setNightowlForkHeightForTests(0);
  t.after(() => {
    setEvmForkHeightForTests(null);
    setNightowlForkHeightForTests(null);
  });

  const miner = generateKeyPair();
  const config = await testConfig({
    evm: {
      enabled: true,
      host: "127.0.0.1",
      port: 0,
      chainId: Number(EVM_CHAIN_ID),
      gasPrice: "32000000000000",
    },
    mining: { enabled: false, minerKey: miner.privateKey },
  });
  config.fees.wallets = { nightowl: generateKeyPair().address };
  const node = await startNode({ config, mine: false, log: silentLogger });
  t.after(() => node.stop());

  const operator = fixture.rows[0]!;
  node.chain.stateView.credit(operator.evmChainAddress, 1_000_000_000n);
  const signer = loadDrughubSigner({
    indexPath: fixture.indexPath,
    baseDir: fixture.dir,
    evmRpcUrl: `http://127.0.0.1:${node.ports.evmRpc}`,
  });

  const result = await signer.sendEvm("operator-01", { to: TO, value: 10n ** 18n });
  assert.equal(result.label, "operator-01");
  assert.equal(result.role, "operators");
  assert.equal(result.from, operator.evmAddress);
  assert.equal(result.chainId, EVM_CHAIN_ID.toString());
  assert.equal(result.nonce, "0");
  assert.match(result.hash, /^0x[0-9a-f]{64}$/);
  assert.equal(node.mempool.evmAll().length, 1);

  const mine = await fetch(`http://127.0.0.1:${node.ports.rpc}/api/mine`, { method: "POST" });
  assert.equal(mine.status, 200);
  await waitFor(() => node.chain.height === 1, "the EVM transfer block");
  const fee = 67_200_000n;
  assert.equal(node.chain.stateView.balance(chainAddressOfEthAddress(TO)), 100_000_000n);
  assert.equal(
    node.chain.stateView.balance(operator.evmChainAddress),
    1_000_000_000n - 100_000_000n - fee,
  );
});
