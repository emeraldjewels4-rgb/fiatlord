import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../scripts/backup.mjs", import.meta.url));

function run(args: string[], passphrase: string) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: "utf8",
    env: { ...process.env, NIGHTOWL_BACKUP_PASSPHRASE: passphrase },
  });
}

test("backup round trip encrypts and restores the files", async () => {
  const root = await mkdtemp(join(tmpdir(), "nightowl-backup-test-"));
  try {
    const source = join(root, "data");
    await mkdir(join(source, "keys"), { recursive: true });
    await writeFile(join(source, "miner.json"), '{"address":"a"}\n');
    await writeFile(join(source, "keys", "user.txt"), "not a real key\n");
    const backup = join(root, "nightowl.bak");

    const created = run(["create", "--source", source, "--out", backup], "correct horse battery staple");
    assert.equal(created.status, 0, created.stderr);

    const bytes = await readFile(backup);
    assert.equal(bytes.subarray(0, 12).toString("ascii"), "NIGHTOWLBAK1");
    assert.equal(bytes.includes(Buffer.from("not a real key")), false, "backup must be encrypted");

    const dest = join(root, "restored");
    const restored = run(["restore", "--in", backup, "--dest", dest], "correct horse battery staple");
    assert.equal(restored.status, 0, restored.stderr);
    assert.equal(await readFile(join(dest, "miner.json"), "utf8"), '{"address":"a"}\n');
    assert.equal(await readFile(join(dest, "keys", "user.txt"), "utf8"), "not a real key\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("wrong passphrase and tampered files are refused", async () => {
  const root = await mkdtemp(join(tmpdir(), "nightowl-backup-test-"));
  try {
    const source = join(root, "data");
    await mkdir(source, { recursive: true });
    await writeFile(join(source, "miner.json"), '{"address":"a"}\n');
    const backup = join(root, "nightowl.bak");
    assert.equal(run(["create", "--source", source, "--out", backup], "correct horse battery staple").status, 0);

    const wrongDest = join(root, "wrong");
    const wrong = run(["restore", "--in", backup, "--dest", wrongDest], "wrong passphrase!!");
    assert.notEqual(wrong.status, 0);
    assert.match(wrong.stderr, /backup failed/);
    assert.deepEqual(await readdir(root).then((names) => names.includes("wrong")), false);

    const tampered = join(root, "tampered.bak");
    const bytes = await readFile(backup);
    const tamperAt = bytes.length - 20;
    bytes[tamperAt] = (bytes[tamperAt] ?? 0) ^ 0xff;
    await writeFile(tampered, bytes);
    const badDest = join(root, "bad");
    assert.notEqual(run(["restore", "--in", tampered, "--dest", badDest], "correct horse battery staple").status, 0);
    assert.equal((await readdir(root)).includes("bad"), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("backup refuses missing passphrase, overwrite and non-empty restore folder", async () => {
  const root = await mkdtemp(join(tmpdir(), "nightowl-backup-test-"));
  try {
    const source = join(root, "data");
    await mkdir(source, { recursive: true });
    await writeFile(join(source, "miner.json"), "{}");
    const backup = join(root, "nightowl.bak");
    assert.notEqual(run(["create", "--source", source, "--out", backup], "short").status, 0);
    assert.equal(run(["create", "--source", source, "--out", backup], "correct horse battery staple").status, 0);
    assert.notEqual(run(["create", "--source", source, "--out", backup], "correct horse battery staple").status, 0);

    const dest = join(root, "dest");
    await mkdir(dest);
    await writeFile(join(dest, "existing.txt"), "keep");
    assert.notEqual(run(["restore", "--in", backup, "--dest", dest], "correct horse battery staple").status, 0);
    assert.equal(await readFile(join(dest, "existing.txt"), "utf8"), "keep");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
