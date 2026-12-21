import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const MAGIC = Buffer.from("f9beb4d9", "hex");

function u32(value: number): Buffer {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(value);
  return bytes;
}

function u64(value: bigint): Buffer {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(value);
  return bytes;
}

function compactSize(value: number): Buffer {
  if (value < 0xfd) return Buffer.from([value]);
  throw new Error("fixture compact size is too large");
}

function varBytes(value: Buffer): Buffer {
  return Buffer.concat([compactSize(value.length), value]);
}

function doubleSha256(value: Buffer): Buffer {
  return createHash("sha256")
    .update(createHash("sha256").update(value).digest())
    .digest();
}

function displayHash(value: Buffer): string {
  return Buffer.from(value).reverse().toString("hex");
}

export interface BlkFixture {
  bytes: Buffer;
  blockHash: string;
  blockOffset: number;
  blockSize: number;
  txid: string;
  txOffset: number;
  txSize: number;
}

/** A minimal structurally valid Bitcoin block, optionally with witness data. */
export function makeBlkFile(options: { witness?: boolean } = {}): BlkFixture {
  const version = u32(1);
  const inputs = [
    Buffer.concat([
      Buffer.alloc(32),
      u32(0xffffffff),
      varBytes(Buffer.from([0x00])),
      u32(0xffffffff),
    ]),
  ];
  const outputs = [Buffer.concat([u64(5_000_000_000n), varBytes(Buffer.from([0x51]))])];
  const base = Buffer.concat([version, compactSize(1), ...inputs, compactSize(1), ...outputs, u32(0)]);
  const txid = displayHash(doubleSha256(base));
  const witness = options.witness
    ? Buffer.concat([compactSize(1), varBytes(Buffer.from([0x00]))])
    : Buffer.alloc(0);
  const rawTransaction = options.witness
    ? Buffer.concat([
        version,
        Buffer.from([0x00, 0x01]),
        compactSize(1),
        ...inputs,
        compactSize(1),
        ...outputs,
        witness,
        u32(0),
      ])
    : base;

  const header = Buffer.concat([
    u32(1),
    Buffer.alloc(32),
    Buffer.from(txid, "hex").reverse(),
    u32(1_700_000_000),
    u32(0x1d00ffff),
    u32(0),
  ]);
  const rawBlock = Buffer.concat([header, compactSize(1), rawTransaction]);
  const blockHash = displayHash(doubleSha256(header));
  const bytes = Buffer.concat([MAGIC, u32(rawBlock.length), rawBlock]);

  return {
    bytes,
    blockHash,
    blockOffset: 8,
    blockSize: rawBlock.length,
    txid,
    txOffset: 8 + 80 + 1,
    txSize: rawTransaction.length,
  };
}

/** Write a fixture to `<datadir>/blocks/blk00000.dat`, with zero-filled tail. */
export async function writeBlkDatadir(
  datadir: string,
  options: { witness?: boolean } = {},
): Promise<BlkFixture> {
  const fixture = makeBlkFile(options);
  await mkdir(join(datadir, "blocks"), { recursive: true });
  await writeFile(
    join(datadir, "blocks", "blk00000.dat"),
    Buffer.concat([fixture.bytes, Buffer.alloc(64)]),
  );
  return fixture;
}
