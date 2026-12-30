/**
 * Append-only block storage.
 *
 * Blocks live in one newline-delimited JSON file: append for the normal case,
 * atomic rewrite after a reorg. Rewrites go to a temp file, fsync, then rename,
 * so a power cut cannot leave a half-written chain file.
 */

import { appendFile, mkdir, open, readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { canonicalJson } from "./encoding.ts";
import type { JsonValue } from "./encoding.ts";
import { ChainError } from "./errors.ts";
import type { Logger } from "./log.ts";
import type { Block } from "./types.ts";

const BLOCKS_FILE = "blocks.jsonl";
const META_DIRECTORY = "meta";

export interface StoreRepair {
  /** Bytes dropped from torn, duplicate or non-contiguous lines. */
  bytes: number;
  /** Identical duplicate block lines removed. */
  duplicateBlocks: number;
  /** True when an incomplete final line was dropped. */
  tornFinalLine: boolean;
  /** True when a duplicate or gap in heights cut the file to its good prefix. */
  heightMismatch: boolean;
  /** Blocks dropped from the first bad height onward. */
  droppedBlocks: number;
  /** Height the next block should have had when the file was cut. */
  expectedHeight?: number;
  /** Height found instead. */
  foundHeight?: number;
  /** One-based line number of the first bad block. */
  line?: number;
}

export function logStoreRepair(log: Logger, repair: StoreRepair): void {
  if (repair.heightMismatch) {
    log.warn("block store cut to the last contiguous block after a height mismatch", {
      line: repair.line,
      expectedHeight: repair.expectedHeight,
      foundHeight: repair.foundHeight,
      droppedBlocks: repair.droppedBlocks,
      duplicateBlocks: repair.duplicateBlocks,
      tornFinalLine: repair.tornFinalLine,
      bytes: repair.bytes,
    });
    return;
  }
  log.warn("repaired the block store", {
    bytes: repair.bytes,
    duplicateBlocks: repair.duplicateBlocks,
    tornFinalLine: repair.tornFinalLine,
  });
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
    const byHeight = new Map<number, Block>();
    const lines = text.split("\n");
    let droppedBytes = 0;
    let duplicateBlocks = 0;
    let tornFinalLine = false;
    let heightMismatch = false;
    let droppedBlocks = 0;
    let expectedHeight: number | undefined;
    let foundHeight: number | undefined;
    let mismatchLine: number | undefined;
    for (let index = 0; index < lines.length; index += 1) {
      const rawLine = lines[index]!;
      const line = rawLine.trim();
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
          droppedBytes += Buffer.byteLength(rawLine, "utf8");
          tornFinalLine = true;
          break;
        }
        throw new ChainError(`block store: line ${index + 1} is not valid JSON`, "corrupt_store");
      }
      if (!isBlockShape(parsed)) {
        throw new ChainError(`block store: line ${index + 1} is not a block`, "corrupt_store");
      }
      const height = parsed.header.height;
      const expected = blocks.length;
      if (height === expected) {
        byHeight.set(height, parsed);
        blocks.push(parsed);
        continue;
      }
      const existing = byHeight.get(height);
      if (height < expected && existing && sameBlock(existing, parsed)) {
        // Older builds could append the same block twice when a relay and a
        // sync batch overlapped. Drop only an identical repeat and keep going.
        droppedBytes += Buffer.byteLength(rawLine, "utf8") + (index < lines.length - 1 ? 1 : 0);
        duplicateBlocks += 1;
        continue;
      }
      // A duplicate height with different content, or a missing height, makes
      // every later block unreachable and would crash-loop the node on every
      // restart. Keep the contiguous prefix so it starts at the last good block
      // and syncs the rest from its seed instead.
      heightMismatch = true;
      expectedHeight = expected;
      foundHeight = height;
      mismatchLine = index + 1;
      const tail = lines.slice(index);
      droppedBlocks = tail.filter((entry) => entry.trim().length > 0).length;
      droppedBytes += Buffer.byteLength(tail.join("\n"), "utf8");
      break;
    }
    if (droppedBytes > 0 || duplicateBlocks > 0 || tornFinalLine || heightMismatch) {
      await this.rewrite(blocks);
      this.onRepair?.({
        bytes: droppedBytes,
        duplicateBlocks,
        tornFinalLine,
        heightMismatch,
        droppedBlocks,
        ...(expectedHeight === undefined ? {} : { expectedHeight }),
        ...(foundHeight === undefined ? {} : { foundHeight }),
        ...(mismatchLine === undefined ? {} : { line: mismatchLine }),
      });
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

function sameBlock(left: Block, right: Block): boolean {
  try {
    return (
      canonicalJson(left as unknown as JsonValue) === canonicalJson(right as unknown as JsonValue)
    );
  } catch {
    return false;
  }
}
