#!/usr/bin/env node
// Encrypted backup, restore and restore check of the node data folder.
//
//   NIGHTOWL_BACKUP_PASSPHRASE=<passphrase> node chain/scripts/backup.mjs create --source <dir> --out <file>
//   node chain/scripts/backup.mjs create --source <dir> --out <file> --passphrase-stdin
//   node chain/scripts/backup.mjs restore --in <file> --dest <dir> --passphrase-stdin
//   node chain/scripts/backup.mjs check --in <file> [--source <dir>] [--require <path>]... [--match <path>]... --passphrase-stdin
//
// The archive is a tar stream sealed with AES-256-GCM. The key comes from
// scrypt with a random salt per backup. With --passphrase-stdin the passphrase
// is read as one line from standard input, so it never appears on a command
// line, in a file, or in the environment. The environment variable is kept for
// older scripts and Linux use only.
// The file layout is: magic, salt (16), iv (12), ciphertext, auth tag (16).
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  scryptSync,
} from "node:crypto";
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";

const MAGIC = Buffer.from("NIGHTOWLBAK1", "ascii");
const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = MAGIC.length + SALT_BYTES + IV_BYTES;
const MAX_STDIN_BYTES = 65536;
const PASSPHRASE_PATTERN = /^[\x20-\x7E]{12,256}$/;

function usage() {
  return [
    "Usage:",
    "  NIGHTOWL_BACKUP_PASSPHRASE=<passphrase> node backup.mjs create --source <dir> --out <file>",
    "  node backup.mjs create --source <dir> --out <file> --passphrase-stdin",
    "  node backup.mjs restore --in <file> --dest <dir> --passphrase-stdin",
    "  node backup.mjs check --in <file> [--source <dir>] [--require <path>]... [--match <path>]... --passphrase-stdin",
    "",
    "The passphrase must be 12 to 256 printable ASCII characters. Use",
    "--passphrase-stdin to read one line from standard input: the passphrase is",
    "not put on the command line, in a file, or in the environment.",
    "NIGHTOWL_BACKUP_PASSPHRASE is the fallback.",
  ].join("\n");
}

function validatePassphrase(value, label) {
  if (typeof value !== "string" || !PASSPHRASE_PATTERN.test(value)) {
    throw new Error(`${label} must be 12 to 256 printable ASCII characters`);
  }
  return value;
}

async function passphraseFromStdin() {
  const chunks = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    total += chunk.length;
    if (total > MAX_STDIN_BYTES) {
      throw new Error("passphrase on standard input is too long");
    }
    chunks.push(Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString("utf8");
  const withoutBom = text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text;
  process.stderr.write("DEBUG stdin text=" + JSON.stringify(text) + "\n");
  const newline = withoutBom.indexOf("\n");
  const line = (newline === -1 ? withoutBom : withoutBom.slice(0, newline)).replace(/\r+$/, "");
  process.stderr.write("DEBUG line=" + JSON.stringify(line) + "\n");
  return validatePassphrase(line, "the passphrase on standard input");
}

async function passphrase(options) {
  if (options.passphraseStdin) {
    return await passphraseFromStdin();
  }
  const value = process.env.NIGHTOWL_BACKUP_PASSPHRASE ?? "";
  return validatePassphrase(
    value,
    "NIGHTOWL_BACKUP_PASSPHRASE (or pass --passphrase-stdin)",
  );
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
  const options = { require: [], match: [] };
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === "--source" || arg === "--out" || arg === "--in" || arg === "--dest") {
      const value = rest[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error(`${arg} requires a value`);
      }
      options[arg.slice(2)] = value;
      index += 1;
    } else if (arg === "--require" || arg === "--match") {
      const value = rest[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error(`${arg} requires a path relative to the backup root`);
      }
      if (arg === "--require") {
        options.require.push(value);
      } else {
        options.match.push(value);
      }
      index += 1;
    } else if (arg === "--passphrase-stdin") {
      options.passphraseStdin = true;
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
  const handle = await open(inPath, "r");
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

function safeRelativePath(value) {
  const cleaned = String(value).replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  if (
    cleaned.length === 0 ||
    cleaned.startsWith("/") ||
    /^[A-Za-z]:/.test(cleaned) ||
    cleaned.split("/").some((part) => part === "" || part === "." || part === "..")
  ) {
    throw new Error(`invalid relative path: ${JSON.stringify(value)}`);
  }
  return cleaned;
}

function fileSha256(path) {
  return new Promise((done, fail) => {
    const hash = createHash("sha256");
    createReadStream(path)
      .on("error", fail)
      .on("data", (chunk) => hash.update(chunk))
      .on("end", () => done(hash.digest("hex")));
  });
}

async function listFiles(root) {
  const files = new Map();
  async function walk(directory, prefix) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const relative = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`;
      const full = join(directory, entry.name);
      if (entry.isDirectory()) {
        await walk(full, relative);
      } else if (entry.isFile()) {
        files.set(relative, await fileSha256(full));
      }
    }
  }
  await walk(root, "");
  return files;
}

/**
 * Restore a backup into a fresh temporary folder, check that required entries
 * exist, optionally compare every file with `source`, and remove the temporary
 * folder. A failure returns before any temporary files are kept.
 */
export async function checkBackup(input, secret, options = {}) {
  const inPath = resolve(input);
  const required = (options.require ?? []).map(safeRelativePath);
  const matched = (options.match ?? []).map(safeRelativePath);
  const sourceDir = options.source === undefined ? undefined : resolve(options.source);
  if (matched.length > 0 && sourceDir === undefined) {
    throw new Error("--match needs --source");
  }
  if (sourceDir !== undefined) {
    if (!existsSync(sourceDir) || !statSync(sourceDir).isDirectory()) {
      throw new Error(`source folder not found: ${sourceDir}`);
    }
  }
  const workRoot = mkdtempSync(join(tmpdir(), "nightowl-check-"));
  const dest = join(workRoot, "restore");
  try {
    await restoreBackup(inPath, dest, secret);
    const restored = await listFiles(dest);
    for (const relative of required) {
      const full = join(dest, ...relative.split("/"));
      if (!existsSync(full)) {
        throw new Error(`restored backup is missing required entry: ${relative}`);
      }
    }
    if (sourceDir !== undefined) {
      const source = await listFiles(sourceDir);
      for (const relative of matched) {
        const sourceFull = join(sourceDir, ...relative.split("/"));
        if (!existsSync(sourceFull)) {
          throw new Error(`source entry not found: ${relative}`);
        }
        const restoredFull = join(dest, ...relative.split("/"));
        if (!existsSync(restoredFull)) {
          throw new Error(`restored backup is missing matched entry: ${relative}`);
        }
        const inspect = statSync(sourceFull);
        const differences = [];
        if (inspect.isDirectory()) {
          const prefix = `${relative}/`;
          const sourceGroup = new Map(
            [...source].filter(([name]) => name.startsWith(prefix)),
          );
          const restoredGroup = new Map(
            [...restored].filter(([name]) => name.startsWith(prefix)),
          );
          for (const [name, hash] of sourceGroup) {
            if (!restoredGroup.has(name)) {
              differences.push(`missing from backup: ${name}`);
            } else if (restoredGroup.get(name) !== hash) {
              differences.push(`different content: ${name}`);
            }
          }
          for (const name of restoredGroup.keys()) {
            if (!sourceGroup.has(name)) differences.push(`not in source: ${name}`);
          }
        } else if (inspect.isFile()) {
          const expected = source.get(relative);
          if (!restored.has(relative)) {
            differences.push(`missing from backup: ${relative}`);
          } else if (expected === undefined || restored.get(relative) !== expected) {
            differences.push(`different content: ${relative}`);
          }
        } else {
          throw new Error(`source entry is not a file or folder: ${relative}`);
        }
        if (differences.length > 0) {
          const shown = differences.slice(0, 5).join("; ");
          const rest = differences.length > 5 ? `; and ${differences.length - 5} more` : "";
          throw new Error(`restored backup does not match source at ${relative}: ${shown}${rest}`);
        }
      }
      if (matched.length === 0) {
        const differences = [];
        for (const [relative, hash] of source) {
          if (!restored.has(relative)) {
            differences.push(`missing from backup: ${relative}`);
          } else if (restored.get(relative) !== hash) {
            differences.push(`different content: ${relative}`);
          }
        }
        for (const relative of restored.keys()) {
          if (!source.has(relative)) {
            differences.push(`not in source: ${relative}`);
          }
        }
        if (differences.length > 0) {
          const shown = differences.slice(0, 5).join("; ");
          const rest = differences.length > 5 ? `; and ${differences.length - 5} more` : "";
          throw new Error(`restored backup does not match source: ${shown}${rest}`);
        }
      }
    }
    return {
      files: restored.size,
      required: required.length,
      matched: matched.length,
      matchedSource: sourceDir !== undefined,
    };
  } finally {
    rmSync(workRoot, { recursive: true, force: true });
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
    const secret = await passphrase(parsed.options);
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
    if (parsed.command === "check") {
      if (!parsed.options.in) throw new Error("check needs --in");
      const result = await checkBackup(parsed.options.in, secret, {
        source: parsed.options.source,
        require: parsed.options.require,
        match: parsed.options.match,
      });
      const input = resolve(parsed.options.in);
      const compared =
        parsed.options.source === undefined ? "" : ` and match source ${resolve(parsed.options.source)}`;
      console.log(`restore check passed: ${result.files} file(s) unpacked from ${input}${compared}`);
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
