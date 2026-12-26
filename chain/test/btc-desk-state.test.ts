import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { acquireStateLock, writeJsonStateFile } from "../src/btc-desk-state.ts";
import { ChainError } from "../src/errors.ts";

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "btc-desk-state-"));
}

function expectLocked(check: () => unknown): void {
  assert.throws(check, (error: unknown) => {
    assert.ok(error instanceof ChainError);
    assert.equal(error.code, "state_locked");
    assert.match(error.message, /locked/);
    return true;
  });
}

test("state lock refuses a live foreign pid and releases cleanly", async () => {
  const dir = await tempDir();
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 15000)"], {
    stdio: "ignore",
  });
  try {
    const statePath = join(dir, "orders.json");
    const lockPath = `${statePath}.lock`;
    writeFileSync(
      lockPath,
      `${JSON.stringify({ pid: child.pid, token: "foreign", createdAt: Date.now() })}\n`,
      { mode: 0o600 },
    );
    expectLocked(() => acquireStateLock(statePath));

    const handle = acquireStateLock(join(dir, "other.json"));
    assert.ok(handle);
    assert.equal(existsSync(handle.path), true);
    assert.equal(statSync(handle.path).mode & 0o777, 0o600);
    // A second desk in the same process may share the file.
    assert.equal(acquireStateLock(join(dir, "other.json")), null);
    handle.release();
    assert.equal(existsSync(handle.path), false);
    handle.release();
  } finally {
    child.kill("SIGKILL");
    await once(child, "exit");
    await rm(dir, { recursive: true, force: true });
  }
});

test("state lock removes a stale lock and then acquires it", async () => {
  const dir = await tempDir();
  try {
    const statePath = join(dir, "orders.json");
    const lockPath = `${statePath}.lock`;
    writeFileSync(
      lockPath,
      `${JSON.stringify({ pid: 2147483646, token: "stale", createdAt: 1 })}\n`,
      { mode: 0o600 },
    );
    const handle = acquireStateLock(statePath);
    assert.ok(handle);
    const stored = JSON.parse(readFileSync(lockPath, "utf8")) as { pid: number };
    assert.equal(stored.pid, process.pid);
    handle.release();
    assert.equal(existsSync(lockPath), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("state lock rejects a corrupt lock file", async () => {
  const dir = await tempDir();
  try {
    const statePath = join(dir, "orders.json");
    writeFileSync(`${statePath}.lock`, "not-json", { mode: 0o600 });
    expectLocked(() => acquireStateLock(statePath));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("writeJsonStateFile writes atomically, keeps a backup and cleans temp files", async () => {
  const dir = await tempDir();
  try {
    const statePath = join(dir, "nested", "orders.json");
    mkdirSync(join(dir, "nested"), { recursive: true });
    writeJsonStateFile(statePath, { version: 1, orders: [{ orderId: "one" }] });
    assert.deepEqual(JSON.parse(readFileSync(statePath, "utf8")), {
      version: 1,
      orders: [{ orderId: "one" }],
    });
    assert.equal(statSync(statePath).mode & 0o777, 0o600);
    assert.equal(existsSync(`${statePath}.bak`), false);

    writeJsonStateFile(statePath, { version: 1, orders: [{ orderId: "two" }] });
    assert.deepEqual(JSON.parse(readFileSync(`${statePath}.bak`, "utf8")), {
      version: 1,
      orders: [{ orderId: "one" }],
    });
    assert.deepEqual(JSON.parse(readFileSync(statePath, "utf8")), {
      version: 1,
      orders: [{ orderId: "two" }],
    });
    assert.equal(statSync(`${statePath}.bak`).mode & 0o777, 0o600);

    writeJsonStateFile(
      statePath,
      { version: 1, orders: [{ orderId: "three" }] },
      { backup: false },
    );
    assert.deepEqual(JSON.parse(readFileSync(`${statePath}.bak`, "utf8")), {
      version: 1,
      orders: [{ orderId: "one" }],
    });
    assert.deepEqual(JSON.parse(readFileSync(statePath, "utf8")), {
      version: 1,
      orders: [{ orderId: "three" }],
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
