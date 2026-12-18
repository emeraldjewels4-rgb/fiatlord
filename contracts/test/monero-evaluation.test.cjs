// Runtime test for contracts/MoneroEvaluation.sol.
//
// Run from this directory, after `npm ci`:
//   cd contracts && npm test
//
// Deploys the contract to a local ganache chain and checks stored Monero supply
// readings and the inflation/deflation calculation against exact piconero inputs.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ganache = require("ganache");
const { ethers } = require("ethers");
const solc = require("solc");

const SOURCE = path.resolve(__dirname, "../MoneroEvaluation.sol");

function compile() {
  const source = fs.readFileSync(SOURCE, "utf8");
  const input = {
    language: "Solidity",
    sources: { "MoneroEvaluation.sol": { content: source } },
    settings: {
      optimizer: { enabled: false, runs: 200 },
      outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } },
    },
  };
  const out = JSON.parse(solc.compile(JSON.stringify(input)));
  const errors = (out.errors || []).filter((error) => error.severity === "error");
  if (errors.length) throw new Error(errors.map((error) => error.formattedMessage).join("\n"));
  const compiled = out.contracts["MoneroEvaluation.sol"].MoneroEvaluation;
  assert.ok(compiled.evm.bytecode.object, "compiler returned no creation bytecode");
  return { abi: compiled.abi, bytecode: "0x" + compiled.evm.bytecode.object };
}

async function main() {
  const provider = ganache.provider({
    logging: { quiet: true },
    wallet: { deterministic: true },
  });
  const rpc = new ethers.BrowserProvider(provider);

  try {
    const signer = await rpc.getSigner(0);
    const other = await rpc.getSigner(1);
    const { abi, bytecode } = compile();
    const contract = await new ethers.ContractFactory(abi, bytecode, signer).deploy();
    await contract.waitForDeployment();
    assert.equal(await contract.recorder(), await signer.getAddress());

    // Exact inputs and outputs for the pure evaluation function.
    const inflationInputs = [100_000_000_000_000n, 105_000_000_000_000n];
    const inflation = await contract.evaluateSupply(...inflationInputs);
    assert.equal(inflation.changePiconero, 5_000_000_000_000n);
    assert.equal(inflation.changeBps, 500n);
    assert.equal(Number(inflation.direction), 1, "inflation direction is 1");

    const deflation = await contract.evaluateSupply(100_000_000_000_000n, 99_000_000_000_000n);
    assert.equal(deflation.changePiconero, -1_000_000_000_000n);
    assert.equal(deflation.changeBps, -100n);
    assert.equal(Number(deflation.direction), 2, "deflation direction is 2");

    const unchanged = await contract.evaluateSupply(100_000_000_000_000n, 100_000_000_000_000n);
    assert.equal(unchanged.changePiconero, 0n);
    assert.equal(unchanged.changeBps, 0n);
    assert.equal(Number(unchanged.direction), 0, "unchanged direction is 0");

    assert.equal(await contract.readingCount(), 0n);
    await assert.rejects(() => contract.evaluateLatest(), /NotEnoughReadings|missing revert data|reverted/);

    // Realistic Monero readings from Blockchair circulation_xmr values.
    const first = {
      height: 3_830_764,
      timestamp: 1_797_614_919,
      supply: 18_845_632_589_131_000_000n,
    };
    const second = {
      height: 3_830_765,
      timestamp: 1_797_615_039,
      supply: 18_845_640_589_131_000_000n,
    };
    await assert.rejects(
      () => contract.connect(other).recordReading.staticCall(first.height, first.timestamp, first.supply),
      /NotRecorder|missing revert data|reverted/,
    );
    await (await contract.recordReading(first.height, first.timestamp, first.supply)).wait();
    assert.equal(await contract.readingCount(), 1n);
    await assert.rejects(() => contract.evaluateLatest(), /NotEnoughReadings|missing revert data|reverted/);

    await (await contract.recordReading(second.height, second.timestamp, second.supply)).wait();
    assert.equal(await contract.readingCount(), 2n);

    const stored = await contract.readingAt(0);
    assert.equal(stored.height, BigInt(first.height));
    assert.equal(stored.timestamp, BigInt(first.timestamp));
    assert.equal(stored.circulationPiconero, first.supply);
    assert.equal((await contract.latestReading()).circulationPiconero, second.supply);

    const latest = await contract.evaluateLatest();
    assert.equal(latest.changePiconero, 8_000_000_000_000n);
    assert.equal(Number(latest.direction), 1);
    const pair = await contract.evaluateReadings(0, 1);
    assert.equal(pair.changePiconero, latest.changePiconero);
    assert.equal(pair.changeBps, latest.changeBps);
    assert.equal(Number(pair.direction), Number(latest.direction));

    await assert.rejects(
      () => contract.recordReading.staticCall(second.height, second.timestamp, second.supply),
      /TimeNotIncreasing|missing revert data|reverted/,
    );
    await assert.rejects(
      () => contract.recordReading.staticCall(first.height - 1, second.timestamp + 1, second.supply),
      /HeightDecreasing|missing revert data|reverted/,
    );
    await assert.rejects(
      () => contract.recordReading.staticCall(second.height + 1, second.timestamp + 1, 0n),
      /ZeroSupply|missing revert data|reverted/,
    );
    await assert.rejects(() => contract.readingAt(2), /IndexOutOfRange|missing revert data|reverted/);
    await assert.rejects(() => contract.evaluateReadings(1, 0), /InvalidRange|missing revert data|reverted/);
    await assert.rejects(() => contract.evaluateSupply(0n, 1n), /ZeroSupply|missing revert data|reverted/);

    const address = await contract.getAddress();
    assert.ok((await provider.request({ method: "eth_getCode", params: [address, "latest"] })) !== "0x");
    console.log("ok - MoneroEvaluation stores readings and evaluates inflation and deflation");
  } finally {
    rpc.destroy();
    await provider.disconnect();
  }
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err);
    process.exit(1);
  },
);
