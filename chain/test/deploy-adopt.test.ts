import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const CHAIN_DIR = new URL("..", import.meta.url).pathname;
const DEPLOY_DIR = join(CHAIN_DIR, "deploy");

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
