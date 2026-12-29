import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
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

test("bootstrap-vps.sh still refuses non-Entangle profiles", () => {
  const bootstrap = spawnSync("bash", ["deploy/bootstrap-vps.sh"], {
    cwd: CHAIN_DIR,
    encoding: "utf8",
    env: { ...process.env, PROFILE: "ember" },
  });
  assert.equal(bootstrap.status, 1);
  assert.match(bootstrap.stderr, /supports only the Entangle profile/);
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
