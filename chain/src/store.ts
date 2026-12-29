/**
 * Append-only block storage.
 *
 * Blocks live in one newline-delimited JSON file: append for the normal case,
 * atomic rewrite after a reorg. Rewrites go to a temp file, fsync, then rename,
 * so a power cut cannot leave a half-written chain file.
 */

import { appendFile, mkdir, open, readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { ChainError } from "./errors.ts";
import type { Block } from "./types.ts";

const BLOCKS_FILE = "blocks.jsonl";
const META_DIRECTORY = "meta";

export interface StoreRepair {
  /** Bytes dropped from the torn final line. */
  bytes: number;
}

export class BlockStore {
  readonly directory: string;
  private readonly onRepair?: (repair: StoreRepair) => void;

  constructor(directory: string, onRepair?: (repair: StoreRepair) => void) {
    this.directory = directory;
    this.onRepair = onRepair;
  }

  get blocksPath(): string {
    return join(this.directory, BLOCKS_FILE);
  }

  async init(): Promise<void> {
    await mkdir(this.directory, { recursive: true });
    await mkdir(join(this.directory, META_DIRECTORY), { recursive: true });
  }

  async load(): Promise<Block[]> {
    await this.init();

    let text: string;
    try {
      text = await readFile(this.blocksPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }

    const blocks: Block[] = [];
    const lines = text.split("\n");
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]!.trim();
      if (line.length === 0) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        // A process killed mid-append leaves one incomplete final line. It was
        // never a committed block, so drop it - but rewrite the file: leaving
        // the fragment would put it in the middle of the next append and make
        // every later load fail. Corruption anywhere else still refuses to load.
        if (index === lines.length - 1) {
          this.onRepair?.({ bytes: Buffer.byteLength(line, "utf8") });
          await this.rewrite(blocks);
          return blocks;
        }
        throw new ChainError(`block store: line ${index + 1} is not valid JSON`, "corrupt_store");
      }
      if (!isBlockShape(parsed)) {
        throw new ChainError(`block store: line ${index + 1} is not a block`, "corrupt_store");
      }
      blocks.push(parsed);
    }
    return blocks;
  }

  async append(block: Block): Promise<void> {
    await this.appendMany([block]);
  }

  /** Appends a validated batch in one write; used when a peer sync extends the tip. */
  async appendMany(blocks: readonly Block[]): Promise<void> {
    if (blocks.length === 0) return;
    await appendFile(
      this.blocksPath,
      blocks.map((block) => `${JSON.stringify(block)}\n`).join(""),
      "utf8",
    );
  }

  /** Replaces the whole chain file atomically; used after a reorg. */
  async rewrite(blocks: readonly Block[]): Promise<void> {
    const payload = blocks.map((block) => `${JSON.stringify(block)}\n`).join("");
    const temporary = `${this.blocksPath}.tmp`;
    const handle = await open(temporary, "w");
    try {
      await handle.writeFile(payload, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, this.blocksPath);
  }

  async readMeta<T>(name: string): Promise<T | null> {
    try {
      const text = await readFile(join(this.directory, META_DIRECTORY, `${name}.json`), "utf8");
      return JSON.parse(text) as T;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async writeMeta(name: string, value: unknown): Promise<void> {
    const target = join(this.directory, META_DIRECTORY, `${name}.json`);
    const temporary = `${target}.tmp`;
    const handle = await open(temporary, "w");
    try {
      await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, target);
  }
}

function isBlockShape(value: unknown): value is Block {
  if (typeof value !== "object" || value === null) return false;
  const block = value as Partial<Block>;
  return (
    typeof block.header === "object" &&
    block.header !== null &&
    typeof block.header.height === "number" &&
    typeof block.header.prevHash === "string" &&
    Array.isArray(block.transactions)
  );
}
