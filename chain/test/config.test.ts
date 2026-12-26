import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { Chain } from "../src/chain.ts";
import { configuredFiatVenues, defaultConfig, loadConfig, validateConfig } from "../src/config.ts";
import { generateKeyPair, isValidAddress } from "../src/crypto.ts";
import { fiatPriceSource } from "../src/prices.ts";
import { tempDir } from "./helpers.ts";

async function writeRawConfig(body: unknown): Promise<string> {
  const directory = await tempDir();
  const path = join(directory, "chain.config.json");
  await writeFile(path, JSON.stringify(body), "utf8");
  return path;
}

async function writeConfig(body: Record<string, unknown>): Promise<string> {
  const next = structuredClone(body);
  const fees = next.fees;
  if (fees === undefined) {
    next.fees = { wallets: { nightowl: generateKeyPair().address } };
  } else if (fees !== null && typeof fees === "object" && !Array.isArray(fees)) {
    const feesRecord = fees as Record<string, unknown>;
    const wallets = feesRecord.wallets;
    if (wallets === undefined) {
      feesRecord.wallets = { nightowl: generateKeyPair().address };
    } else if (wallets !== null && typeof wallets === "object" && !Array.isArray(wallets)) {
      const hasNightowl = Object.keys(wallets).some((key) => key.toLowerCase() === "nightowl");
      if (!hasNightowl) {
        (wallets as Record<string, unknown>).nightowl = generateKeyPair().address;
      }
    }
  }
  return writeRawConfig(next);
}

test("reads an ISO-8601 genesis timestamp as epoch milliseconds", async () => {
  const directory = await tempDir();
  const path = await writeConfig({
    chainId: "loveriver-entangle-test-1",
    dataDir: directory,
    genesis: { timestamp: "2026-12-01T00:00:00.000Z" },
  });

  const config = loadConfig(path, {});
  assert.equal(config.genesis.timestamp, 1796083200000);
});

test("rejects a genesis timestamp that is not a date", async () => {
  const path = await writeConfig({
    chainId: "loveriver-entangle-test-1",
    genesis: { timestamp: "someday" },
  });

  assert.throws(() => loadConfig(path, {}), /genesis\.timestamp/);
});

test("the shipped config loads and pins the documented genesis instant", () => {
  const config = loadConfig("chain.config.json", {});

  assert.equal(config.chainId, "loveriver-entangle-1");
  assert.equal(config.genesis.timestamp, 1797076800000);
  assert.equal(config.p2p.port, 20100);
  assert.equal(config.rpc.port, 8545);
  assert.equal(config.mining.enabled, false);
  assert.deepEqual(
    config.fiat.venues.map((venue) => venue.kind),
    ["coinspot", "kraken", "btcmarkets", "independentreserve"],
  );
});

test("the shipped config applies its genesis allocations", async () => {
  const config = loadConfig("chain.config.json", {});
  assert.equal(config.genesis.allocations.length, 9999);
  const expected = config.genesis.allocations.reduce(
    (sum, allocation) => sum + BigInt(allocation.amount),
    0n,
  );

  const directory = await tempDir();
  config.dataDir = directory;
  config.p2p.port = 0;
  config.rpc.port = 0;
  const chain = await Chain.open(config);
  try {
    assert.equal(chain.height, 0);
    assert.equal(chain.stateView.totalSupply(), expected);
    const first = config.genesis.allocations[0]!;
    const last = config.genesis.allocations[config.genesis.allocations.length - 1]!;
    assert.equal(chain.stateView.balance(first.address), BigInt(first.amount));
    assert.equal(chain.stateView.balance(last.address), BigInt(last.amount));
  } finally {
    await chain.close();
  }
});

test("null maxSupply removes the cap instead of restoring the default", async () => {
  const path = await writeConfig({
    chainId: "loveriver-entangle-test-1",
    genesis: { maxSupply: null },
  });

  const config = loadConfig(path, {});
  assert.equal(config.genesis.maxSupply, undefined);
});

test("the shipped config has fees on with the fee wallets, and the fork uses them", async () => {
  const config = loadConfig("chain.config.json", {});

  assert.equal(config.fees.enabled, true, "the protocol fee is on in the shipped config");
  assert.equal(config.fees.wallets.nightowl, "flVJQT4j2KRW64QheBs3EqBcvARE6YCnJESo");
  assert.equal(config.fees.wallets.zpc, "flVDRxtnQBehp3CtM4rewwfaUna317fZjDSX");

  config.dataDir = await tempDir();
  config.p2p.port = 0;
  config.rpc.port = 0;
  const chain = await Chain.open(config);

  try {
    const legacy = chain.feePolicyAt(172_799);
    if (!legacy || legacy.mode === "split") {
      throw new Error("expected the legacy surcharge policy before block 172,800");
    }
    assert.equal(legacy.wallet, config.fees.wallets.nightowl);
    assert.equal(legacy.surcharge, 66_000_000n);
    assert.equal(legacy.activationHeight, 0);
    assert.equal(legacy.burnAddress, undefined, "the shipped config sets no burn address");
    const policy = chain.feePolicyAt(172_800);
    if (!policy || policy.mode !== "split") {
      throw new Error("expected the split fee policy at block 172,800");
    }
    assert.equal(policy.treasury, config.fees.wallets.nightowl);
    assert.equal(policy.minimumFee, 66_000_000n);
    assert.equal(policy.coinMinimumFees.ZPC, 1n);
    assert.equal(policy.coinFeeWallets.ZPC, config.fees.wallets.zpc);
    assert.equal(policy.minerBps, 0);
    assert.equal(policy.treasuryBps, 10_000);
  } finally {
    await chain.close();
  }
});

test("defaultConfig is valid and carries a valid default NIGHTOWL fee wallet", () => {
  const config = defaultConfig();
  assert.doesNotThrow(() => validateConfig(config));
  assert.equal(config.fees.enabled, false);
  assert.equal(isValidAddress(config.fees.wallets.nightowl), true);
  assert.equal(config.fees.burnAddresses.nightowl, undefined);
});

test("requires fees.wallets.nightowl even when legacy fees are off", async () => {
  const path = await writeRawConfig({
    chainId: "loveriver-entangle-test-1",
    fees: { enabled: false, wallets: {} },
  });

  assert.throws(
    () => loadConfig(path, {}),
    /fees\.wallets\.nightowl is required for the NIGHTOWL fee fork/,
  );
});

test("a config file that omits fees.wallets fails validation", async () => {
  for (const body of [
    { chainId: "loveriver-entangle-test-1" },
    { chainId: "loveriver-entangle-test-1", fees: { enabled: false } },
  ]) {
    const path = await writeRawConfig(body);
    assert.throws(
      () => loadConfig(path, {}),
      /fees\.wallets\.nightowl is required for the NIGHTOWL fee fork/,
    );
  }
});

test("accepts valid NIGHTOWL fee and burn addresses", async () => {
  const address = generateKeyPair().address;
  const path = await writeConfig({
    chainId: "loveriver-entangle-test-1",
    fees: {
      enabled: true,
      wallets: { nightowl: address },
      burnAddresses: { nightowl: address },
    },
  });

  const config = loadConfig(path, {});
  assert.equal(config.fees.wallets.nightowl, address);
  assert.equal(config.fees.burnAddresses.nightowl, address);
});

test("rejects an invalid NIGHTOWL fee wallet even when fees are disabled", async () => {
  const path = await writeConfig({
    chainId: "loveriver-entangle-test-1",
    fees: { wallets: { nightowl: `fl${"1".repeat(28)}` } },
  });

  assert.throws(
    () => loadConfig(path, {}),
    /fees\.wallets\.nightowl must be a valid NIGHTOWL address/,
  );
});

test("rejects fee policy fields because the policy is compiled", async () => {
  for (const fees of [
    { activationHeight: 1 },
    { perAsset: "1.00" },
    { evm: { defaultBps: 25, assetBps: { dai: 25 } } },
  ]) {
    const path = await writeConfig({
      chainId: "loveriver-entangle-test-1",
      fees,
    });
    assert.throws(
      () => loadConfig(path, {}),
      /fee policy is compiled into the chain binary/,
    );
  }
});

test("rejects fee policy environment overrides", async () => {
  const path = await writeConfig({ chainId: "loveriver-entangle-test-1" });
  for (const [name, value] of [
    ["CHAIN_FEES_ACTIVATION_HEIGHT", "1"],
    ["CHAIN_FEES_PER_ASSET", "1.00"],
    ["CHAIN_FEES_EVM_DEFAULT_BPS", "25"],
    ["CHAIN_FEES_EVM_ASSET_BPS", JSON.stringify({ dai: 25 })],
  ] as const) {
    assert.throws(
      () => loadConfig(path, { [name]: value }),
      /fee policy is compiled into the chain binary/,
    );
  }
});

test("rejects an invalid NIGHTOWL burn address", async () => {
  const path = await writeConfig({
    chainId: "loveriver-entangle-test-1",
    fees: {
      wallets: { nightowl: generateKeyPair().address },
      burnAddresses: { nightowl: `fl${"1".repeat(28)}` },
    },
  });

  assert.throws(
    () => loadConfig(path, {}),
    /fees\.burnAddresses\.nightowl must be a valid NIGHTOWL address/,
  );
});

test("blank burn addresses load as unset and valid ones are trimmed", async () => {
  const wallet = generateKeyPair().address;
  const burn = generateKeyPair().address;
  const path = await writeConfig({
    chainId: "loveriver-entangle-test-1",
    fees: {
      enabled: true,
      wallets: { nightowl: wallet },
      burnAddresses: { nightowl: "", usdc: "   " },
    },
  });

  const config = loadConfig(path, {});
  assert.deepEqual(config.fees.burnAddresses, {});

  const fromEnv = loadConfig(path, {
    CHAIN_FEES_BURN_ADDRESSES: JSON.stringify({ nightowl: "", usdc: "  " }),
  });
  assert.deepEqual(fromEnv.fees.burnAddresses, {});

  for (const blank of ["", "   "]) {
    assert.deepEqual(loadConfig(path, { CHAIN_FEES_BURN_ADDRESSES: blank }).fees.burnAddresses, {});
  }

  const configured = await writeConfig({
    chainId: "loveriver-entangle-test-1",
    fees: {
      enabled: true,
      wallets: { nightowl: wallet },
      burnAddresses: { nightowl: burn },
    },
  });
  assert.deepEqual(loadConfig(configured, { CHAIN_FEES_BURN_ADDRESSES: "" }).fees.burnAddresses, {});

  const spaced = loadConfig(
    await writeConfig({
      chainId: "loveriver-entangle-test-1",
      fees: {
        enabled: true,
        wallets: { nightowl: wallet },
        burnAddresses: { nightowl: `  ${burn}  `, NIGHTOWL: `  ${burn}  ` },
      },
    }),
    {},
  );
  assert.equal(spaced.fees.burnAddresses.nightowl, burn);
  assert.equal(spaced.fees.burnAddresses.NIGHTOWL, burn);
});

test("accepts valid EVM fee and burn addresses", async () => {
  const path = await writeConfig({
    chainId: "loveriver-entangle-test-1",
    fees: {
      wallets: {
        eth: "0x00000000000000000000000000000000000000aa",
        usdc: "0x00000000000000000000000000000000000000bb",
      },
      burnAddresses: {
        eth: "0x00000000000000000000000000000000000000cc",
        usdc: "0x00000000000000000000000000000000000000dd",
      },
    },
  });

  const config = loadConfig(path, {});
  assert.equal(config.fees.wallets.usdc, "0x00000000000000000000000000000000000000bb");
  assert.equal(
    config.fees.burnAddresses.usdc,
    "0x00000000000000000000000000000000000000dd",
  );
});

test("preserves a checksummed EVM fee address", async () => {
  const address = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
  const path = await writeConfig({
    chainId: "loveriver-entangle-test-1",
    fees: { wallets: { usdc: address } },
  });

  const config = loadConfig(path, {});
  assert.equal(config.fees.wallets.usdc, address);
});

test("rejects an EVM fee address with a bad checksum", async () => {
  const path = await writeConfig({
    chainId: "loveriver-entangle-test-1",
    fees: { wallets: { usdc: "0x5AAeb6053F3E94C9b9A09f33669435E7Ef1BeAed" } },
  });

  assert.throws(
    () => loadConfig(path, {}),
    /fees\.wallets\.usdc must be a valid EVM address/,
  );
});

test("normalizes fee-wallet keys to lowercase", async () => {
  const nightowl = generateKeyPair().address;
  const usdc = "0x00000000000000000000000000000000000000bb";
  const path = await writeConfig({
    chainId: "loveriver-entangle-test-1",
    fees: { wallets: { NiGhToWl: nightowl, UsDc: usdc } },
  });

  const config = loadConfig(path, {});
  assert.deepEqual(Object.keys(config.fees.wallets).sort(), ["nightowl", "usdc"]);
  assert.equal(config.fees.wallets.nightowl, nightowl);
  assert.equal(config.fees.wallets.usdc, usdc);
});

test("rejects fee-wallet keys that collide after lowercasing", async () => {
  const path = await writeConfig({
    chainId: "loveriver-entangle-test-1",
    fees: {
      wallets: {
        nightowl: generateKeyPair().address,
        NIGHTOWL: generateKeyPair().address,
      },
    },
  });

  assert.throws(
    () => loadConfig(path, {}),
    /fees\.wallets has duplicate asset code nightowl after lowercasing/,
  );
});

test("requires a fee wallet for every genesis coin", async () => {
  const holder = generateKeyPair().address;
  const path = await writeConfig({
    chainId: "loveriver-entangle-test-1",
    genesis: {
      coins: [
        {
          symbol: "ZPC",
          name: "ZipCoin",
          decimals: 0,
          allocations: [{ address: holder, amount: "1" }],
        },
      ],
    },
    fees: { wallets: { nightowl: generateKeyPair().address } },
  });

  assert.throws(
    () => loadConfig(path, {}),
    /fees\.wallets\.zpc is required for genesis coin ZPC/,
  );
});

test("CHAIN_FEES_WALLETS merges overrides into file fee wallets", async () => {
  const holder = generateKeyPair().address;
  const nightowl = generateKeyPair().address;
  const zpc = generateKeyPair().address;
  const replacement = generateKeyPair().address;
  const path = await writeConfig({
    chainId: "loveriver-entangle-test-1",
    genesis: {
      coins: [
        {
          symbol: "ZPC",
          name: "ZipCoin",
          decimals: 0,
          allocations: [{ address: holder, amount: "1" }],
        },
      ],
    },
    fees: { wallets: { nightowl } },
  });

  const merged = loadConfig(path, {
    CHAIN_FEES_WALLETS: JSON.stringify({ ZPC: zpc }),
  });
  assert.equal(merged.fees.wallets.nightowl, nightowl, "the file wallet stays");
  assert.equal(merged.fees.wallets.zpc, zpc, "the env override adds the missing coin wallet");

  const replaced = loadConfig(path, {
    CHAIN_FEES_WALLETS: JSON.stringify({ NIGHTOWL: replacement, ZPC: zpc }),
  });
  assert.equal(replaced.fees.wallets.nightowl, replacement, "an uppercase env key overrides the lowercase file key");
  assert.equal(replaced.fees.wallets.zpc, zpc);
  assert.deepEqual(Object.keys(replaced.fees.wallets).sort(), ["nightowl", "zpc"]);
});

test("rejects an invalid EVM fee wallet", async () => {
  const path = await writeConfig({
    chainId: "loveriver-entangle-test-1",
    fees: { wallets: { usdc: "0x1234" } },
  });

  assert.throws(
    () => loadConfig(path, {}),
    /fees\.wallets\.usdc must be a valid EVM address/,
  );
});

test("rejects an invalid EVM burn address", async () => {
  const path = await writeConfig({
    chainId: "loveriver-entangle-test-1",
    fees: { burnAddresses: { usdc: "not-an-evm-address" } },
  });

  assert.throws(
    () => loadConfig(path, {}),
    /fees\.burnAddresses\.usdc must be a valid EVM address/,
  );
});

test("allows BTC and AUD disclosure fee addresses", async () => {
  const path = await writeConfig({
    chainId: "loveriver-entangle-test-1",
    fees: {
      wallets: { btc: "bc1qexample", aud: "AU00-0000" },
      burnAddresses: { btc: "bc1qburn", aud: "AU00-BURN" },
    },
  });

  const config = loadConfig(path, {});
  assert.equal(config.fees.wallets.btc, "bc1qexample");
  assert.equal(config.fees.burnAddresses.aud, "AU00-BURN");
});

test("environment overrides win over the file", async () => {
  const path = await writeConfig({ chainId: "loveriver-entangle-test-1" });
  const config = loadConfig(path, {
    CHAIN_P2P_PORT: "21000",
    CHAIN_RPC_PORT: "8600",
    CHAIN_MINE: "1",
    CHAIN_P2P_PEERS: "10.0.0.1:20100, 10.0.0.2:20100",
    CHAIN_P2P_DENY: "127.0.0.1, aaaabbbbccccdddd",
  });

  assert.equal(config.p2p.port, 21000);
  assert.equal(config.rpc.port, 8600);
  assert.equal(config.mining.enabled, true);
  assert.deepEqual(config.p2p.peers, ["10.0.0.1:20100", "10.0.0.2:20100"]);
  assert.deepEqual(config.p2p.deny, ["127.0.0.1", "aaaabbbbccccdddd"]);
});

test("fiat venues come from config instead of a fixed pair", async () => {
  const path = await writeConfig({
    chainId: "loveriver-entangle-test-1",
    fiat: {
      venues: [
        { name: "alpha", kind: "coinspot", url: "https://alpha.test/latest" },
        {
          name: "beta",
          kind: "generic",
          url: "https://beta.test/ticker",
          mapping: { prices: "data", bid: "buy", ask: "sell", last: "last" },
        },
      ],
    },
  });

  const config = loadConfig(path, {});
  assert.deepEqual(
    config.fiat.venues.map((venue) => [venue.name, venue.kind, venue.url]),
    [
      ["alpha", "coinspot", "https://alpha.test/latest"],
      ["beta", "generic", "https://beta.test/ticker"],
    ],
  );
  assert.equal(config.fiat.venues[1]!.mapping?.ask, "sell");
});

test("chain key aliases are configurable from the file and environment", async () => {
  const path = await writeConfig({
    chainId: "loveriver-entangle-test-1",
    fiat: { chainKeys: { custom: 777 } },
  });
  assert.equal(loadConfig(path, {}).fiat.chainKeys.custom, 777);
  assert.equal(
    loadConfig(path, { CHAIN_FIAT_CHAIN_KEYS: JSON.stringify({ custom: 888 }) }).fiat.chainKeys.custom,
    888,
  );
});

test("a config with only the legacy URLs still has all default venues", async () => {
  const path = await writeConfig({
    chainId: "loveriver-entangle-test-1",
    fiat: {
      pricesUrl: "https://legacy-coinspot.test/latest",
      krakenUrl: "https://legacy-kraken.test/0/public",
    },
  });

  const config = loadConfig(path, {});
  assert.deepEqual(
    config.fiat.venues.map((venue) => [venue.name, venue.kind, venue.url]),
    [
      ["coinspot", "coinspot", "https://legacy-coinspot.test/latest"],
      ["kraken", "kraken", "https://legacy-kraken.test/0/public"],
      ["btcmarkets", "btcmarkets", "https://api.btcmarkets.net"],
      ["independentreserve", "independentreserve", "https://api.independentreserve.com"],
    ],
  );
});

test("an explicit venue list does not pick up the BTC Markets or Independent Reserve defaults", async () => {
  const path = await writeConfig({
    chainId: "loveriver-entangle-test-1",
    fiat: {
      venues: [
        { name: "coinspot", kind: "coinspot", url: "https://coinspot.test/latest" },
        { name: "kraken", kind: "kraken", url: "https://kraken.test/0/public" },
      ],
    },
  });

  const config = loadConfig(path, {});
  const kinds = configuredFiatVenues(config.fiat).map((venue) => venue.kind);
  assert.deepEqual(kinds, ["coinspot", "kraken"]);
  assert.equal(kinds.includes("btcmarkets"), false);
  assert.equal(kinds.includes("independentreserve"), false);
});

test("AVAX reaches the book through the default venue fallback", async () => {
  const path = await writeConfig({ chainId: "loveriver-entangle-test-1" });
  const config = loadConfig(path, {});
  const fetchImpl = async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("coinspot.com.au")) {
      return new Response(
        JSON.stringify({ status: "ok", prices: { btc: { bid: "90000", ask: "90100" } } }),
        { status: 200 },
      );
    }
    if (url.includes("AssetPairs")) {
      return new Response(
        JSON.stringify({
          error: [],
          result: { XBTAUD: { quote: "ZAUD", wsname: "XBT/AUD" } },
        }),
        { status: 200 },
      );
    }
    if (url.includes("Ticker")) {
      return new Response(
        JSON.stringify({ error: [], result: { XBTAUD: { a: ["90100"], b: ["90000"], c: ["90050"] } } }),
        { status: 200 },
      );
    }
    if (url.includes("GetMarketSummary")) {
      return new Response(
        JSON.stringify({
          PrimaryCurrencyCode: "Avax",
          CurrentHighestBidPrice: 9.7,
          CurrentLowestOfferPrice: 9.95,
          LastPrice: 9.8,
        }),
        { status: 200 },
      );
    }
    if (url.includes("/v3/markets/tickers")) {
      return new Response(
        JSON.stringify([{ marketId: "AVAX-AUD", bestBid: "9.8", bestAsk: "9.92", lastPrice: "9.82" }]),
        { status: 200 },
      );
    }
    if (url.includes("/v3/markets")) {
      return new Response(
        JSON.stringify([{ marketId: "AVAX-AUD", baseAssetName: "AVAX", quoteAssetName: "AUD", status: "Online" }]),
        { status: 200 },
      );
    }
    throw new Error(`unexpected ${url}`);
  };

  const source = fiatPriceSource(config.fiat, fetchImpl, () => 1_000);
  const result = await source();
  assert.ok(!(result instanceof Map));
  assert.equal(result.book.get("avax")?.[0]?.source, "btcmarkets");
  assert.deepEqual(result.warnings, []);
});

test("CHAIN_FIAT_VENUES replaces the list and legacy URL env still updates a matching adapter", async () => {
  const path = await writeConfig({
    chainId: "loveriver-entangle-test-1",
    fiat: { venues: [{ name: "old", kind: "coinspot", url: "https://old.test/latest" }] },
  });

  const fromEnv = loadConfig(path, {
    CHAIN_FIAT_VENUES: JSON.stringify([
      { name: "new", kind: "generic", url: "https://new.test/ticker" },
    ]),
  });
  assert.deepEqual(fromEnv.fiat.venues.map((venue) => venue.name), ["new"]);

  const fromLegacyEnv = loadConfig(path, {
    CHAIN_FIAT_PRICES_URL: "https://replacement.test/latest",
  });
  assert.equal(fromLegacyEnv.fiat.venues[0]!.url, "https://replacement.test/latest");
});

test("rejects a duplicate or unsupported fiat venue", async () => {
  const duplicate = await writeConfig({
    chainId: "loveriver-entangle-test-1",
    fiat: {
      venues: [
        { name: "one", kind: "coinspot", url: "https://one.test/latest" },
        { name: "one", kind: "generic", url: "https://one.test/ticker" },
      ],
    },
  });
  assert.throws(() => loadConfig(duplicate, {}), /duplicate name one/);

  const unsupported = await writeConfig({
    chainId: "loveriver-entangle-test-1",
    fiat: { venues: [{ name: "one", kind: "unknown", url: "https://one.test" }] },
  });
  assert.throws(
    () => loadConfig(unsupported, {}),
    /kind must be coinspot, kraken, btcmarkets, independentreserve or generic/,
  );

  const reserved = await writeConfig({
    chainId: "loveriver-entangle-test-1",
    fiat: { venues: [{ name: "aud", kind: "coinspot", url: "https://aud.test/latest" }] },
  });
  assert.throws(() => loadConfig(reserved, {}), /name aud is reserved/);
});

test("Independent Reserve requires its symbol list", async () => {
  const path = await writeConfig({
    chainId: "loveriver-entangle-test-1",
    fiat: {
      venues: [
        { name: "ir", kind: "independentreserve", url: "https://api.independentreserve.com" },
      ],
    },
  });
  assert.throws(() => loadConfig(path, {}), /symbols is required for independentreserve/);
});

test("asset decimals must be known symbols with valid decimal counts", async () => {
  const badSymbol = await writeConfig({
    chainId: "loveriver-entangle-test-1",
    fiat: { assetDecimals: { "not a symbol": 8 } },
  });
  assert.throws(() => loadConfig(badSymbol, {}), /assetDecimals keys/);

  const badDecimals = await writeConfig({
    chainId: "loveriver-entangle-test-1",
    fiat: { assetDecimals: { btc: 37 } },
  });
  assert.throws(() => loadConfig(badDecimals, {}), /assetDecimals\.btc must be an integer from 0 to 36/);
});

test("additional aggregator endpoints are bounded and must be HTTP URLs", async () => {
  const bad = await writeConfig({
    chainId: "loveriver-entangle-test-1",
    fiat: { aggregatorUrls: ["ftp://aggregator.test"] },
  });
  assert.throws(() => loadConfig(bad, {}), /aggregatorUrls\[0\] must be an http\(s\) URL/);

  const tooMany = await writeConfig({
    chainId: "loveriver-entangle-test-1",
    fiat: { aggregatorUrls: Array.from({ length: 6 }, (_, index) => `https://a${index}.test`) },
  });
  assert.throws(() => loadConfig(tooMany, {}), /at most 5 URLs/);
});

test("the independent Velora fallback is configurable and can be disabled", async () => {
  const path = await writeConfig({ chainId: "loveriver-entangle-test-1" });
  assert.equal(loadConfig(path, {}).fiat.veloraUrl, "https://api.velora.xyz");
  assert.equal(loadConfig(path, { CHAIN_FIAT_VELORA_URL: "off" }).fiat.veloraUrl, null);
  assert.equal(loadConfig(path, { CHAIN_FIAT_VELORA_URL: "" }).fiat.veloraUrl, null);

  const custom = loadConfig(path, {
    CHAIN_FIAT_VELORA_URL: "https://velora.test",
    CHAIN_FIAT_VELORA_PARTNER: "fiat-desk",
  });
  assert.equal(custom.fiat.veloraUrl, "https://velora.test");
  assert.equal(custom.fiat.veloraPartner, "fiat-desk");

  const invalid = await writeConfig({
    chainId: "loveriver-entangle-test-1",
    fiat: { veloraUrl: "ftp://velora.test" },
  });
  assert.throws(() => loadConfig(invalid, {}), /veloraUrl must be an http\(s\) URL or null/);
});

test("QuickSwap V2 RPC URLs and token addresses are configurable", async () => {
  const path = await writeConfig({ chainId: "loveriver-entangle-test-1" });
  const defaults = loadConfig(path, {});
  assert.deepEqual(defaults.fiat.quickSwapRpcUrls, {});
  assert.deepEqual(defaults.fiat.quickSwapTokens, {});

  const token = "0x1111111111111111111111111111111111111111";
  const config = loadConfig(path, {
    CHAIN_FIAT_QUICKSWAP_RPC_URLS: JSON.stringify({ "137": "https://polygon-rpc.test" }),
    CHAIN_FIAT_QUICKSWAP_TOKENS: JSON.stringify({ "137:NIGHTOWL": token }),
  });
  assert.deepEqual(config.fiat.quickSwapRpcUrls, { "137": "https://polygon-rpc.test" });
  assert.deepEqual(config.fiat.quickSwapTokens, { "137:NIGHTOWL": token });

  await assert.rejects(
    async () => loadConfig(path, { CHAIN_FIAT_QUICKSWAP_RPC_URLS: "not json" }),
    /CHAIN_FIAT_QUICKSWAP_RPC_URLS is not valid JSON/,
  );
  await assert.rejects(
    async () => loadConfig(path, { CHAIN_FIAT_QUICKSWAP_TOKENS: "not json" }),
    /CHAIN_FIAT_QUICKSWAP_TOKENS is not valid JSON/,
  );

  const badUrl = await writeConfig({
    chainId: "loveriver-entangle-test-1",
    fiat: { quickSwapRpcUrls: { "137": "ftp://polygon-rpc.test" } },
  });
  await assert.rejects(
    async () => loadConfig(badUrl, {}),
    /quickSwapRpcUrls\.137 must be an http\(s\) URL/,
  );

  const badChain = await writeConfig({
    chainId: "loveriver-entangle-test-1",
    fiat: { quickSwapRpcUrls: { polygon: "https://polygon-rpc.test" } },
  });
  await assert.rejects(
    async () => loadConfig(badChain, {}),
    /quickSwapRpcUrls\.polygon must use a positive numeric chain id/,
  );

  const badKey = await writeConfig({
    chainId: "loveriver-entangle-test-1",
    fiat: { quickSwapTokens: { NIGHTOWL: token } },
  });
  await assert.rejects(
    async () => loadConfig(badKey, {}),
    /quickSwapTokens\.NIGHTOWL key must be chainId:SYMBOL/,
  );

  const badAddress = await writeConfig({
    chainId: "loveriver-entangle-test-1",
    fiat: { quickSwapTokens: { "137:NIGHTOWL": "not-an-address" } },
  });
  await assert.rejects(
    async () => loadConfig(badAddress, {}),
    /quickSwapTokens\.137:NIGHTOWL must be a valid EVM address/,
  );
});

test("a malformed fiat object is a config error, not a crash", async () => {
  const path = await writeConfig({ chainId: "loveriver-entangle-test-1", fiat: null });
  assert.throws(() => loadConfig(path, { CHAIN_FIAT_PRICES_URL: "https://legacy.test/latest" }), /fiat must be an object/);
});

test("a malformed venue is a config error even with a legacy URL env", async () => {
  const path = await writeConfig({
    chainId: "loveriver-entangle-test-1",
    fiat: { venues: [null] },
  });
  assert.throws(
    () => loadConfig(path, { CHAIN_FIAT_PRICES_URL: "https://legacy.test/latest" }),
    /fiat\.venues\[0\] must be an object/,
  );
});

test("an explicit venue list does not require the unused legacy URLs", async () => {
  const path = await writeConfig({
    chainId: "loveriver-entangle-test-1",
    fiat: {
      venues: [{ name: "only", kind: "generic", url: "https://only.test/ticker" }],
      pricesUrl: "",
      krakenUrl: "",
    },
  });
  const config = loadConfig(path, {});
  assert.equal(config.fiat.venues[0]!.url, "https://only.test/ticker");
});

test("CHAIN_FIAT_VENUES reaches the price source", async () => {
  const path = await writeConfig({ chainId: "loveriver-entangle-test-1" });
  const config = loadConfig(path, {
    CHAIN_FIAT_VENUES: JSON.stringify([
      { name: "env-venue", kind: "generic", url: "https://env.test/ticker" },
    ]),
  });
  const source = fiatPriceSource(
    config.fiat,
    async () =>
      new Response(JSON.stringify({ btc: { bid: "90000", ask: "90100" } }), { status: 200 }),
    () => 1_000,
  );

  const result = await source();
  assert.ok(!(result instanceof Map));
  assert.equal(result.book.get("btc")?.[0]?.source, "env-venue");
});

test("rejects malformed CHAIN_FIAT_VENUES JSON", async () => {
  const path = await writeConfig({ chainId: "loveriver-entangle-test-1" });
  assert.throws(
    () => loadConfig(path, { CHAIN_FIAT_VENUES: "not json" }),
    /CHAIN_FIAT_VENUES is not valid JSON/,
  );
});

test("rejects an empty peer deny entry", async () => {
  const path = await writeConfig({ chainId: "loveriver-entangle-test-1", p2p: { deny: [""] } });

  assert.throws(() => loadConfig(path, {}), /p2p\.deny/);
});
