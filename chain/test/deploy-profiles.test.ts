import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHAIN_DIR = new URL("..", import.meta.url).pathname;
const DEPLOY_DIR = join(CHAIN_DIR, "deploy");

function render(profile: string, extra: string[] = []): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(
    process.execPath,
    ["deploy/profile-render.mjs", "--profile", profile, "--json", ...extra],
    { cwd: CHAIN_DIR, encoding: "utf8" },
  );
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

test("profile dry-run renders separate paths, ports, users and unit names", () => {
  const rendered = ["entangle", "ember", "tide"].map((profile) => {
    const result = render(profile);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).profile;
  });

  assert.deepEqual(rendered.map((p) => p.chainId), [
    "loveriver-entangle-1",
    "loveriver-ember-1",
    "loveriver-tide-1",
  ]);
  for (const field of [
    "serviceUser",
    "installDir",
    "dataDir",
    "feeDir",
    "envFile",
    "backupDir",
    "minerKey",
    "configFile",
    "redisPrefix",
    "nodeUnit",
    "feeUnit",
    "feeTimer",
  ]) {
    const values = rendered.map((p) => p[field]);
    assert.equal(new Set(values).size, 3, `${field} must differ for each profile`);
  }
  const ports = rendered.flatMap((p) => [p.p2pPort, p.rpcPort, p.evmPort]);
  assert.equal(new Set(ports).size, ports.length, "profile ports must not collide");
  assert.deepEqual(rendered.map((p) => p.explorerBasePath), ["/", "/ember/", "/tide/"]);
});

test("profile dry-run is read-only and lists files and units", () => {
  const before = readdirSync(join(CHAIN_DIR, "deploy")).sort();
  const result = render("ember");
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.dryRun, true);
  assert.deepEqual(output.writes, []);
  assert.deepEqual(output.starts, []);
  assert.equal(output.profile.chainId, "loveriver-ember-1");
  assert.ok(output.files.includes("chain/ember.config.json"));
  assert.deepEqual(output.units, [
    "loveriver-ember.service",
    "loveriver-ember-fee-burn.service",
    "loveriver-ember-fee-burn.timer",
  ]);
  assert.equal(output.env.CHAIN_RPC_PORT, "8555");
  assert.equal(output.env.CHAIN_P2P_PORT, "20110");
  assert.equal(output.env.CHAIN_EVM_RPC_ENABLED, "0");
  assert.equal(output.env.CHAIN_RATE_LIMIT_REDIS_PREFIX, "loveriver:ratelimit:ember");
  assert.deepEqual(readdirSync(join(CHAIN_DIR, "deploy")).sort(), before);
});

test("profile preflight finds every template and rejects unknown profiles", () => {
  for (const profile of ["entangle", "ember", "tide"]) {
    const result = render(profile, ["--preflight"]);
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.preflight.ok, true, output.preflight.missing.join(", "));
    assert.equal(output.preflight.checks.every((check: { exists: boolean }) => check.exists), true);
  }
  const unknown = render("other");
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /unknown profile/);
});

test("Ember and Tide templates use their own users, paths, ports and units", () => {
  for (const [profile, port, evmPort, symbol] of [
    ["ember", "8555", "8556", "EMBR"],
    ["tide", "8565", "8566", "TIDE"],
  ] as const) {
    const service = readFileSync(join(DEPLOY_DIR, `loveriver-${profile}.service`), "utf8");
    const fee = readFileSync(join(DEPLOY_DIR, `loveriver-${profile}-fee-burn.service`), "utf8");
    const timer = readFileSync(join(DEPLOY_DIR, `loveriver-${profile}-fee-burn.timer`), "utf8");
    const env = readFileSync(join(DEPLOY_DIR, `loveriver-${profile}.env.example`), "utf8");
    assert.match(service, new RegExp(`User=loveriver-${profile}\\b`));
    assert.match(service, new RegExp(`WorkingDirectory=/opt/loveriver-${profile}/chain`));
    assert.match(service, new RegExp(`CHAIN_CONFIG=/opt/loveriver-${profile}/chain/${profile}\\.config\\.json`));
    assert.match(fee, new RegExp(`CHAIN_RPC_PORT=${port}\\b`));
    assert.match(timer, new RegExp(`Unit=loveriver-${profile}-fee-burn\\.service`));
    assert.match(env, new RegExp(`CHAIN_P2P_PORT=201${profile === "ember" ? "10" : "20"}\\b`));
    assert.match(env, new RegExp(`CHAIN_EVM_RPC_PORT=${evmPort}\\b`));
    assert.match(env, new RegExp(`${symbol}`));
    assert.doesNotMatch(service, /loveriver-entangle/);
    assert.doesNotMatch(env, /loveriver-entangle/);
  }
});

test("bootstrap-vps.sh dry-run plans every profile without touching Entangle", () => {
  const expected = [
    ["entangle", "loveriver-entangle", "/opt/loveriver-entangle", "20100", "8545", "loveriver-entangle.service", "chain.config.json"],
    ["ember", "loveriver-ember", "/opt/loveriver-ember", "20110", "8555", "loveriver-ember.service", "ember.config.json"],
    ["tide", "loveriver-tide", "/opt/loveriver-tide", "20120", "8565", "loveriver-tide.service", "tide.config.json"],
  ] as const;
  for (const [profile, user, installDir, p2p, rpc, unit, configName] of expected) {
    const result = spawnSync("bash", ["deploy/bootstrap-vps.sh", "--profile", profile, "--dry-run"], {
      cwd: CHAIN_DIR,
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`profile ${profile}: loveriver-${profile}-1`));
    assert.match(result.stdout, new RegExp(`user ${user}`));
    assert.match(result.stdout, new RegExp(`install ${installDir}`));
    assert.match(result.stdout, new RegExp(`ports p2p ${p2p}, api ${rpc}`));
    assert.match(result.stdout, new RegExp(`unit ${unit}`));
    assert.match(result.stdout, new RegExp(`config ${installDir}/chain/${configName}`));
    assert.match(result.stdout, /writes: \[\]/);
    assert.match(result.stdout, /starts: \[\]/);
    assert.match(result.stdout, /snapshot none/);
    if (profile !== "entangle") {
      assert.doesNotMatch(result.stdout, /loveriver-entangle/);
      assert.match(result.stdout, /must exist before install/);
      assert.match(result.stdout, /\/usr\/local\/bin\/loveriver-ember-fusion|\/usr\/local\/bin\/loveriver-tide-fusion/);
    }
  }
});

test("bootstrap-vps.sh rejects unknown profiles and Entangle path collisions", () => {
  const unknown = spawnSync("bash", ["deploy/bootstrap-vps.sh", "--profile", "other", "--dry-run"], {
    cwd: CHAIN_DIR,
    encoding: "utf8",
  });
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /unknown profile other/);

  const collision = spawnSync("bash", ["deploy/bootstrap-vps.sh", "--profile", "ember", "--dry-run"], {
    cwd: CHAIN_DIR,
    encoding: "utf8",
    env: { ...process.env, INSTALL_DIR: "/opt/loveriver-entangle" },
  });
  assert.equal(collision.status, 1);
  assert.match(collision.stderr, /profile ember requires INSTALL_DIR=\/opt\/loveriver-ember/);

  const fusionCollision = spawnSync("bash", ["deploy/bootstrap-vps.sh", "--profile", "tide", "--dry-run"], {
    cwd: CHAIN_DIR,
    encoding: "utf8",
    env: { ...process.env, FUSION_BIN: "/usr/local/bin/loveriver-fusion" },
  });
  assert.equal(fusionCollision.status, 1);
  assert.match(fusionCollision.stderr, /profile tide requires FUSION_BIN=\/usr\/local\/bin\/loveriver-tide-fusion/);
});

test("deploy-remote.sh accepts profiles and passes the selected profile to bootstrap", () => {
  const help = spawnSync("bash", ["deploy/deploy-remote.sh", "--help"], {
    cwd: CHAIN_DIR,
    encoding: "utf8",
  });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--profile NAME\s+Chain profile: entangle, ember or tide/);
  assert.match(help.stdout, /restores only that profile's checkout, units and service/);

  const unknown = spawnSync("bash", ["deploy/deploy-remote.sh", "--profile", "other", "user@host"], {
    cwd: CHAIN_DIR,
    encoding: "utf8",
  });
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /unknown profile other/);

  const script = readFileSync(join(DEPLOY_DIR, "deploy-remote.sh"), "utf8");
  assert.match(script, /REMOTE_ENV="UPDATE_ONLY=1 PROFILE=\$\(quote "\$\{PROFILE\}"\)/);

  const snapshotDryRun = spawnSync(
    "bash",
    ["deploy/bootstrap-vps.sh", "--profile", "ember", "--dry-run"],
    { cwd: CHAIN_DIR, encoding: "utf8", env: { ...process.env, SNAPSHOT_DIR: "/tmp/ember-snapshot" } },
  );
  assert.equal(snapshotDryRun.status, 0, snapshotDryRun.stderr);
  assert.match(snapshotDryRun.stdout, /snapshot \/tmp\/ember-snapshot/);

  const snapshotUpdate = spawnSync(
    "bash",
    ["deploy/bootstrap-vps.sh", "--profile", "ember"],
    {
      cwd: CHAIN_DIR,
      encoding: "utf8",
      env: { ...process.env, UPDATE_ONLY: "1", SNAPSHOT_DIR: "/tmp/ember-snapshot" },
    },
  );
  assert.equal(snapshotUpdate.status, 1);
  assert.match(snapshotUpdate.stderr, /SNAPSHOT_DIR is only supported on a full install/);

  const bootstrap = readFileSync(join(DEPLOY_DIR, "bootstrap-vps.sh"), "utf8");
  assert.match(bootstrap, /restore_previous_checkout\(\)/);
  assert.match(bootstrap, /node scripts\/snapshot\.mjs/);
  assert.match(bootstrap, /--config "\$\{INSTALL_DIR\}\/\$\{CONFIG_REL\}"/);
  assert.match(bootstrap, /install -m 0644 "\$\{INSTALL_DIR\}\/chain\/deploy\/\$\{PROFILE_NODE_UNIT\}" "\/etc\/systemd\/system\/\$\{PROFILE_NODE_UNIT\}"/);
  assert.match(bootstrap, /systemctl restart "\$\{PROFILE_NODE_UNIT\}"/);
  assert.match(bootstrap, /systemctl enable --now "\$\{PROFILE_FEE_TIMER\}"/);
});

test("seed-preflight.sh reads the selected profile instead of refusing it", () => {
  const seed = spawnSync("bash", ["deploy/seed-preflight.sh", "--profile", "tide"], {
    cwd: CHAIN_DIR,
    encoding: "utf8",
  });
  assert.notEqual(seed.status, 2);
  assert.doesNotMatch(seed.stderr, /supports only the Entangle profile/);
  assert.match(seed.stdout, /profile tide is loveriver-tide-1 \(TIDE\)/);
  assert.match(seed.stdout, /p2p 20120 and api 8565/);
  assert.match(seed.stdout, /\/var\/lib\/loveriver-tide/);
  assert.match(seed.stdout, /loveriver-tide\.service/);
});

test("Ember preflight checks keys, config, ports and genesis without starting the chain", async () => {
  const { createWallet } = await import("../src/wallet.ts");
  const dir = mkdtempSync(join(tmpdir(), "loveriver-ember-preflight-"));
  try {
    const miner = createWallet("seed");
    const minerKey = join(dir, "miner.json");
    writeFileSync(minerKey, JSON.stringify(miner), { mode: 0o600 });
    const fee = createWallet();
    const feeDir = join(dir, "fee-wallets");
    mkdirSync(feeDir, { recursive: true });
    const feeKey = join(feeDir, "ember.json");
    writeFileSync(
      feeKey,
      JSON.stringify({ ...fee, version: 1, asset: "embr", kind: "coin", coin: "EMBR", createdAt: new Date().toISOString() }),
      { mode: 0o600 },
    );
    chmodSync(minerKey, 0o600);
    chmodSync(feeKey, 0o600);

    const config = JSON.parse(readFileSync(join(CHAIN_DIR, "ember.config.json"), "utf8"));
    config.genesis.timestamp = 1798531200000;
    config.genesis.difficulty = 1000;
    config.genesis.allocations = [
      { address: "flVTUfSW7t4BzAb2kWx4urxY3ocQwRzXZRqT", amount: "95000000000000" },
      { address: "flVK4JNzxLvfafXHapYztvPDUHEaggMmnxcb", amount: "5000000000000" },
    ];
    config.fees.wallets.embr = fee.address;
    const configPath = join(dir, "ember.config.json");
    writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
    const envPath = join(dir, "loveriver-ember.env");
    writeFileSync(
      envPath,
      [
        `CHAIN_CONFIG=${configPath}`,
        "CHAIN_DATA_DIR=/var/lib/loveriver-ember",
        "CHAIN_P2P_HOST=0.0.0.0",
        "CHAIN_P2P_PORT=20110",
        "CHAIN_P2P_PEERS=",
        "CHAIN_RPC_HOST=127.0.0.1",
        "CHAIN_RPC_PORT=8555",
        "CHAIN_RPC_MINE=0",
        "CHAIN_MINE=1",
        `CHAIN_MINER_KEY=${minerKey}`,
        `CHAIN_FEES_DIR=${feeDir}`,
        "CHAIN_EVM_RPC_ENABLED=0",
        "CHAIN_EVM_RPC_HOST=127.0.0.1",
        "CHAIN_EVM_RPC_PORT=8556",
        "CHAIN_EVM_CHAIN_ID=7713",
        "CHAIN_RATE_LIMIT_REDIS_PREFIX=loveriver:ratelimit:ember",
      ].join("\n") + "\n",
    );
    const fakeBin = join(dir, "bin");
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(join(fakeBin, "ss"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const env = {
      ...process.env,
      PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
      MINER_KEY: minerKey,
      FEE_DIR: feeDir,
      PROFILE_CONFIG_PATH: configPath,
      ENV_FILE: envPath,
    };
    const ok = spawnSync("bash", ["deploy/seed-preflight.sh", "--profile", "ember"], {
      cwd: CHAIN_DIR,
      encoding: "utf8",
      env,
    });
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert.match(ok.stdout, /genesis time is 2026-12-29T08:00:00\.000Z/);
    assert.match(ok.stdout, /genesis difficulty is 1000/);
    assert.match(ok.stdout, /genesis hash is 00363c77…/);
    assert.match(ok.stdout, /fee wallet key at .* matches the configured address/);
    assert.match(ok.stdout, /ports 20110, 8555 and reserved EVM 8556 are free/);
    assert.match(ok.stdout, /HOST PREFLIGHT PASSED/);
    assert.doesNotMatch(ok.stdout, /FAIL/);

    const liveTimestamp = config.genesis.timestamp;
    config.genesis.timestamp = 1798761600000;
    writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
    const drifted = spawnSync("bash", ["deploy/seed-preflight.sh", "--profile", "ember"], {
      cwd: CHAIN_DIR,
      encoding: "utf8",
      env,
    });
    assert.equal(drifted.status, 1);
    assert.match(drifted.stderr, /genesis timestamp is 1798761600000, expected 1798531200000/);
    config.genesis.timestamp = liveTimestamp;

    config.fees.wallets.embr = createWallet().address;
    writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
    const bad = spawnSync("bash", ["deploy/seed-preflight.sh", "--profile", "ember"], {
      cwd: CHAIN_DIR,
      encoding: "utf8",
      env,
    });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /expected configured fee wallet/);

    const wrongGenesis = spawnSync("bash", ["deploy/seed-preflight.sh", "--profile", "ember"], {
      cwd: CHAIN_DIR,
      encoding: "utf8",
      env: { ...env, EXPECTED_GENESIS: "0".repeat(64) },
    });
    assert.equal(wrongGenesis.status, 1);
    assert.match(wrongGenesis.stderr, /genesis hash is .* expected 0{64}/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("smoke-test.sh accepts profile flags and unknown profiles fail closed", () => {
  const help = spawnSync("bash", ["deploy/smoke-test.sh", "--help"], {
    cwd: CHAIN_DIR,
    encoding: "utf8",
  });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--profile entangle\|ember\|tide/);

  const unknown = spawnSync("bash", ["deploy/smoke-test.sh", "--profile", "other"], {
    cwd: CHAIN_DIR,
    encoding: "utf8",
  });
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /unknown profile/);
});

test("Windows installer, watchdog, backup and README refuse non-Entangle profiles", () => {
  for (const file of ["install-service.ps1", "watchdog.ps1", "backup.ps1"]) {
    const script = readFileSync(join(DEPLOY_DIR, "windows", file), "utf8");
    assert.match(script, /\$Profile/);
    assert.match(script, /supports only the Entangle profile/);
    assert.match(script, /throw /);
  }
  const readme = readFileSync(join(DEPLOY_DIR, "windows", "README.md"), "utf8");
  assert.match(readme, /Entangle only/);
  assert.match(readme, /refuse Ember, Tide or any other/i);
});

test("Docker Compose keeps Entangle unchanged and adds optional Ember and Tide services", () => {
  const compose = readFileSync(join(DEPLOY_DIR, "docker-compose.yml"), "utf8");
  assert.match(compose, /name: loveriver-entangle/);
  assert.match(compose, /container_name: loveriver-ember-node/);
  assert.match(compose, /container_name: loveriver-tide-node/);
  assert.match(compose, /profiles: \["ember"\]/);
  assert.match(compose, /profiles: \["tide"\]/);
  assert.match(compose, /"20110:20110"/);
  assert.match(compose, /"20120:20120"/);
  assert.match(compose, /CHAIN_RATE_LIMIT_REDIS_PREFIX: "loveriver:ratelimit:ember"/);
  assert.match(compose, /CHAIN_RATE_LIMIT_REDIS_PREFIX: "loveriver:ratelimit:tide"/);
});
