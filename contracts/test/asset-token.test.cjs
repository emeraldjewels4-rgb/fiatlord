const test = require("node:test");
const assert = require("node:assert/strict");
const ganache = require("ganache");
const {
  BrowserProvider,
  ContractFactory,
  Interface,
  MaxUint256,
  ZeroAddress,
  getAddress,
} = require("ethers");
const { compileVerified } = require("../build-asset-token.cjs");

const build = compileVerified();
const tokenInterface = new Interface(build.compiled.abi);

async function expectRevert(promise, name) {
  try {
    await promise;
  } catch (error) {
    const revertData =
      (error && error.revert && error.revert.result) ||
      (error && error.data && error.data.data) ||
      (error && error.data);
    let actual =
      (error && error.revert && error.revert.name) ||
      (error && error.data && error.data.errorName);
    if (!actual && typeof revertData === "string" && revertData.startsWith("0x")) {
      try {
        actual = tokenInterface.parseError(revertData)?.name;
      } catch {
        actual = null;
      }
    }
    assert.equal(actual, name, `expected revert ${name}, got ${actual || error.message}`);
    return error;
  }
  assert.fail(`expected revert ${name}, but the call succeeded`);
}

async function openChain() {
  const provider = ganache.provider({
    logging: { quiet: true },
    wallet: { deterministic: true },
  });
  const rpc = new BrowserProvider(provider);
  const signers = await Promise.all(
    Array.from({ length: 6 }, (_, index) => rpc.getSigner(index)),
  );
  const addresses = await Promise.all(signers.map((signer) => signer.getAddress()));
  const factory = new ContractFactory(
    build.compiled.abi,
    `0x${build.creation}`,
    signers[0],
  );
  return { provider, rpc, signers, addresses, factory };
}

async function closeChain({ rpc, provider }) {
  rpc.destroy();
  await provider.disconnect();
}

test("AssetToken deploys standard decimals and a 1B fixed supply to the owner", async () => {
  const chain = await openChain();
  const { factory, addresses } = chain;
  try {
    const [owner, feeWallet] = [addresses[1], addresses[2]];
    const cases = [
      ["Bitcoin", "BTC", 8],
      ["USD Coin", "USDC", 6],
      ["NightOwl", "NIGHTOWL", 18],
    ];
    for (const [name, symbol, decimals] of cases) {
      const token = await factory.deploy(
        name,
        symbol,
        decimals,
        1_000_000_000n,
        owner,
        feeWallet,
      );
      await token.waitForDeployment();
      const supply = 1_000_000_000n * 10n ** BigInt(decimals);
      assert.equal(await token.name(), name);
      assert.equal(await token.symbol(), symbol);
      assert.equal(await token.decimals(), BigInt(decimals));
      assert.equal(await token.totalSupply(), supply);
      assert.equal(await token.balanceOf(owner), supply);
      assert.equal(await token.balanceOf(feeWallet), 0n);
      assert.equal(getAddress(await token.owner()), owner);
      assert.equal(getAddress(await token.feeWallet()), feeWallet);
    }
  } finally {
    await closeChain(chain);
  }
});

test("AssetToken supports transfer, approve, transferFrom and infinite allowance", async () => {
  const chain = await openChain();
  const { factory, signers, addresses } = chain;
  try {
    const owner = addresses[0];
    const recipient = addresses[1];
    const spender = addresses[2];
    const feeWallet = addresses[3];
    const token = await factory.deploy(
      "USD Coin",
      "USDC",
      6,
      1_000_000_000n,
      owner,
      feeWallet,
    );
    await token.waitForDeployment();

    await (await token.transfer(recipient, 1_250_000n)).wait();
    assert.equal(await token.balanceOf(recipient), 1_250_000n);

    await (await token.approve(spender, 500_000n)).wait();
    assert.equal(await token.allowance(owner, spender), 500_000n);
    await (
      await token.connect(signers[2]).transferFrom(owner, recipient, 200_000n)
    ).wait();
    assert.equal(await token.allowance(owner, spender), 300_000n);
    assert.equal(await token.balanceOf(recipient), 1_450_000n);

    await (await token.approve(spender, MaxUint256)).wait();
    await (
      await token.connect(signers[2]).transferFrom(owner, recipient, 100_000n)
    ).wait();
    assert.equal(await token.allowance(owner, spender), MaxUint256);
  } finally {
    await closeChain(chain);
  }
});

test("AssetToken rejects bad constructor inputs and bad transfers", async () => {
  const chain = await openChain();
  const { factory, signers, addresses, rpc } = chain;
  try {
    const owner = addresses[0];
    const recipient = addresses[1];
    const spender = addresses[2];
    const feeWallet = addresses[3];
    const deploy = async (overrides = {}) => {
      const token = await factory.deploy(
        overrides.name ?? "Bitcoin",
        overrides.symbol ?? "BTC",
        overrides.decimals ?? 8,
        overrides.supply ?? 1_000_000_000n,
        overrides.owner ?? owner,
        overrides.feeWallet ?? feeWallet,
      );
      await token.waitForDeployment();
      return token;
    };
    const constructorCall = async (overrides = {}) => {
      const tx = await factory.getDeployTransaction(
        overrides.name ?? "Bitcoin",
        overrides.symbol ?? "BTC",
        overrides.decimals ?? 8,
        overrides.supply ?? 1_000_000_000n,
        overrides.owner ?? owner,
        overrides.feeWallet ?? feeWallet,
      );
      return rpc.call({ data: tx.data });
    };

    await expectRevert(constructorCall({ owner: ZeroAddress }), "ZeroAddress");
    await expectRevert(constructorCall({ feeWallet: ZeroAddress }), "ZeroAddress");
    await expectRevert(constructorCall({ decimals: 19 }), "InvalidDecimals");
    await expectRevert(constructorCall({ supply: 0n }), "EmptySupply");
    await expectRevert(constructorCall({ name: "" }), "EmptyText");
    await expectRevert(constructorCall({ symbol: "" }), "EmptyText");

    const token = await deploy();
    await expectRevert(token.transfer.staticCall(ZeroAddress, 1n), "ZeroAddress");
    await expectRevert(
      token.transfer.staticCall(recipient, 10n ** 30n),
      "InsufficientBalance",
    );
    await expectRevert(token.approve.staticCall(ZeroAddress, 1n), "ZeroAddress");
    await expectRevert(
      token.connect(signers[2]).transferFrom.staticCall(owner, recipient, 1n),
      "InsufficientAllowance",
    );
    await expectRevert(
      token.connect(signers[4]).transfer.staticCall(recipient, 1n),
      "InsufficientBalance",
    );

    const sameAddressToken = await deploy({ feeWallet: owner });
    assert.equal(getAddress(await sameAddressToken.feeWallet()), owner);
    assert.equal(getAddress(await sameAddressToken.owner()), owner);
  } finally {
    await closeChain(chain);
  }
});
