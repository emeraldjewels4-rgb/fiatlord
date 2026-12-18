// Property and invariant tests for contracts/NightOwlBridge.sol.
//
// Run from contracts/ after `npm ci`:
//   node test/nightowl-bridge-properties.test.cjs
//
// Each property test uses a fixed pseudo-random seed, so a failure repeats with
// the same operation sequence and values.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ganache = require("ganache");
const { ethers } = require("ethers");
const solc = require("solc");

const UNIT_SCALE = 10n ** 10n;
const LOVERIVER_RECIPIENT = "flVJQT4j2KRW64QheBs3EqBcvARE6YCnJESo";
const SECP256K1_N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141n;
const THRESHOLD = 2;

let compiled;

function compile() {
  if (compiled) return compiled;
  const source = fs.readFileSync(path.resolve(__dirname, "../NightOwlBridge.sol"), "utf8");
  const input = {
    language: "Solidity",
    sources: { "NightOwlBridge.sol": { content: source } },
    settings: {
      optimizer: { enabled: false, runs: 200 },
      outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } },
    },
  };
  const out = JSON.parse(solc.compile(JSON.stringify(input)));
  const errors = (out.errors || []).filter((error) => error.severity === "error");
  if (errors.length) {
    throw new Error(errors.map((error) => error.formattedMessage).join("\n"));
  }
  const contract = out.contracts["NightOwlBridge.sol"].NightOwlBridge;
  compiled = { abi: contract.abi, bytecode: `0x${contract.evm.bytecode.object}` };
  return compiled;
}

function compareAddress(a, b) {
  const left = a.toLowerCase();
  const right = b.toLowerCase();
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function sortedValidators(signers, addresses) {
  return signers
    .map((signer, index) => ({ signer, address: addresses[index] }))
    .sort((a, b) => compareAddress(a.address, b.address));
}

function mintDigest(chainId, bridge, recipient, amount8, nonce, deadline) {
  return ethers.keccak256(
    ethers.AbiCoder.defaultAbiCoder().encode(
      ["uint256", "address", "address", "uint256", "uint256", "uint256", "string"],
      [chainId, bridge, recipient, amount8, nonce, deadline, "mint"],
    ),
  );
}

async function signSorted(digest, validators) {
  const signatures = [];
  for (const validator of validators) {
    signatures.push(await validator.signer.signMessage(ethers.getBytes(digest)));
  }
  return signatures;
}

async function signSortedByRecovered(digest, validatorSigners) {
  const entries = [];
  for (const signer of validatorSigners) {
    const signature = await signer.signMessage(ethers.getBytes(digest));
    entries.push({
      address: ethers.verifyMessage(ethers.getBytes(digest), signature),
      signature,
    });
  }
  return entries.sort((a, b) => compareAddress(a.address, b.address)).map((entry) => entry.signature);
}

function withHighS(signature) {
  const bytes = ethers.getBytes(signature);
  const s = BigInt(ethers.hexlify(bytes.slice(32, 64)));
  const highS = SECP256K1_N - s;
  if (highS <= SECP256K1_N / 2n) throw new Error("signature did not have low s");
  const v = bytes[64] === 27 ? 28 : 27;
  return ethers.concat([
    bytes.slice(0, 32),
    ethers.toBeHex(highS, 32),
    ethers.toBeHex(v, 1),
  ]);
}

function withBadV(signature) {
  const bytes = Uint8Array.from(ethers.getBytes(signature));
  bytes[64] = 2; // v=2 becomes 29 after the contract adds 27; it must be 27 or 28.
  return ethers.hexlify(bytes);
}

function withoutLastByte(signature) {
  return ethers.hexlify(ethers.getBytes(signature).slice(0, 64));
}

async function expectRevert(thunk, expected) {
  try {
    await thunk();
  } catch (error) {
    const reason =
      error?.revert?.args?.[0] ?? error?.reason ?? error?.shortMessage ?? error?.message;
    assert.match(String(reason), new RegExp(expected));
    return;
  }
  assert.fail(`expected revert containing "${expected}", but the call succeeded`);
}

function makeRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomInt(rng, maxExclusive) {
  assert.ok(maxExclusive > 0, "randomInt needs a positive bound");
  return Math.floor(rng() * maxExclusive);
}

function shuffle(rng, items) {
  const copy = [...items];
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const other = randomInt(rng, index + 1);
    [copy[index], copy[other]] = [copy[other], copy[index]];
  }
  return copy;
}

function randomValidatorSubset(rng, validators, minCount, maxCount) {
  const count = minCount + randomInt(rng, maxCount - minCount + 1);
  return shuffle(rng, validators)
    .slice(0, count)
    .sort((a, b) => compareAddress(a.address, b.address));
}

async function startBridge() {
  const provider = ganache.provider({
    logging: { quiet: true },
    wallet: { deterministic: true },
  });
  const rpc = new ethers.BrowserProvider(provider);
  const entries = Object.entries(provider.getInitialAccounts());
  const signers = entries.map(([, account]) => new ethers.Wallet(account.secretKey, rpc));
  const addresses = entries.map(([address]) => ethers.getAddress(address));
  const senders = signers.map((signer) => new ethers.NonceManager(signer));
  const validators = sortedValidators(signers.slice(1, 4), addresses.slice(1, 4));
  const { abi, bytecode } = compile();
  const factory = new ethers.ContractFactory(abi, bytecode, senders[0]);
  const bridge = await factory.deploy(
    addresses[0],
    validators.map((validator) => validator.address),
    THRESHOLD,
  );
  await bridge.waitForDeployment();
  const bridgeAddress = await bridge.getAddress();
  const chainId = (await rpc.getNetwork()).chainId;
  const latestBlock = await rpc.getBlock("latest");
  assert.ok(latestBlock, "latest block is missing");
  const deadline = BigInt(latestBlock.timestamp) + 10_000_000n;

  return {
    provider,
    rpc,
    signers,
    senders,
    addresses,
    owner: senders[0],
    validators,
    bridge,
    bridgeAddress,
    chainId,
    deadline,
    senderFor(address) {
      const index = addresses.findIndex(
        (candidate) => candidate.toLowerCase() === address.toLowerCase(),
      );
      assert.ok(index >= 0, `unknown tracked address ${address}`);
      return senders[index];
    },
    async close() {
      rpc.destroy();
      await provider.disconnect();
    },
  };
}

test(
  "invariant: totalSupply always equals the sum of all account balances",
  { timeout: 120_000 },
  async () => {
    const env = await startBridge();
    try {
      assert.equal(await env.bridge.threshold(), BigInt(THRESHOLD));
      const { addresses, bridge, bridgeAddress, chainId, deadline, owner, senderFor, validators } =
        env;
      const rng = makeRng(0x5eed0001);
      const model = new Map(addresses.map((address) => [address, 0n]));
      let expectedTotal = 0n;
      let nextNonce = 1000n;
      const operations = { mint: 0, burn: 0, transfer: 0, transferFrom: 0 };

      const assertSupply = async () => {
        const balances = await Promise.all(
          addresses.map((address) => bridge.balanceOf(address)),
        );
        let sum = 0n;
        for (let index = 0; index < addresses.length; index += 1) {
          assert.equal(
            balances[index],
            model.get(addresses[index]),
            `balance mismatch for ${addresses[index]}`,
          );
          sum += balances[index];
        }
        assert.equal(await bridge.totalSupply(), sum, "totalSupply must equal the sum of balances");
        assert.equal(sum, expectedTotal, "contract supply must equal the modelled supply");
      };

      const mint = async (to, amount8) => {
        const chosen = randomValidatorSubset(rng, validators, THRESHOLD, validators.length);
        const nonce = nextNonce;
        nextNonce += 1n;
        const digest = mintDigest(chainId, bridgeAddress, to, amount8, nonce, deadline);
        const signatures = await signSorted(digest, chosen);
        await (
          await bridge.connect(owner).mint(to, amount8, nonce, deadline, signatures)
        ).wait();
        const minted = amount8 * UNIT_SCALE;
        model.set(to, model.get(to) + minted);
        expectedTotal += minted;
        operations.mint += 1;
      };

      const mintSome = async () => {
        const to = addresses[4 + randomInt(rng, 3)];
        const amount8 = 1n + BigInt(randomInt(rng, 1000));
        await mint(to, amount8);
      };

      await assertSupply();
      let checkedOverBurn = false;

      for (let step = 0; step < 30; step += 1) {
        const roll = randomInt(rng, 100);

        if (roll < 35) {
          await mintSome();
        } else if (roll < 60) {
          const burnable = addresses.filter(
            (address) => model.get(address) >= UNIT_SCALE,
          );
          if (burnable.length === 0) {
            await mintSome();
          } else {
            const holder = burnable[randomInt(rng, burnable.length)];
            const maxUnits = model.get(holder) / UNIT_SCALE;
            const cap = maxUnits < 1000n ? Number(maxUnits) : 1000;
            const amount8 = 1n + BigInt(randomInt(rng, cap));
            await (
              await bridge.connect(senderFor(holder)).burn(amount8, LOVERIVER_RECIPIENT)
            ).wait();
            const burned = amount8 * UNIT_SCALE;
            model.set(holder, model.get(holder) - burned);
            expectedTotal -= burned;
            operations.burn += 1;
          }
        } else if (roll < 85) {
          const positive = addresses.filter((address) => model.get(address) > 0n);
          if (positive.length === 0) {
            await mintSome();
          } else {
            const from = positive[randomInt(rng, positive.length)];
            let to = addresses[randomInt(rng, addresses.length)];
            if (to === from) {
              to = addresses[(addresses.indexOf(from) + 1) % addresses.length];
            }
            const maxValue = model.get(from) < 1_000_000n ? model.get(from) : 1_000_000n;
            const value = 1n + BigInt(randomInt(rng, Number(maxValue)));
            await (await bridge.connect(senderFor(from)).transfer(to, value)).wait();
            model.set(from, model.get(from) - value);
            model.set(to, model.get(to) + value);
            operations.transfer += 1;
          }
        } else {
          const positive = addresses.filter((address) => model.get(address) > 0n);
          if (positive.length === 0) {
            await mintSome();
          } else {
            const from = positive[randomInt(rng, positive.length)];
            let spenderIndex = randomInt(rng, addresses.length);
            if (addresses[spenderIndex] === from) {
              spenderIndex = (spenderIndex + 1) % addresses.length;
            }
            let to = addresses[randomInt(rng, addresses.length)];
            if (to === from) {
              to = addresses[(addresses.indexOf(from) + 1) % addresses.length];
            }
            const maxValue = model.get(from) < 1_000_000n ? model.get(from) : 1_000_000n;
            const value = 1n + BigInt(randomInt(rng, Number(maxValue)));
            await (
              await bridge.connect(senderFor(from)).approve(addresses[spenderIndex], value)
            ).wait();
            await (
              await bridge
                .connect(env.senders[spenderIndex])
                .transferFrom(from, to, value)
            ).wait();
            model.set(from, model.get(from) - value);
            model.set(to, model.get(to) + value);
            operations.transferFrom += 1;
          }
        }

        await assertSupply();

        if (!checkedOverBurn) {
          const positive = addresses.filter((address) => model.get(address) > 0n);
          if (positive.length > 0) {
            const holder = positive[randomInt(rng, positive.length)];
            const tooMuch = model.get(holder) / UNIT_SCALE + 1n;
            await expectRevert(
              () =>
                bridge
                  .connect(senderFor(holder))
                  .burn.staticCall(tooMuch, LOVERIVER_RECIPIENT),
              "balance",
            );
            await assertSupply();
            checkedOverBurn = true;
          }
        }
      }

      assert.ok(operations.mint > 0, "property run must include at least one mint");
      assert.ok(operations.burn > 0, "property run must include at least one burn");
      assert.ok(operations.transfer > 0, "property run must include at least one transfer");
      assert.ok(
        operations.transferFrom > 0,
        "property run must include at least one transferFrom",
      );
      assert.ok(checkedOverBurn, "property run must include an over-balance burn check");
      await assertSupply();
    } finally {
      await env.close();
    }
  },
);

test(
  "property: a mint digest can be used once and failed attempts keep it usable",
  { timeout: 120_000 },
  async () => {
    const env = await startBridge();
    try {
      const { addresses, bridge, bridgeAddress, chainId, deadline, owner, validators } = env;
      const rng = makeRng(0x5eed0002);
      const model = new Map(addresses.map((address) => [address, 0n]));
      let expectedTotal = 0n;
      let nextNonce = 5000n;

      const assertSupply = async () => {
        const balances = await Promise.all(
          addresses.map((address) => bridge.balanceOf(address)),
        );
        let sum = 0n;
        for (let index = 0; index < addresses.length; index += 1) {
          assert.equal(balances[index], model.get(addresses[index]));
          sum += balances[index];
        }
        assert.equal(await bridge.totalSupply(), sum);
        assert.equal(sum, expectedTotal);
      };

      for (let round = 0; round < 10; round += 1) {
        const recipient = addresses[4 + randomInt(rng, 3)];
        const amount8 = 1n + BigInt(randomInt(rng, 5000));
        const nonce = nextNonce;
        nextNonce += 10n;
        const digest = mintDigest(
          chainId,
          bridgeAddress,
          recipient,
          amount8,
          nonce,
          deadline,
        );
        const chosen = randomValidatorSubset(rng, validators, THRESHOLD, validators.length);
        const signatures = await signSorted(digest, chosen);

        // A failed attempt must leave the digest usable for the valid mint.
        if (round % 2 === 0) {
          await expectRevert(
            () =>
              bridge.mint.staticCall(
                recipient,
                amount8,
                nonce,
                deadline,
                signatures.slice(0, THRESHOLD - 1),
              ),
            "not enough signatures",
          );
        } else {
          await expectRevert(
            () =>
              bridge.mint.staticCall(recipient, amount8, nonce, deadline, [
                withHighS(signatures[0]),
                ...signatures.slice(1),
              ]),
            "high signature s",
          );
        }

        await (
          await bridge.connect(owner).mint(recipient, amount8, nonce, deadline, signatures)
        ).wait();
        const minted = amount8 * UNIT_SCALE;
        model.set(recipient, model.get(recipient) + minted);
        expectedTotal += minted;

        // Replay with the same signatures and with every validator signature.
        await expectRevert(
          () =>
            bridge.mint.staticCall(recipient, amount8, nonce, deadline, signatures),
          "mint already used",
        );
        const allSignatures = await signSorted(digest, validators);
        await expectRevert(
          () =>
            bridge.mint.staticCall(recipient, amount8, nonce, deadline, allSignatures),
          "mint already used",
        );
      }

      // Reusing a nonce with another recipient or amount gives a new digest.
      const sharedNonce = 9_000_000n;
      const first = { recipient: addresses[4], amount8: 111n };
      const second = { recipient: addresses[5], amount8: 222n };
      for (const item of [first, second]) {
        const digest = mintDigest(
          chainId,
          bridgeAddress,
          item.recipient,
          item.amount8,
          sharedNonce,
          deadline,
        );
        const signatures = await signSorted(digest, validators.slice(0, THRESHOLD));
        await (
          await bridge
            .connect(owner)
            .mint(item.recipient, item.amount8, sharedNonce, deadline, signatures)
        ).wait();
        const minted = item.amount8 * UNIT_SCALE;
        model.set(item.recipient, model.get(item.recipient) + minted);
        expectedTotal += minted;
      }
      const firstDigest = mintDigest(
        chainId,
        bridgeAddress,
        first.recipient,
        first.amount8,
        sharedNonce,
        deadline,
      );
      const firstSignatures = await signSorted(
        firstDigest,
        validators.slice(0, THRESHOLD),
      );
      await expectRevert(
        () =>
          bridge.mint.staticCall(
            first.recipient,
            first.amount8,
            sharedNonce,
            deadline,
            firstSignatures,
          ),
        "mint already used",
      );

      await assertSupply();
    } finally {
      await env.close();
    }
  },
);

test(
  "property: mint accepts only sorted threshold signatures from current validators",
  { timeout: 120_000 },
  async () => {
    const env = await startBridge();
    try {
      const { addresses, bridge, bridgeAddress, chainId, deadline, validators } = env;
      const rng = makeRng(0x5eed0003);
      const outsider = env.signers[7];
      const outsiderAddress = addresses[7];
      assert.equal(await bridge.threshold(), BigInt(THRESHOLD));

      for (let round = 0; round < 6; round += 1) {
        const recipient = addresses[4 + randomInt(rng, 3)];
        const amount8 = 1n + BigInt(randomInt(rng, 100_000));
        const nonce = 9_000_000n + BigInt(round * 100 + randomInt(rng, 50));
        const digest = mintDigest(
          chainId,
          bridgeAddress,
          recipient,
          amount8,
          nonce,
          deadline,
        );

        const signed = [];
        for (const validator of validators) {
          signed.push({
            address: validator.address,
            signature: await validator.signer.signMessage(ethers.getBytes(digest)),
          });
        }
        signed.sort((a, b) => compareAddress(a.address, b.address));

        // Every signature count below the threshold is rejected.
        for (let count = 0; count < THRESHOLD; count += 1) {
          await expectRevert(
            () =>
              bridge.mint.staticCall(
                recipient,
                amount8,
                nonce,
                deadline,
                signed.slice(0, count).map((entry) => entry.signature),
              ),
            "not enough signatures",
          );
        }

        // Every sorted subset with at least the threshold is accepted.
        for (let count = THRESHOLD; count <= validators.length; count += 1) {
          const indices = shuffle(
            rng,
            validators.map((_, index) => index),
          ).slice(0, count);
          indices.sort((a, b) => a - b);
          const subset = indices.map((index) => signed[index].signature);
          await bridge.mint.staticCall(
            recipient,
            amount8,
            nonce,
            deadline,
            subset,
          );
        }

        // Unsorted and duplicate signatures are rejected.
        const reversed = [...signed].reverse().map((entry) => entry.signature);
        await expectRevert(
          () =>
            bridge.mint.staticCall(recipient, amount8, nonce, deadline, reversed),
          "signatures not sorted",
        );
        await expectRevert(
          () =>
            bridge.mint.staticCall(recipient, amount8, nonce, deadline, [
              signed[0].signature,
              signed[0].signature,
            ]),
          "signatures not sorted",
        );

        // An outsider mixed with a validator, sorted by address, is rejected.
        const outsiderSignature = await outsider.signMessage(ethers.getBytes(digest));
        const mixed = [
          signed[0],
          { address: outsiderAddress, signature: outsiderSignature },
        ]
          .sort((a, b) => compareAddress(a.address, b.address))
          .map((entry) => entry.signature);
        await expectRevert(
          () =>
            bridge.mint.staticCall(recipient, amount8, nonce, deadline, mixed),
          "not a validator",
        );

        // Malleable and malformed signatures are rejected.
        await expectRevert(
          () =>
            bridge.mint.staticCall(recipient, amount8, nonce, deadline, [
              withHighS(signed[0].signature),
              signed[1].signature,
            ]),
          "high signature s",
        );
        await expectRevert(
          () =>
            bridge.mint.staticCall(recipient, amount8, nonce, deadline, [
              withBadV(signed[0].signature),
              signed[1].signature,
            ]),
          "bad signature v",
        );
        await expectRevert(
          () =>
            bridge.mint.staticCall(recipient, amount8, nonce, deadline, [
              withoutLastByte(signed[0].signature),
              signed[1].signature,
            ]),
          "bad signature length",
        );

        // Signatures for another chain or bridge address are rejected.
        const wrongChainDigest = mintDigest(
          chainId + 1n + BigInt(randomInt(rng, 1000)),
          bridgeAddress,
          recipient,
          amount8,
          nonce,
          deadline,
        );
        const wrongChainSignatures = await signSortedByRecovered(
          wrongChainDigest,
          validators.map((validator) => validator.signer),
        );
        await expectRevert(
          () =>
            bridge.mint.staticCall(
              recipient,
              amount8,
              nonce,
              deadline,
              wrongChainSignatures,
            ),
          "not a validator",
        );

        const wrongBridgeDigest = mintDigest(
          chainId,
          addresses[8],
          recipient,
          amount8,
          nonce,
          deadline,
        );
        const wrongBridgeSignatures = await signSortedByRecovered(
          wrongBridgeDigest,
          validators.map((validator) => validator.signer),
        );
        await expectRevert(
          () =>
            bridge.mint.staticCall(
              recipient,
              amount8,
              nonce,
              deadline,
              wrongBridgeSignatures,
            ),
          "not a validator",
        );
      }
    } finally {
      await env.close();
    }
  },
);
