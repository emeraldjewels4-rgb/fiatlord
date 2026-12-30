import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const CHAIN_DIR = new URL("..", import.meta.url).pathname;
const DEPLOY_DIR = join(CHAIN_DIR, "deploy");
const REPO_ROOT = join(CHAIN_DIR, "..");

type Profile = "ember" | "tide";
type Branch = "main" | "drift";
type Sandbox = ReturnType<typeof createSandbox>;
type Origin = ReturnType<typeof createOriginRepo>;

const RECOVERY_UNIT_SUFFIXES = [
  "follower.service",
  "monitor.service",
  "monitor.timer",
  "backup.service",
  "backup.timer",
  "restore.service",
  "restore.timer",
  "heal.service",
  "heal.timer",
] as const;

const RECOVERY_TIMERS = ["monitor", "backup", "restore", "heal"] as const;

function unitNames(profile: Profile): string[] {
  return [
    `loveriver-${profile}.service`,
    `loveriver-${profile}-fee-burn.service`,
    `loveriver-${profile}-fee-burn.timer`,
    ...RECOVERY_UNIT_SUFFIXES.map((suffix) => `loveriver-${profile}-${suffix}`),
  ];
}

function seededStateUnits(profile: Profile): string[] {
  return [
    `loveriver-${profile}.service`,
    `loveriver-${profile}-fee-burn.timer`,
    `loveriver-${profile}-follower.service`,
    ...RECOVERY_TIMERS.map((name) => `loveriver-${profile}-${name}.timer`),
  ];
}

function fixtureConfig(profile: Profile, amount = "5000000000000000000000000") {
  return {
    chainId: `loveriver-${profile}-1`,
    genesis: {
      timestamp: 1760000000,
      difficulty: 1,
      allocations: [{ address: "0x1111111111111111111111111111111111111111", amount }],
      coins: [],
    },
  };
}

function configText(profile: Profile, amount?: string): string {
  return `${JSON.stringify(fixtureConfig(profile, amount), null, 2)}\n`;
}

function oldUnitText(profile: Profile, unit: string): string {
  return `# old ${profile} unit ${unit}\n`;
}

function newUnitText(profile: Profile, unit: string): string {
  return `# new ${profile} unit ${unit}\n`;
}

function runGit(args: string[], cwd: string, home: string): string {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: "1" },
  });
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
}

function createOriginRepo(root: string, profile: Profile, home: string): {
  dir: string;
  mainCommit: string;
  driftCommit: string;
} {
  const dir = join(root, "origin");
  mkdirSync(join(dir, "chain", "deploy"), { recursive: true });
  mkdirSync(join(dir, "chain", "src"), { recursive: true });
  writeFileSync(
    join(dir, "chain", "package.json"),
    `${JSON.stringify({ name: `loveriver-${profile}-fixture`, private: true }, null, 2)}\n`,
  );
  writeFileSync(join(dir, "chain", "src", "cli.ts"), "// fixture cli\n");
  cpSync(
    join(DEPLOY_DIR, "check-config-genesis.mjs"),
    join(dir, "chain", "deploy", "check-config-genesis.mjs"),
  );
  writeFileSync(join(dir, "chain", `${profile}.config.json`), configText(profile));
  for (const unit of unitNames(profile)) {
    writeFileSync(join(dir, "chain", "deploy", unit), newUnitText(profile, unit));
  }
  writeFileSync(join(dir, "chain", "deploy", `loveriver-${profile}-follower.env`), "# fixture follower env\n");
  cpSync(join(REPO_ROOT, "fusion"), join(dir, "fusion"), { recursive: true });
  runGit(["init", "-b", "main"], dir, home);
  runGit(["config", "user.email", "deploy-test@example.invalid"], dir, home);
  runGit(["config", "user.name", "Deploy Test"], dir, home);
  runGit(["add", "-A"], dir, home);
  runGit(["commit", "-m", "fixture origin"], dir, home);
  const mainCommit = runGit(["rev-parse", "HEAD"], dir, home);
  runGit(["checkout", "-b", "drift"], dir, home);
  writeFileSync(join(dir, "chain", `${profile}.config.json`), configText(profile, "1"));
  runGit(["commit", "-am", "drift genesis"], dir, home);
  const driftCommit = runGit(["rev-parse", "HEAD"], dir, home);
  runGit(["checkout", "main"], dir, home);
  return { dir, mainCommit, driftCommit };
}

function writeShim(path: string, content: string): void {
  writeFileSync(path, content);
  chmodSync(path, 0o755);
}

function createSandbox(profile: Profile) {
  const root = mkdtempSync(join(tmpdir(), `loveriver-adopt-${profile}-`));
  const home = join(root, "home");
  const bin = join(root, "fake-bin");
  const tmp = join(root, "tmp");
  const systemctlState = join(root, "systemctl-state");
  const unitDir = join(root, "etc", "systemd", "system");
  const confDir = join(root, "etc", `loveriver-${profile}`);
  const envFile = join(root, "etc", `loveriver-${profile}.env`);
  const followerEnvFile = join(root, "etc", `loveriver-${profile}-follower.env`);
  const installDir = join(root, "opt", `loveriver-${profile}`);
  const dataDir = join(root, "var", "lib", `loveriver-${profile}`);
  const feeDir = join(dataDir, "fee-wallets");
  const backupDir = join(root, "var", "backups", `loveriver-${profile}`);
  const fusionBinDir = join(root, "usr", "local", "bin");
  for (const dir of [
    home,
    bin,
    tmp,
    join(systemctlState, "enabled"),
    join(systemctlState, "active"),
    unitDir,
    confDir,
    join(installDir, "chain", "src"),
    join(installDir, "chain", "deploy"),
    join(installDir, "chain", "node_modules", "stale-dep"),
    dataDir,
    feeDir,
    backupDir,
    fusionBinDir,
  ]) {
    mkdirSync(dir, { recursive: true });
  }

  writeShim(
    join(bin, "systemctl"),
    `#!/usr/bin/env bash
set -e
state="$FAKE_SYSTEMCTL_STATE"
[[ -n "$state" ]] || { echo "FAKE_SYSTEMCTL_STATE missing" >&2; exit 2; }
mkdir -p "$state/enabled" "$state/active"
printf '%s\\n' "$*" >> "$state/log"
cmd="$1"
shift || true
now=0
if [[ "$1" == "--now" ]]; then now=1; shift; fi
case "$cmd" in
  daemon-reload) exit 0 ;;
  is-enabled)
    unit="$1"
    value=""
    if [[ -f "$state/enabled/$unit" ]]; then value="$(cat "$state/enabled/$unit")"; fi
    if [[ -z "$value" ]]; then exit 1; fi
    printf '%s\\n' "$value"
    [[ "$value" == enabled || "$value" == enabled-runtime ]]
    ;;
  is-active)
    unit="$1"
    if [[ -f "$state/active/$unit" && "$(cat "$state/active/$unit")" == active ]]; then
      printf 'active\\n'
      exit 0
    fi
    printf 'inactive\\n'
    exit 1
    ;;
  enable)
    for unit in "$@"; do printf 'enabled\\n' > "$state/enabled/$unit"; done
    if [[ "$now" == "1" ]]; then for unit in "$@"; do printf 'active\\n' > "$state/active/$unit"; done; fi
    ;;
  disable)
    for unit in "$@"; do printf 'disabled\\n' > "$state/enabled/$unit"; done
    if [[ "$now" == "1" ]]; then for unit in "$@"; do printf 'inactive\\n' > "$state/active/$unit"; done; fi
    ;;
  start)
    for unit in "$@"; do printf 'active\\n' > "$state/active/$unit"; done
    ;;
  stop)
    for unit in "$@"; do printf 'inactive\\n' > "$state/active/$unit"; done
    ;;
  restart)
    unit="$1"
    if [[ -f "$state/fail-once" && "$(cat "$state/fail-once")" == "$unit" ]]; then
      rm -f "$state/fail-once"
      printf 'injected restart failure for %s\\n' "$unit" >&2
      exit 1
    fi
    printf 'active\\n' > "$state/active/$unit"
    ;;
  *) exit 0 ;;
esac
`,
  );
  writeShim(
    join(bin, "id"),
    `#!/bin/sh
if [ "$1" = "-u" ] && [ -n "$2" ]; then
  echo 1000
  exit 0
fi
echo "unexpected id arguments: $*" >&2
exit 1
`,
  );
  writeShim(join(bin, "chown"), "#!/bin/sh\nexit 0\n");
  writeShim(join(bin, "curl"), "#!/bin/sh\nexit 0\n");
  writeShim(join(bin, "npm"), "#!/bin/sh\nexit 0\n");

  const oldConfig = configText(profile);
  writeFileSync(join(installDir, "chain", "package.json"), `${JSON.stringify({ name: "old-operator-checkout" })}\n`);
  writeFileSync(join(installDir, "chain", "src", "cli.ts"), "// old cli\n");
  writeFileSync(join(installDir, "chain", `${profile}.config.json`), oldConfig);
  writeFileSync(join(installDir, "chain", "operator-note.txt"), "keep this operator file\n");
  writeFileSync(join(installDir, "chain", "node_modules", "stale-dep", "index.js"), 'module.exports = "stale";\n');
  for (const unit of unitNames(profile)) {
    writeFileSync(join(installDir, "chain", "deploy", unit), oldUnitText(profile, unit));
    writeFileSync(join(unitDir, unit), oldUnitText(profile, unit));
  }

  const rpcPort = profile === "ember" ? "8555" : "8565";
  const p2pPort = profile === "ember" ? "20110" : "20120";
  const envContent = [
    `CHAIN_RPC_PORT=${rpcPort}`,
    `CHAIN_P2P_PORT=${p2pPort}`,
    "CHAIN_MINE=0",
    `CHAIN_FEES_DIR=${feeDir}`,
    "",
  ].join("\n");
  writeFileSync(envFile, envContent);
  writeFileSync(join(confDir, "miner.json"), `${JSON.stringify({ address: "0x2222222222222222222222222222222222222222" })}\n`);
  const followerEnvContent = "# live follower env\n";
  writeFileSync(followerEnvFile, followerEnvContent);

  for (const unit of seededStateUnits(profile)) {
    writeFileSync(join(systemctlState, "enabled", unit), "enabled\n");
    writeFileSync(join(systemctlState, "active", unit), "active\n");
  }

  return {
    root,
    home,
    bin,
    tmp,
    systemctlState,
    unitDir,
    confDir,
    envFile,
    followerEnvFile,
    installDir,
    dataDir,
    feeDir,
    backupDir,
    fusionBinDir,
    oldConfig,
    envContent,
    followerEnvContent,
  };
}

function runAdopt(sandbox: Sandbox, profile: Profile, origin: Origin, branch: Branch) {
  const commit = branch === "drift" ? origin.driftCommit : origin.mainCommit;
  return spawnSync("bash", ["deploy/bootstrap-vps.sh", "--profile", profile], {
    cwd: CHAIN_DIR,
    encoding: "utf8",
    timeout: 60000,
    env: {
      PATH: `${sandbox.bin}:${process.env.PATH ?? ""}`,
      HOME: sandbox.home,
      TMPDIR: sandbox.tmp,
      LANG: process.env.LANG ?? "C.UTF-8",
      GIT_CONFIG_NOSYSTEM: "1",
      BOOTSTRAP_TEST_ROOT: sandbox.root,
      UPDATE_ONLY: "1",
      ADOPT_EXISTING: "1",
      BRANCH: branch,
      EXPECTED_COMMIT: commit,
      REPO_URL: pathToFileURL(origin.dir).href,
      FAKE_SYSTEMCTL_STATE: sandbox.systemctlState,
    },
  });
}

test("bootstrap-vps.sh migration path adopts no-git Ember/Tide installs safely", () => {
  const withoutUpdate = spawnSync("bash", ["deploy/bootstrap-vps.sh", "--profile", "ember"], {
    cwd: CHAIN_DIR,
    encoding: "utf8",
    env: { ...process.env, ADOPT_EXISTING: "1" },
  });
  assert.equal(withoutUpdate.status, 1);
  assert.match(withoutUpdate.stderr, /ADOPT_EXISTING is only supported with UPDATE_ONLY=1/);

  const entangle = spawnSync("bash", ["deploy/bootstrap-vps.sh", "--profile", "entangle"], {
    cwd: CHAIN_DIR,
    encoding: "utf8",
    env: { ...process.env, UPDATE_ONLY: "1", ADOPT_EXISTING: "1" },
  });
  assert.equal(entangle.status, 1);
  assert.match(entangle.stderr, /ADOPT_EXISTING is only supported for ember and tide profiles/);

  const invalid = spawnSync("bash", ["deploy/bootstrap-vps.sh", "--profile", "tide", "--dry-run"], {
    cwd: CHAIN_DIR,
    encoding: "utf8",
    env: { ...process.env, ADOPT_EXISTING: "yes" },
  });
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /ADOPT_EXISTING must be 0 or 1/);

  for (const profile of ["ember", "tide"] as const) {
    const dryRun = spawnSync(
      "bash",
      ["deploy/bootstrap-vps.sh", "--profile", profile, "--adopt-existing", "--dry-run"],
      { cwd: CHAIN_DIR, encoding: "utf8", env: { ...process.env, UPDATE_ONLY: "1" } },
    );
    assert.equal(dryRun.status, 0, dryRun.stderr);
    assert.match(dryRun.stdout, /writes: \[\]/);
    assert.match(dryRun.stdout, /starts: \[\]/);
  }

  const bootstrap = readFileSync(join(DEPLOY_DIR, "bootstrap-vps.sh"), "utf8");
  assert.match(bootstrap, /adopt_existing_checkout\(\)/);
  assert.match(bootstrap, /backup_dir="\$\{INSTALL_DIR\}\.pre-adopt-\$\{stamp\}"/);
  assert.match(bootstrap, /ADOPT_EXISTING=1 for an Ember\/Tide migration/);
  assert.match(bootstrap, /restore_adopted_checkout\(\)/);
  const adoptStart = bootstrap.indexOf("adopt_existing_checkout() {");
  const genesisAt = bootstrap.indexOf('verify_update_config_genesis "${new_dir}" "${fetched}"', adoptStart);
  const captureAt = bootstrap.indexOf("capture_recovery_unit_states", genesisAt);
  const backupAt = bootstrap.indexOf('mv "${INSTALL_DIR}" "${backup_dir}"', adoptStart);
  assert.ok(genesisAt > adoptStart, "migration must verify the fetched config genesis");
  assert.ok(captureAt > genesisAt && captureAt < backupAt, "migration must capture unit state before moving the checkout");
  assert.ok(backupAt > genesisAt, "migration must verify genesis before moving the old checkout");

  const help = spawnSync("bash", ["deploy/deploy-remote.sh", "--help"], {
    cwd: CHAIN_DIR,
    encoding: "utf8",
  });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--adopt-existing/);

  const remoteEntangle = spawnSync(
    "bash",
    ["deploy/deploy-remote.sh", "--profile", "entangle", "--adopt-existing", "user@host"],
    { cwd: CHAIN_DIR, encoding: "utf8" },
  );
  assert.equal(remoteEntangle.status, 1);
  assert.match(remoteEntangle.stderr, /--adopt-existing is only supported for ember and tide profiles/);

  const remote = readFileSync(join(DEPLOY_DIR, "deploy-remote.sh"), "utf8");
  assert.match(remote, /REMOTE_ENV\+=" ADOPT_EXISTING=1"/);
});

test("no-git adoption refuses genesis drift before changing files or units", () => {
  for (const profile of ["ember", "tide"] as const) {
    const sandbox = createSandbox(profile);
    const origin = createOriginRepo(sandbox.root, profile, sandbox.home);
    try {
      const result = runAdopt(sandbox, profile, origin, "drift");
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, /genesis/);
      assert.match(result.stderr, /refusing|nothing was changed/);

      assert.equal(existsSync(join(sandbox.installDir, ".git")), false);
      assert.deepEqual(readdirSync(join(sandbox.root, "opt")), [`loveriver-${profile}`]);
      assert.equal(
        readFileSync(join(sandbox.installDir, "chain", `${profile}.config.json`), "utf8"),
        sandbox.oldConfig,
      );
      assert.equal(
        readFileSync(join(sandbox.installDir, "chain", "operator-note.txt"), "utf8"),
        "keep this operator file\n",
      );
      assert.ok(existsSync(join(sandbox.installDir, "chain", "node_modules", "stale-dep", "index.js")));
      for (const unit of unitNames(profile)) {
        assert.equal(
          readFileSync(join(sandbox.installDir, "chain", "deploy", unit), "utf8"),
          oldUnitText(profile, unit),
        );
        assert.equal(readFileSync(join(sandbox.unitDir, unit), "utf8"), oldUnitText(profile, unit));
      }
      assert.equal(existsSync(join(sandbox.systemctlState, "log")), false, "no service command may run on drift");
      assert.equal(readFileSync(sandbox.envFile, "utf8"), sandbox.envContent);
      assert.equal(readFileSync(sandbox.followerEnvFile, "utf8"), sandbox.followerEnvContent);
    } finally {
      rmSync(sandbox.root, { recursive: true, force: true });
    }
  }
});

test("no-git adoption creates a git checkout and keeps a backup of the old files", () => {
  for (const profile of ["ember", "tide"] as const) {
    const sandbox = createSandbox(profile);
    const origin = createOriginRepo(sandbox.root, profile, sandbox.home);
    try {
      const result = runAdopt(sandbox, profile, origin, "main");
      assert.equal(result.status, 0, result.stderr + result.stdout);
      assert.match(result.stdout, /migrated .* to a git checkout/);

      assert.ok(existsSync(join(sandbox.installDir, ".git")));
      assert.equal(runGit(["rev-parse", "HEAD"], sandbox.installDir, sandbox.home), origin.mainCommit);
      assert.equal(runGit(["symbolic-ref", "--short", "HEAD"], sandbox.installDir, sandbox.home), "main");
      assert.equal(
        readFileSync(join(sandbox.installDir, "chain", `${profile}.config.json`), "utf8"),
        configText(profile),
      );
      assert.equal(
        readFileSync(join(sandbox.installDir, "chain", "operator-note.txt"), "utf8"),
        "keep this operator file\n",
      );
      assert.equal(existsSync(join(sandbox.installDir, "chain", "node_modules", "stale-dep")), false);

      const optEntries = readdirSync(join(sandbox.root, "opt"));
      assert.equal(optEntries.includes(`loveriver-${profile}`), true);
      assert.equal(optEntries.some((name) => name.startsWith(".loveriver-")), false);
      const backups = optEntries.filter((name) => name.startsWith(`loveriver-${profile}.pre-adopt-`));
      assert.equal(backups.length, 1, "migration must keep exactly one pre-adopt backup");
      const backupName = backups[0];
      assert.ok(backupName);
      const backupDir = join(sandbox.root, "opt", backupName);
      assert.equal(existsSync(join(backupDir, ".git")), false);
      assert.equal(
        readFileSync(join(backupDir, "chain", "deploy", `loveriver-${profile}.service`), "utf8"),
        oldUnitText(profile, `loveriver-${profile}.service`),
      );
      assert.equal(
        readFileSync(join(backupDir, "chain", "operator-note.txt"), "utf8"),
        "keep this operator file\n",
      );

      for (const unit of unitNames(profile)) {
        assert.equal(readFileSync(join(sandbox.unitDir, unit), "utf8"), newUnitText(profile, unit));
      }
      const log = readFileSync(join(sandbox.systemctlState, "log"), "utf8");
      for (const timer of RECOVERY_TIMERS) {
        assert.match(log, new RegExp(`enable --now loveriver-${profile}-${timer}\\.timer`));
      }
      assert.match(log, new RegExp(`restart loveriver-${profile}\\.service`));
      assert.match(log, new RegExp(`restart loveriver-${profile}-follower\\.service`));
      assert.equal(readFileSync(sandbox.envFile, "utf8"), sandbox.envContent);
      assert.equal(readFileSync(sandbox.followerEnvFile, "utf8"), sandbox.followerEnvContent);
    } finally {
      rmSync(sandbox.root, { recursive: true, force: true });
    }
  }
});

test("a failed adopted update restores the old files, units and unit states", () => {
  for (const profile of ["ember", "tide"] as const) {
    const sandbox = createSandbox(profile);
    const origin = createOriginRepo(sandbox.root, profile, sandbox.home);
    try {
      writeFileSync(join(sandbox.systemctlState, "fail-once"), `loveriver-${profile}.service`);
      const result = runAdopt(sandbox, profile, origin, "main");
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stdout, /restoring original pre-migration checkout/);
      assert.match(result.stderr, /injected restart failure/);

      assert.equal(existsSync(join(sandbox.installDir, ".git")), false);
      assert.deepEqual(readdirSync(join(sandbox.root, "opt")), [`loveriver-${profile}`]);
      assert.equal(
        readFileSync(join(sandbox.installDir, "chain", `${profile}.config.json`), "utf8"),
        sandbox.oldConfig,
      );
      assert.equal(
        readFileSync(join(sandbox.installDir, "chain", "operator-note.txt"), "utf8"),
        "keep this operator file\n",
      );
      assert.ok(existsSync(join(sandbox.installDir, "chain", "node_modules", "stale-dep", "index.js")));
      for (const unit of unitNames(profile)) {
        assert.equal(
          readFileSync(join(sandbox.installDir, "chain", "deploy", unit), "utf8"),
          oldUnitText(profile, unit),
        );
        assert.equal(readFileSync(join(sandbox.unitDir, unit), "utf8"), oldUnitText(profile, unit));
      }
      for (const unit of seededStateUnits(profile)) {
        assert.equal(readFileSync(join(sandbox.systemctlState, "enabled", unit), "utf8"), "enabled\n");
        assert.equal(readFileSync(join(sandbox.systemctlState, "active", unit), "utf8"), "active\n");
      }
      const log = readFileSync(join(sandbox.systemctlState, "log"), "utf8");
      const nodeRestarts = log
        .split("\n")
        .filter((line) => line === `restart loveriver-${profile}.service`).length;
      assert.ok(nodeRestarts >= 2, "update must install the new units, fail, then restart the restored node");
      assert.equal(readFileSync(sandbox.envFile, "utf8"), sandbox.envContent);
      assert.equal(readFileSync(sandbox.followerEnvFile, "utf8"), sandbox.followerEnvContent);
    } finally {
      rmSync(sandbox.root, { recursive: true, force: true });
    }
  }
});
