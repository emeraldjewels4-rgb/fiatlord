/**
 * Read-only smoke check for a watch-only xpub address.
 *
 * Before taking real orders, derive an address from the configured account
 * xpub, compute its Electrum scripthash, and ask the live Electrum endpoint for
 * the tip and unspent outputs of that exact scripthash. The client interface
 * exposes read methods only; this module never signs or broadcasts.
 */

import { electrumScripthash } from "./bitcoin-address.ts";
import { WatchOnlyAddressGenerator } from "./bitcoin-watch-only.ts";
import { ChainError } from "./errors.ts";
import { createElectrumClient } from "./electrs.ts";
import type { ElectrumClient, ElectrumClientOptions } from "./electrs.ts";

const HEX32_PATTERN = /^[0-9a-f]{64}$/i;
const MAX_EXTERNAL_INDEX = 0x7fffffff;

export interface WatchOnlySmokeClient {
  tip(): Promise<{ height: number }>;
  scripthashUtxos(scripthash: string): Promise<unknown>;
}

export interface WatchOnlySmokeResult {
  index: number;
  address: string;
  scripthash: string;
  tipHeight: number;
  utxoCount: number;
  confirmedSats: number;
  unconfirmedSats: number;
}

export interface WatchOnlySmokeOptions {
  xpub: string;
  index?: number;
  client: WatchOnlySmokeClient;
}

export function createWatchOnlySmokeClient(
  env: NodeJS.ProcessEnv = process.env,
  options: ElectrumClientOptions = {},
): ElectrumClient {
  return createElectrumClient(env, options);
}

export async function checkWatchOnlyAddress(
  options: WatchOnlySmokeOptions,
): Promise<WatchOnlySmokeResult> {
  const index = options.index ?? 0;
  if (!Number.isSafeInteger(index) || index < 0 || index > MAX_EXTERNAL_INDEX) {
    throw new ChainError(
      `watch-only address index must be 0-${MAX_EXTERNAL_INDEX}, got ${String(index)}`,
      "bad_index",
    );
  }
  if (
    typeof options.client?.tip !== "function" ||
    typeof options.client?.scripthashUtxos !== "function"
  ) {
    throw new ChainError("a read-only Electrum client is required for the smoke check", "bad_config");
  }

  const address = new WatchOnlyAddressGenerator(options.xpub).addressAt(index);
  const scripthash = electrumScripthash(address);
  if (!HEX32_PATTERN.test(scripthash)) {
    throw new ChainError("could not compute the derived address scripthash", "bad_address");
  }

  const tip = await options.client.tip();
  const tipHeight = tip?.height;
  if (!Number.isSafeInteger(tipHeight) || tipHeight < 0) {
    throw new ChainError(
      "Electrum returned an invalid tip height for the smoke check",
      "bitcoin_bad_response",
    );
  }

  const raw = await options.client.scripthashUtxos(scripthash);
  if (!Array.isArray(raw)) {
    throw new ChainError(
      "Electrum returned an invalid UTXO list for the derived scripthash",
      "bitcoin_bad_response",
    );
  }

  let confirmedSats = 0;
  let unconfirmedSats = 0;
  for (let position = 0; position < raw.length; position += 1) {
    const utxo = parseUtxo(raw[position], position, tipHeight);
    const total = utxo.height === 0 ? unconfirmedSats : confirmedSats;
    if (utxo.value > Number.MAX_SAFE_INTEGER - total) {
      throw new ChainError(
        `Electrum UTXO total is too large for the smoke check at index ${position}`,
        "bitcoin_bad_response",
      );
    }
    if (utxo.height === 0) unconfirmedSats += utxo.value;
    else confirmedSats += utxo.value;
  }

  return {
    index,
    address,
    scripthash,
    tipHeight,
    utxoCount: raw.length,
    confirmedSats,
    unconfirmedSats,
  };
}

function parseUtxo(
  entry: unknown,
  position: number,
  tipHeight: number,
): { height: number; value: number } {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    throw invalidUtxo(position, "expected an object");
  }
  const raw = entry as Record<string, unknown>;
  if (typeof raw.tx_hash !== "string" || !HEX32_PATTERN.test(raw.tx_hash)) {
    throw invalidUtxo(position, "bad tx_hash");
  }
  if (typeof raw.tx_pos !== "number" || !Number.isSafeInteger(raw.tx_pos) || raw.tx_pos < 0) {
    throw invalidUtxo(position, "bad tx_pos");
  }
  if (typeof raw.height !== "number" || !Number.isSafeInteger(raw.height) || raw.height < 0) {
    throw invalidUtxo(position, "bad height");
  }
  if (raw.height > tipHeight) {
    throw invalidUtxo(position, `height ${raw.height} is above the tip ${tipHeight}`);
  }
  if (typeof raw.value !== "number" || !Number.isSafeInteger(raw.value) || raw.value <= 0) {
    throw invalidUtxo(position, "bad value");
  }
  return { height: raw.height, value: raw.value };
}

function invalidUtxo(position: number, reason: string): ChainError {
  return new ChainError(
    `Electrum returned an invalid Bitcoin UTXO for the derived scripthash at index ${position}: ${reason}`,
    "bitcoin_bad_response",
  );
}
