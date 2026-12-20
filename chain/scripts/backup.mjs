#!/usr/bin/env node
// Encrypted backup and restore of the node data folder.
//
//   NIGHTOWL_BACKUP_PASSPHRASE=<passphrase> node chain/scripts/backup.mjs create --source <dir> --out <file>
//   NIGHTOWL_BACKUP_PASSPHRASE=<passphrase> node chain/scripts/backup.mjs restore --in <file> --dest <dir>
//
// The archive is a tar stream sealed with AES-256-GCM. The key comes from
// scrypt with a random salt per backup. The passphrase is read from the
// environment only, so it does not reach the shell history or the process list.
// The file layout is: magic, salt (16), iv (12), ciphertext, auth tag (16).
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";

const MAGIC = Buffer.from("NIGHTOWLBAK1", "ascii");
const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = MAGIC.length + SALT_BYTES + IV_BYTES;

function usage() {
  return [
    "Usage:",
    "  NIGHTOWL_BACKUP_PASSPHRASE=<passphrase> node backup.mjs create --source <dir> --out <file>",
    "  NIGHTOWL_BACKUP_PASSPHRASE=<passphrase> node backup.mjs restore --in <file> --dest <dir>",
    "",
    "The passphrase must be at least 12 characters and comes from the environment.",
  ].join("\n");
}

function passphrase() {
  const value = process.env.NIGHTOWL_BACKUP_PASSPHRASE ?? "";
  if (value.length < 12) {
    throw new Error("NIGHTOWL_BACKUP_PASSPHRASE must be set to at least 12 characters");
  }
  return value;
}

function runTar(args) {
  const result = spawnSync("tar", args, { encoding: "utf8" });
  if (result.error) {
    throw new Error(`could not run tar: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`tar ${args[0]} failed: ${(result.stderr || "").trim()}`);
  }
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const options = {};
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === "--source" || arg === "--out" || arg === "--in" || arg === "--dest") {
      const value = rest[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error(`${arg} requires a value`);
      }
      options[arg.slice(2)] = value;
      index += 1;
    } else if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else {
      throw new Error(`unknown option ${arg}`);
    }
  }
  return { command, options };
}

export async function createBackup(source, out, secret) {
  const sourceDir = resolve(source);
  if (!existsSync(sourceDir) || !statSync(sourceDir).isDirectory()) {
    throw new Error(`source folder not found: ${sourceDir}`);
  }
  const outPath = resolve(out);
  if (existsSync(outPath)) {
    throw new Error(`backup file already exists: ${outPath} (choose a new name, or move the old file)`);
  }
  const work = mkdtempSync(join(tmpdir(), "nightowl-backup-"));
  const tarPath = join(work, "backup.tar");
  const tmpOut = `${outPath}.partial`;
  try {
    runTar(["-cf", tarPath, "-C", sourceDir, "."]);
    const salt = randomBytes(SALT_BYTES);
    const iv = randomBytes(IV_BYTES);
    const key = scryptSync(secret, salt, 32);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    writeFileSync(tmpOut, Buffer.concat([MAGIC, salt, iv]));
    await pipeline(createReadStream(tarPath), cipher, createWriteStream(tmpOut, { flags: "a" }));
    writeFileSync(tmpOut, cipher.getAuthTag(), { flag: "a" });
    renameSync(tmpOut, outPath);
    return outPath;
  } catch (error) {
    rmSync(tmpOut, { force: true });
    throw error;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export async function restoreBackup(input, dest, secret) {
  const inPath = resolve(input);
  if (!existsSync(inPath) || !statSync(inPath).isFile()) {
    throw new Error(`backup file not found: ${inPath}`);
  }
  const destDir = resolve(dest);
  if (existsSync(destDir) && readdirSync(destDir).length > 0) {
    throw new Error(`destination folder is not empty: ${destDir}`);
  }
  const size = statSync(inPath).size;
  if (size < HEADER_BYTES + TAG_BYTES + 1) {
    throw new Error("backup file is too short");
  }
  const header = Buffer.alloc(HEADER_BYTES);
  const handle = await import("node:fs/promises").then((fs) => fs.open(inPath, "r"));
  try {
    const { bytesRead } = await handle.read(header, 0, HEADER_BYTES, 0);
    if (bytesRead !== HEADER_BYTES || !header.subarray(0, MAGIC.length).equals(MAGIC)) {
      throw new Error("not a NIGHTOWL backup file");
    }
    const tag = Buffer.alloc(TAG_BYTES);
    await handle.read(tag, 0, TAG_BYTES, size - TAG_BYTES);
    const salt = header.subarray(MAGIC.length, MAGIC.length + SALT_BYTES);
    const iv = header.subarray(MAGIC.length + SALT_BYTES, HEADER_BYTES);
    const key = scryptSync(secret, salt, 32);
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);

    const work = mkdtempSync(join(tmpdir(), "nightowl-restore-"));
    const tarPath = join(work, "restore.tar");
    try {
      await pipeline(
        createReadStream(inPath, { start: HEADER_BYTES, end: size - TAG_BYTES - 1 }),
        decipher,
        createWriteStream(tarPath),
      );
      const stage = mkdtempSync(join(tmpdir(), "nightowl-staged-"));
      try {
        runTar(["-xf", tarPath, "-C", stage]);
        if (!existsSync(destDir)) {
          mkdirSync(destDir, { recursive: true });
        }
        // Extract to the destination only after the archive verified and unpacked.
        const copy = spawnSync("tar", ["-cf", join(work, "staged.tar"), "-C", stage, "."], { encoding: "utf8" });
        if (copy.status !== 0) {
          throw new Error(`tar could not repack the restored files: ${copy.stderr}`);
        }
        runTar(["-xf", join(work, "staged.tar"), "-C", destDir]);
        return destDir;
      } finally {
        rmSync(stage, { recursive: true, force: true });
      }
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  } finally {
    await handle.close();
  }
}

async function main(argv) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    console.error(error.message);
    console.error(usage());
    return 1;
  }
  if (parsed.options.help || !parsed.command) {
    console.log(usage());
    return parsed.command || parsed.options.help ? 0 : 1;
  }
  try {
    const secret = passphrase();
    if (parsed.command === "create") {
      if (!parsed.options.source || !parsed.options.out) throw new Error("create needs --source and --out");
      const out = await createBackup(parsed.options.source, parsed.options.out, secret);
      console.log(`encrypted backup written: ${out}`);
      return 0;
    }
    if (parsed.command === "restore") {
      if (!parsed.options.in || !parsed.options.dest) throw new Error("restore needs --in and --dest");
      const dest = await restoreBackup(parsed.options.in, parsed.options.dest, secret);
      console.log(`backup restored to: ${dest}`);
      return 0;
    }
    throw new Error(`unknown command: ${parsed.command}`);
  } catch (error) {
    console.error(`backup failed: ${error.message}`);
    return 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
