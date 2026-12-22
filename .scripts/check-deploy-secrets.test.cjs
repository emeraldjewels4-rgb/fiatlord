const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { join } = require("node:path");
const { test } = require("node:test");
const { check, parseArgs } = require("./check-deploy-secrets.cjs");

const script = join(__dirname, "check-deploy-secrets.cjs");

function run(args, env = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, ...env },
    timeout: 10_000,
  });
}

const CONTRACT_VALUES = {
  DEPLOYER_PRIVATE_KEY: "0xsecret-deployer-key-value-1234567890",
  ARBITRUM_ONE_RPC_URL: "https://user:pass@rpc.example.invalid/key",
  CONFIRM_MAINNET: "1",
  ASSET_TOKEN_OWNER: "0x1111111111111111111111111111111111111111",
  ASSET_TOKEN_FEE_WALLET: "0x2222222222222222222222222222222222222222",
  METAKAKOON_NAME: "MetaKakoon",
  METAKAKOON_SYMBOL: "MKK",
  METAKAKOON_FEE_WALLET: "0x3333333333333333333333333333333333333333",
  METAKAKOON_TREASURY: "0x4444444444444444444444444444444444444444",
  METAKAKOON_LIQUIDITY: "0x5555555555555555555555555555555555555555",
  METAKAKOON_ADMINS: "0x6666666666666666666666666666666666666666",
  METAKAKOON_EPOCH: "2026-01-01",
};

test("with no secrets it lists the missing names and exits 0", () => {
  const result = run(["--group", "contracts"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /MISSING\s+DEPLOYER_PRIVATE_KEY/);
  assert.match(result.stdout, /MISSING\s+ASSET_TOKEN_OWNER/);
  assert.match(result.stdout, /MISSING\s+METAKAKOON_ADMINS/);
  assert.match(result.stdout, /Summary: 12 missing, 0 set/);
});

test("it never prints secret values, even when every secret is set", () => {
  const result = run(["--group", "contracts", "--fail-on-missing"], CONTRACT_VALUES);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Summary: 0 missing, 12 set/);
  const sensitive = [
    CONTRACT_VALUES.DEPLOYER_PRIVATE_KEY,
    CONTRACT_VALUES.ARBITRUM_ONE_RPC_URL,
    CONTRACT_VALUES.ASSET_TOKEN_OWNER,
    CONTRACT_VALUES.ASSET_TOKEN_FEE_WALLET,
    CONTRACT_VALUES.METAKAKOON_FEE_WALLET,
    CONTRACT_VALUES.METAKAKOON_TREASURY,
    CONTRACT_VALUES.METAKAKOON_LIQUIDITY,
    CONTRACT_VALUES.METAKAKOON_ADMINS,
  ];
  for (const value of sensitive) {
    assert.equal(result.stdout.includes(value), false, `output must not contain a value`);
  }
  assert.equal(result.stdout.includes("rpc.example.invalid"), false);
  assert.equal(result.stdout.includes("secret-deployer-key"), false);
});

test("--fail-on-missing returns 1 when a required secret is absent", () => {
  const result = run(["--group", "contracts", "--fail-on-missing"], {});
  assert.equal(result.status, 1);
  assert.match(result.stdout, /MISSING\s+DEPLOYER_PRIVATE_KEY/);
});

test("CONFIRM_MAINNET is missing unless its value is exactly 1", () => {
  assert.equal(
    check({ CONFIRM_MAINNET: "0" }, ["contracts"]).groups.contracts.missing.some((name) =>
      name.startsWith("CONFIRM_MAINNET"),
    ),
    true,
  );
  assert.equal(
    check({ CONFIRM_MAINNET: "1" }, ["contracts"]).groups.contracts.present.some((name) =>
      name.startsWith("CONFIRM_MAINNET"),
    ),
    true,
  );
});

test("JSON output contains names only and no values", () => {
  const result = run(["--group", "contracts", "--json"], CONTRACT_VALUES);
  assert.equal(result.status, 0, result.stderr);
  const body = JSON.parse(result.stdout);
  assert.equal(body.ok, true);
  assert.equal(body.missingCount, 0);
  assert.equal(body.groups.contracts.present.length, 12);
  assert.equal(result.stdout.includes(CONTRACT_VALUES.DEPLOYER_PRIVATE_KEY), false);
  assert.equal(result.stdout.includes("rpc.example.invalid"), false);
});

test("SSH groups check the profile prefix and any auth option", () => {
  const windows = check(
    { WIN_SSH_HOST: "host", WIN_SSH_USER: "user", WIN_SSH_PRIVATE_KEY: "key" },
    ["ssh-windows"],
  );
  assert.equal(windows.ok, true);
  const linux = check({ LINUX_SSH_HOST: "host", LINUX_SSH_USER: "user" }, ["ssh-linux"]);
  assert.equal(linux.ok, false);
  assert.ok(linux.groups["ssh-linux"].missing.some((name) => name.includes("SSH_PASSWORD")));
});

test("unknown group or option is rejected without reading the environment", () => {
  assert.throws(() => parseArgs(["--group", "nope"]), /unknown group/);
  assert.throws(() => parseArgs(["--bad"]), /unknown option/);
  assert.equal(parseArgs(["--help"]).help, true);
});
