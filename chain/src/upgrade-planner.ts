/**
 * Upgrade schedules, not an auto-updater.
 *
 * A manifest lists releases with an activation height and optional prerequisite
 * release ids. `planUpgrades` says what is ready, pending or blocked for a
 * height. No timer reads the manifest; activationHeight is a readiness gate,
 * not an automatic activation. It never edits files, downloads code, restarts a
 * node or applies a change. Deployment remains an operator action, and the
 * plan records that boundary as `automatic: []`.
 */

import { ChainError } from "./errors.ts";

export interface UpgradeRelease {
  id: string;
  title: string;
  version: string;
  activationHeight: number;
  requires: string[];
  steps: string[];
  rollback: string[];
  checksum?: string;
}

export interface UpgradeManifest {
  version: 1;
  releases: UpgradeRelease[];
}

export interface UpgradeCurrent {
  height: number;
  activated?: readonly string[];
}

export interface UpgradeBoundary {
  /** Actions that may happen without a human, if any. */
  automatic: readonly string[];
  /** Actions that require an operator to review and act. */
  requiresApproval: readonly string[];
}

/** The upgrade path has no automatic apply step; activationHeight is only a gate. */
export const UPGRADE_BOUNDARY: UpgradeBoundary = {
  automatic: [],
  requiresApproval: [
    "deploying or restarting chain code",
    "changing configuration or environment values",
    "activating a release from the manifest",
    "applying database migrations",
  ],
};
export const UPGRADE_PLANNER = "loveriver-entangle-upgrade-planner" as const;
export const UPGRADE_PLANNER_VERSION = 1 as const;
export const UPGRADE_PLANNER_NOTE =
  "Planning only. activationHeight is a readiness gate, not an automatic activation. " +
  "No node code, config or consensus rule was changed.";

export interface UpgradePlannerStatus {
  planner: typeof UPGRADE_PLANNER;
  version: typeof UPGRADE_PLANNER_VERSION;
  autoApply: false;
  boundary: UpgradeBoundary;
  note: string;
}

/** Read-only planner boundary for status routes; it never evaluates or applies a manifest. */
export function upgradePlannerStatus(): UpgradePlannerStatus {
  return {
    planner: UPGRADE_PLANNER,
    version: UPGRADE_PLANNER_VERSION,
    autoApply: false,
    boundary: {
      automatic: [...UPGRADE_BOUNDARY.automatic],
      requiresApproval: [...UPGRADE_BOUNDARY.requiresApproval],
    },
    note: UPGRADE_PLANNER_NOTE,
  };
}

export interface UpgradePlan {
  planner: "loveriver-entangle-upgrade-planner";
  version: 1;
  height: number;
  activated: string[];
  ready: UpgradeRelease[];
  pending: UpgradeRelease[];
  blocked: { release: UpgradeRelease; missing: string[] }[];
  next: UpgradeRelease | null;
  autoApply: false;
  boundary: UpgradeBoundary;
  note: string;
}

/** Validate an untrusted manifest and return a normalized copy. */
export function parseUpgradeManifest(raw: unknown): UpgradeManifest {
  const root = asRecord(raw);
  if (!root) throw new ChainError("upgrade manifest must be a JSON object", "bad_manifest");
  if (root.version !== 1) {
    throw new ChainError("upgrade manifest version must be 1", "bad_manifest");
  }
  if (!Array.isArray(root.releases)) {
    throw new ChainError("upgrade manifest must have a releases array", "bad_manifest");
  }

  const seen = new Set<string>();
  const releases = root.releases.map((entry, index) => {
    const item = asRecord(entry);
    if (!item) throw new ChainError(`release ${index} must be an object`, "bad_manifest");
    const id = text(item.id);
    if (!id) throw new ChainError(`release ${index} needs an id`, "bad_manifest");
    if (seen.has(id)) throw new ChainError(`duplicate release id ${id}`, "bad_manifest");
    seen.add(id);

    const version = text(item.version);
    if (!version) throw new ChainError(`release ${id} needs a version`, "bad_manifest");
    if (!Number.isSafeInteger(item.activationHeight) || Number(item.activationHeight) < 0) {
      throw new ChainError(
        `release ${id} needs a non-negative integer activationHeight`,
        "bad_manifest",
      );
    }

    return {
      id,
      title: text(item.title) || id,
      version,
      activationHeight: Number(item.activationHeight),
      requires: strings(item.requires),
      steps: strings(item.steps),
      rollback: strings(item.rollback),
      ...(typeof item.checksum === "string" && item.checksum.trim() !== ""
        ? { checksum: item.checksum.trim() }
        : {}),
    };
  });

  return { version: 1, releases };
}

/** Evaluate the manifest at one height. Duplicate activated ids are harmless. */
export function planUpgrades(manifest: UpgradeManifest, current: UpgradeCurrent): UpgradePlan {
  if (!Number.isSafeInteger(current.height) || current.height < 0) {
    throw new ChainError("upgrade height must be a non-negative integer", "bad_height");
  }
  const activated = [...new Set((current.activated ?? []).map((id) => id.trim()).filter(Boolean))];
  const active = new Set(activated);
  const ready: UpgradeRelease[] = [];
  const pending: UpgradeRelease[] = [];
  const blocked: { release: UpgradeRelease; missing: string[] }[] = [];

  for (const release of manifest.releases) {
    if (active.has(release.id)) continue;
    if (current.height < release.activationHeight) {
      pending.push(release);
      continue;
    }
    const missing = release.requires.filter((id) => !active.has(id));
    if (missing.length > 0) {
      blocked.push({ release, missing });
    } else {
      ready.push(release);
    }
  }

  const ordered = [...ready, ...pending].sort((a, b) => {
    if (a.activationHeight !== b.activationHeight) return a.activationHeight - b.activationHeight;
    return a.id.localeCompare(b.id);
  });

  const status = upgradePlannerStatus();
  return {
    planner: status.planner,
    version: status.version,
    height: current.height,
    activated,
    ready,
    pending,
    blocked,
    next: ordered[0] ?? null,
    autoApply: status.autoApply,
    boundary: status.boundary,
    note: status.note,
  };
}

/**
 * Render one plan as a declarative Fusion policy.
 *
 * The result is data: one `const` object of strings, numbers, booleans and
 * arrays. It is generated from the already-validated manifest, not from model
 * output, and nothing in the node evaluates it. This is deliberately not a
 * policy engine; Fusion is only a readable export format here.
 */
export function renderFusionPolicy(plan: UpgradePlan): string {
  const ready = plan.ready.map((release) => release.id);
  const pending = plan.pending.map((release) => release.id);
  const blocked = plan.blocked.map(
    (entry) =>
      `{ id: ${fusionString(entry.release.id)}, missing: ${fusionArray(entry.missing)} }`,
  );
  return [
    "// Generated by the Loveriver Entangle upgrade planner.",
    "// Advisory data only. The chain node never executes Fusion or applies a release.",
    "const upgrade_policy = {",
    `  planner: ${fusionString(plan.planner)},`,
    `  version: ${plan.version},`,
    `  height: ${plan.height},`,
    `  autoApply: ${plan.autoApply},`,
    "  boundary: {",
    `    automatic: ${fusionArray(plan.boundary.automatic)},`,
    `    requiresApproval: ${fusionArray(plan.boundary.requiresApproval)}`,
    "  },",
    `  activated: ${fusionArray(plan.activated)},`,
    `  ready: ${fusionArray(ready)},`,
    `  pending: ${fusionArray(pending)},`,
    `  blocked: [${blocked.join(", ")}],`,
    `  next: ${plan.next === null ? "null" : fusionString(plan.next.id)},`,
    `  note: ${fusionString(plan.note)}`,
    "}",
    "",
  ].join("\n");
}

function fusionArray(values: readonly string[]): string {
  return `[${values.map(fusionString).join(", ")}]`;
}

/**
 * Encode a string as a Fusion double-quoted literal. JSON escapes are close,
 * but Fusion does not accept JSON's `\\b` or `\\f`; use the `\\uXXXX` forms it
 * does accept so a manifest field can never make the generated policy invalid.
 */
function fusionString(value: string): string {
  return JSON.stringify(value).replace(/\\[bf]/g, (escape) =>
    escape === "\\b" ? "\\u0008" : "\\u000c",
  );
}

function strings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "")
    .map((entry) => entry.trim());
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
