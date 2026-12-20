import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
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

function runWithStdin(args: string[], input: string, extraEnv: NodeJS.ProcessEnv = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extraEnv };
  delete env.NIGHTOWL_BACKUP_PASSPHRASE;
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", env, input });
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

test("backup, restore and restore check take the passphrase from standard input", async () => {
  const root = await mkdtemp(join(tmpdir(), "nightowl-backup-test-"));
  const passphrase = "correct horse battery staple";
  try {
    const source = join(root, "data");
    await mkdir(join(source, "data"), { recursive: true });
    await writeFile(join(source, "miner.json"), '{"address":"a"}\n');
    await writeFile(join(source, "data", "blocks.log"), "block-data\n");
    const backup = join(root, "nightowl.bak");

    const created = runWithStdin(
      ["create", "--source", source, "--out", backup, "--passphrase-stdin"],
      `${passphrase}\r\n`,
    );
    assert.equal(created.status, 0, created.stderr);
    assert.equal(created.stdout.includes(passphrase), false, "the passphrase is not printed");
    const backupHash = createHash("sha256").update(await readFile(backup)).digest("hex");

    const restored = join(root, "restored");
    const restore = runWithStdin(
      ["restore", "--in", backup, "--dest", restored, "--passphrase-stdin"],
      `${passphrase}\n`,
    );
    assert.equal(restore.status, 0, restore.stderr);
    assert.equal(await readFile(join(restored, "miner.json"), "utf8"), '{"address":"a"}\n');
    assert.equal(await readFile(join(restored, "data", "blocks.log"), "utf8"), "block-data\n");

    const checked = runWithStdin(
      [
        "check",
        "--in",
        backup,
        "--source",
        source,
        "--require",
        "miner.json",
        "--require",
        "data",
        "--passphrase-stdin",
      ],
      `${passphrase}\n`,
    );
    assert.equal(checked.status, 0, checked.stderr);
    assert.match(checked.stdout, /restore check passed: 2 file\(s\) unpacked/);
    assert.match(checked.stdout, /match source/);
    assert.equal(checked.stdout.includes(passphrase), false, "the passphrase is not printed");

    const integrityOnly = runWithStdin(
      ["check", "--in", backup, "--require", "miner.json", "--passphrase-stdin"],
      `${passphrase}\n`,
    );
    assert.equal(integrityOnly.status, 0, integrityOnly.stderr);
    assert.match(integrityOnly.stdout, /restore check passed: 2 file\(s\)/);

    const afterHash = createHash("sha256").update(await readFile(backup)).digest("hex");
    assert.equal(afterHash, backupHash, "a restore check must not change the backup file");
    assert.deepEqual((await readdir(root)).sort(), ["data", "nightowl.bak", "restored"], "check leaves no temp folder in the backup directory");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("restore check fails for a missing entry, source mismatch and wrong passphrase", async () => {
  const root = await mkdtemp(join(tmpdir(), "nightowl-backup-test-"));
  const passphrase = "correct horse battery staple";
  try {
    const source = join(root, "data");
    await mkdir(join(source, "data"), { recursive: true });
    await writeFile(join(source, "miner.json"), '{"address":"a"}\n');
    await writeFile(join(source, "data", "blocks.log"), "block-data\n");
    const backup = join(root, "nightowl.bak");
    assert.equal(
      runWithStdin(["create", "--source", source, "--out", backup, "--passphrase-stdin"], `${passphrase}\n`).status,
      0,
    );

    const missing = runWithStdin(
      ["check", "--in", backup, "--require", "missing.json", "--passphrase-stdin"],
      `${passphrase}\n`,
    );
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /missing required entry: missing\.json/);

    await writeFile(join(source, "data", "blocks.log"), "changed-after-backup\n");
    const mismatch = runWithStdin(
      ["check", "--in", backup, "--source", source, "--passphrase-stdin"],
      `${passphrase}\n`,
    );
    assert.notEqual(mismatch.status, 0);
    assert.match(mismatch.stderr, /restored backup does not match source: different content: data\/blocks\.log/);

    const matchedOnly = runWithStdin(
      [
        "check",
        "--in",
        backup,
        "--source",
        source,
        "--match",
        "miner.json",
        "--passphrase-stdin",
      ],
      `${passphrase}\n`,
    );
    assert.equal(matchedOnly.status, 0, matchedOnly.stderr);
    assert.match(matchedOnly.stdout, /restore check passed/);

    await writeFile(join(source, "data", "blocks.log"), "block-data\n");
    await writeFile(join(source, "miner.json"), '{"address":"changed"}\n');
    const matchMismatch = runWithStdin(
      ["check", "--in", backup, "--source", source, "--match", "miner.json", "--passphrase-stdin"],
      `${passphrase}\n`,
    );
    assert.notEqual(matchMismatch.status, 0);
    assert.match(matchMismatch.stderr, /does not match source at miner\.json: different content: miner\.json/);
    await writeFile(join(source, "miner.json"), '{"address":"a"}\n');

    const matchNoSource = runWithStdin(
      ["check", "--in", backup, "--match", "miner.json", "--passphrase-stdin"],
      `${passphrase}\n`,
    );
    assert.notEqual(matchNoSource.status, 0);
    assert.match(matchNoSource.stderr, /--match needs --source/);

    const wrong = runWithStdin(
      ["check", "--in", backup, "--passphrase-stdin"],
      "wrong passphrase!!\n",
    );
    assert.notEqual(wrong.status, 0);
    assert.match(wrong.stderr, /backup failed/);

    const unsafe = runWithStdin(
      ["check", "--in", backup, "--require", "../miner.json", "--passphrase-stdin"],
      `${passphrase}\n`,
    );
    assert.notEqual(unsafe.status, 0);
    assert.match(unsafe.stderr, /invalid relative path/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("stdin passphrase is strict and cannot be passed as an argument", async () => {
  const root = await mkdtemp(join(tmpdir(), "nightowl-backup-test-"));
  const passphrase = "correct horse battery staple";
  try {
    const source = join(root, "data");
    await mkdir(source, { recursive: true });
    await writeFile(join(source, "miner.json"), "{}\n");
    const backup = join(root, "nightowl.bak");

    const empty = runWithStdin(["create", "--source", source, "--out", backup, "--passphrase-stdin"], "");
    assert.notEqual(empty.status, 0);
    assert.match(empty.stderr, /12 to 256 printable ASCII characters/);
    const short = runWithStdin(["create", "--source", source, "--out", backup, "--passphrase-stdin"], "short\n");
    assert.notEqual(short.status, 0);
    assert.match(short.stderr, /12 to 256 printable ASCII characters/);
    const nonAscii = runWithStdin(
      ["create", "--source", source, "--out", backup, "--passphrase-stdin"],
      "pässphrase-long-enough\n",
    );
    assert.notEqual(nonAscii.status, 0);
    assert.match(nonAscii.stderr, /12 to 256 printable ASCII characters/);
    const tooMany = runWithStdin(
      ["create", "--source", source, "--out", backup, "--passphrase-stdin"],
      `${passphrase.repeat(10)}\n`,
    );
    assert.notEqual(tooMany.status, 0);
    assert.match(tooMany.stderr, /12 to 256 printable ASCII characters/);

    const inArgv = runWithStdin(["create", "--source", source, "--out", backup, "--passphrase", passphrase], "");
    assert.notEqual(inArgv.status, 0);
    assert.match(inArgv.stderr, /unknown option --passphrase/);

    // With --passphrase-stdin the environment fallback is not used.
    const stdinWins = runWithStdin(
      ["create", "--source", source, "--out", backup, "--passphrase-stdin"],
      "short\n",
      { NIGHTOWL_BACKUP_PASSPHRASE: passphrase },
    );
    assert.notEqual(stdinWins.status, 0);
    assert.match(stdinWins.stderr, /12 to 256 printable ASCII characters/);

    const tooLong = runWithStdin(
      ["create", "--source", source, "--out", backup, "--passphrase-stdin"],
      `${"x".repeat(70_000)}\n`,
    );
    assert.notEqual(tooLong.status, 0);
    assert.match(tooLong.stderr, /too long/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
