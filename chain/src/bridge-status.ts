/** Read-only status and reconciliation view of a bridge replay store. */

import { resolve } from "node:path";
import { readBridgeStoreSnapshot } from "./bridge-store.ts";

const MINT_KEY = /^mint:([1-9]\d*):(0x[0-9a-fA-F]{64})$/;
const RELEASE_KEY = /^release:([1-9]\d*):(0x[0-9a-fA-F]{64}):(0|[1-9]\d*)$/;

export type BridgeReplayKey =
  | {
      type: "mint";
      chainId: string;
      txHash: string;
      logIndex: null;
    }
  | {
      type: "release";
      chainId: string;
      txHash: string;
      logIndex: number;
    };

export interface BridgeStuckItem {
  key: string;
  type: "mint" | "release";
  status: "stuck";
  chainId: string;
  txHash: string;
  logIndex: number | null;
  reason: string;
}

export interface BridgeUnknownItem {
  key: string;
  status: "unknown";
  reason: string;
}

export interface BridgeServiceStatus {
  readOnly: true;
  store: string;
  exists: boolean;
  reserved: string[];
  stuck: {
    mint: BridgeStuckItem[];
    release: BridgeStuckItem[];
  };
  unknown: BridgeUnknownItem[];
  counts: {
    reserved: number;
    stuckMint: number;
    stuckRelease: number;
    unknown: number;
  };
}

export function parseBridgeReplayKey(key: string): BridgeReplayKey | null {
  const mint = MINT_KEY.exec(key);
  if (mint) {
    return {
      type: "mint",
      chainId: mint[1]!,
      txHash: mint[2]!.toLowerCase(),
      logIndex: null,
    };
  }
  const release = RELEASE_KEY.exec(key);
  if (release) {
    const logIndex = Number(release[3]);
    if (!Number.isSafeInteger(logIndex)) return null;
    return {
      type: "release",
      chainId: release[1]!,
      txHash: release[2]!.toLowerCase(),
      logIndex,
    };
  }
  return null;
}

export function bridgeServiceStatus(storePath: string): BridgeServiceStatus {
  const store = resolve(storePath);
  const snapshot = readBridgeStoreSnapshot(store);
  const stuckMint: BridgeStuckItem[] = [];
  const stuckRelease: BridgeStuckItem[] = [];
  const unknown: BridgeUnknownItem[] = [];

  for (const key of snapshot.keys) {
    const parsed = parseBridgeReplayKey(key);
    if (!parsed) {
      unknown.push({
        key,
        status: "unknown",
        reason: "not a mint or release replay key",
      });
      continue;
    }
    const item: BridgeStuckItem = {
      key,
      ...parsed,
      status: "stuck",
      reason: "reserved before an external send; no completion record is stored",
    };
    if (parsed.type === "mint") {
      stuckMint.push(item);
    } else {
      stuckRelease.push(item);
    }
  }

  return {
    readOnly: true,
    store,
    exists: snapshot.exists,
    reserved: snapshot.keys,
    stuck: {
      mint: stuckMint,
      release: stuckRelease,
    },
    unknown,
    counts: {
      reserved: snapshot.keys.length,
      stuckMint: stuckMint.length,
      stuckRelease: stuckRelease.length,
      unknown: unknown.length,
    },
  };
}
