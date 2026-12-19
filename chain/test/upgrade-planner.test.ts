import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  UPGRADE_BOUNDARY,
  parseUpgradeManifest,
  planUpgrades,
  renderFusionPolicy,
  upgradePlannerStatus,
} from "../src/upgrade-planner.ts";

const MANIFEST = {
  version: 1,
  releases: [
    {
      id: "fees-v2",
      title: "Fee policy v2",
      version: "0.2.0",
      activationHeight: 100,
      steps: ["review", "restart"],
      rollback: ["restore the old config"],
    },
    {
      id: "fees-v3",
      title: "Fee policy v3",
      version: "0.3.0",
      activationHeight: 200,
      requires: ["fees-v2"],
    },
    {
      id: "mempool",
      title: "Mempool cap",
      version: "0.2.1",
      activationHeight: 50,
    },
  ],
};

test("splits ready, pending and blocked releases by height and prerequisites", () => {
  const manifest = parseUpgradeManifest(MANIFEST);
  const plan = planUpgrades(manifest, { height: 120, activated: ["mempool"] });

  assert.deepEqual(plan.ready.map((release) => release.id), ["fees-v2"]);
  assert.deepEqual(plan.pending.map((release) => release.id), ["fees-v3"]);
  assert.deepEqual(plan.blocked, []);
  assert.equal(plan.next?.id, "fees-v2");
  assert.equal(plan.autoApply, false);
  assert.deepEqual(plan.boundary, {
    automatic: [],
    requiresApproval: [
      "deploying or restarting chain code",
      "changing configuration or environment values",
      "activating a release from the manifest",
      "applying database migrations",
    ],
  });
  assert.match(plan.note, /readiness gate, not an automatic activation/);
  assert.deepEqual(plan.activated, ["mempool"]);
});

test("planner status exposes the read-only boundary without a manifest", () => {
  const status = upgradePlannerStatus();
  assert.equal(status.planner, "loveriver-entangle-upgrade-planner");
  assert.equal(status.version, 1);
  assert.equal(status.autoApply, false);
  assert.deepEqual(status.boundary, UPGRADE_BOUNDARY);
  assert.deepEqual(status.boundary.automatic, []);
  assert.match(status.note, /readiness gate, not an automatic activation/);
});

test("a due release with a missing prerequisite is blocked, not ready", () => {
  const plan = planUpgrades(parseUpgradeManifest(MANIFEST), { height: 250 });

  assert.deepEqual(plan.ready.map((release) => release.id).sort(), ["fees-v2", "mempool"]);
  assert.equal(plan.blocked.length, 1);
  assert.equal(plan.blocked[0]!.release.id, "fees-v3");
  assert.deepEqual(plan.blocked[0]!.missing, ["fees-v2"]);
});

test("activated releases are omitted and the next release is ordered by height", () => {
  const plan = planUpgrades(parseUpgradeManifest(MANIFEST), {
    height: 250,
    activated: ["fees-v2"],
  });

  assert.deepEqual(plan.ready.map((release) => release.id).sort(), ["fees-v3", "mempool"]);
  assert.deepEqual(plan.pending, []);
  assert.equal(plan.next?.id, "mempool");
});

test("renders the checked-in Fusion policy example from a real plan", () => {
  const plan = planUpgrades(parseUpgradeManifest(MANIFEST), { height: 250 });
  const source = renderFusionPolicy(plan);
  const example = readFileSync(
    new URL("../../fusion/examples/upgrade_policy.fusion", import.meta.url),
    "utf8",
  );

  assert.equal(source, example);
  assert.match(source, /autoApply: false/);
  assert.match(source, /blocked: \[\{ id: "fees-v3", missing: \["fees-v2"\] \}\]/);
  assert.doesNotMatch(source, /\b(print|function|eval|exec)\s*\(/);
});

test("escapes manifest strings so a generated policy stays valid Fusion", () => {
  const manifest = parseUpgradeManifest({
    version: 1,
    releases: [
      {
        id: 'quote"\b\f\nend',
        version: "1",
        activationHeight: 0,
      },
    ],
  });
  const source = renderFusionPolicy(planUpgrades(manifest, { height: 0 }));

  assert.ok(source.includes('"quote\\"\\u0008\\u000c\\nend"'));
  assert.doesNotMatch(source, /[\u0008\u000c]/);
});

test("rejects duplicate ids and invalid heights", () => {
  assert.throws(
    () =>
      parseUpgradeManifest({
        version: 1,
        releases: [
          { id: "same", version: "1", activationHeight: 1 },
          { id: "same", version: "2", activationHeight: 2 },
        ],
      }),
    /duplicate release id/,
  );
  assert.throws(
    () => parseUpgradeManifest({ version: 1, releases: [{ id: "x", version: "1", activationHeight: -1 }] }),
    /non-negative integer/,
  );
  assert.throws(
    () => planUpgrades(parseUpgradeManifest(MANIFEST), { height: -1 }),
    /non-negative integer/,
  );
});
