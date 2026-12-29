import assert from "node:assert/strict";
import { test } from "node:test";
import {
  electrumScripthash,
  normalizeMainnetBitcoinAddress,
  sameBitcoinAddress,
} from "../src/bitcoin-address.ts";

interface AddressVector {
  type: string;
  address: string;
  scripthash: string;
}

// The addresses are the standard P2PKH/P2SH forms and the BIP173/BIP350/BIP86
// vectors. The scripthashes are fixed expected values - sha256(scriptPubKey),
// byte-reversed - so this test does not recompute its oracle with the same code
// it is checking.
const ADDRESS_VECTORS: AddressVector[] = [
  {
    type: "mainnet P2PKH",
    address: "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa",
    scripthash: "8b01df4e368ea28f8dc0423bcf7a4923e3a12d307c875e47a0cfbf90b5c39161",
  },
  {
    type: "mainnet P2PKH with a leading-zero hash",
    address: "112D2adLM3UKy4Z4giRbReR6gjWuvHUqB",
    scripthash: "e9542ad38377a7e4c6bd546544877b2b81e5fd28fb917493ba10c8f4e5c0760e",
  },
  {
    type: "mainnet P2SH",
    address: "3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy",
    scripthash: "abe51e78fc13a23889f49922cb5917b9c5f2a8f66122aea0d728524f1493d133",
  },
  {
    type: "P2WPKH",
    address: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4",
    scripthash: "9623df75239b5daa7f5f03042d325b51498c4bb7059c7748b17049bf96f73888",
  },
  {
    type: "P2WSH",
    address: "bc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv3",
    scripthash: "94ef09765c3092cd7a1d9f7a6e1ff861e446fd795d1e8a93f427c42df7ffe123",
  },
  {
    type: "P2TR (BIP86)",
    address: "bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr",
    scripthash: "a4215acda4621d8290b4903f3e497d32a2559a85360eba3daf8a29f6e0a824d5",
  },
  {
    type: "P2TR (BIP350)",
    address: "bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0",
    scripthash: "a12cf1aa7c74a6e9f54984646526173abed2a9f4a4862dc83eb94e8e8ef5220a",
  },
];

for (const vector of ADDRESS_VECTORS) {
  test(`maps ${vector.type} to its Electrum scripthash`, () => {
    assert.equal(electrumScripthash(vector.address), vector.scripthash);
  });
}

test("accepts an all-uppercase bech32 address, as BIP173 requires", () => {
  const address = "BC1QW508D6QEJXTDG4Y5R3ZARVARY0C5XW7KV8F3T4";
  assert.equal(
    electrumScripthash(address),
    "9623df75239b5daa7f5f03042d325b51498c4bb7059c7748b17049bf96f73888",
  );
});

test("passes a raw scripthash through, trimming and lowercasing it", () => {
  const raw = "8B01DF4E368EA28F8DC0423BCF7A4923E3A12D307C875E47A0CFBF90B5C39161";
  assert.equal(electrumScripthash(`  ${raw}\n`), raw.toLowerCase());
  assert.equal(electrumScripthash(raw.toLowerCase()), raw.toLowerCase());
});

test("rejects malformed addresses before any lookup", () => {
  const cases: Array<[string, RegExp]> = [
    ["", /address or Electrum scripthash is required/],
    ["not-an-address", /invalid Bitcoin address/],
    ["8b01df4e", /invalid Bitcoin address/],
    // A base58 address with a flipped checksum character.
    ["1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNb", /base58check checksum mismatch/],
    // A valid base58check string with a version that is not Bitcoin's.
    ["LKDxGDJq5fF4FohAB8zJH24mDDNHDNtqsE", /unsupported address version 48/],
    // Bech32 checksum mismatch.
    ["bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t5", /checksum mismatch/],
    // Mixed case is forbidden.
    ["bc1QW508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4", /mixed upper and lower case/],
    // Witness v0 encoded with bech32m instead of bech32.
    ["bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kemeawh", /witness v0 must use bech32/],
    // Witness v1 encoded with bech32 instead of bech32m.
    [
      "bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqr9a0ap",
      /witness v1 must use bech32m/,
    ],
    // Witness v0 programs are exactly 20 or 32 bytes.
    ["bc1qqqqsyqcyq5rqwzqfu44esr", /witness v0 program must be 20 or 32 bytes/],
    // Non-zero padding after the witness program.
    ["bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kqkhhp9x", /witness program is not valid base32/],
    // Testnet and regtest addresses must not be looked up on the mainnet gateway.
    ["mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn", /testnet P2PKH address is not mainnet/],
    ["2N3oefVeg6stiTb5Kh3ozCSkaqmx91FDbsm", /testnet P2SH address is not mainnet/],
    ["tb1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3q0sl5k7", /network prefix "tb" is not mainnet/],
    ["bcrt1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qzf4jry", /network prefix "bcrt" is not mainnet/],
  ];

  for (const [address, error] of cases) {
    assert.throws(() => electrumScripthash(address), error, address);
  }
});

test("normalizes mainnet addresses and rejects scripthashes for buyer refunds", () => {
  const bech32 = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";
  assert.equal(normalizeMainnetBitcoinAddress(`  ${bech32.toUpperCase()}\n`), bech32);
  assert.equal(
    normalizeMainnetBitcoinAddress("1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa"),
    "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa",
  );
  assert.throws(
    () => normalizeMainnetBitcoinAddress("8b01df4e368ea28f8dc0423bcf7a4923e3a12d307c875e47a0cfbf90b5c39161"),
    /not a raw scripthash/,
  );
  assert.throws(
    () => normalizeMainnetBitcoinAddress("mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn"),
    /not mainnet/,
  );
  assert.throws(() => normalizeMainnetBitcoinAddress("not-an-address"), /invalid Bitcoin address/);
  assert.equal(sameBitcoinAddress(bech32.toUpperCase(), bech32), true);
  assert.equal(
    sameBitcoinAddress("1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa", "1a1zp1ep5qgefi2dmptftl5slmv7divfna"),
    false,
  );
});
