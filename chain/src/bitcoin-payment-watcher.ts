/**
 * Read-only Bitcoin payment watcher over Electrum.
 *
 * It looks up unspent outputs for the scripthash of the exact order address.
 * It never signs, broadcasts or changes anything. The desk still decides when
 * an order is paid: it checks that the observation address, satoshi amount and
 * confirmation count match the order before changing the status.
 */

import { electrumScripthash } from "./bitcoin-address.ts";
import type { BtcPaymentObservation, BtcWatcher } from "./btc-desk.ts";
import { ChainError } from "./errors.ts";
import { createElectrumClient } from "./electrs.ts";
import type { ElectrumClientOptions } from "./electrs.ts";

const HEX32_PATTERN = /^[0-9a-f]{64}$/i;

export interface ElectrumReadClient {
  tip(): Promise<{ height: number }>;
  scripthashUtxos(scripthash: string): Promise<unknown>;
}

interface ParsedUtxo {
  txid: string;
  txPos: number;
  height: number;
  value: number;
  confirmations: number;
}

export class BitcoinPaymentWatcher implements BtcWatcher {
  private readonly client: ElectrumReadClient;

  constructor(client: ElectrumReadClient) {
    if (
      typeof client?.tip !== "function" ||
      typeof client?.scripthashUtxos !== "function"
    ) {
      throw new ChainError("a read-only Electrum client is required", "bad_config");
    }
    this.client = client;
  }

  async observe(address: string, expectedSats?: number): Promise<BtcPaymentObservation | null> {
    if (expectedSats !== undefined && (!Number.isSafeInteger(expectedSats) || expectedSats <= 0)) {
      throw new ChainError(
        "expected amount must be a positive whole number of satoshis",
        "bad_config",
      );
    }
    const subject = validateAddress(address);
    const utxos = await this.loadUtxos(subject);
    if (utxos.length === 0) return null;

    const exact =
      expectedSats === undefined ? [] : utxos.filter((utxo) => utxo.value === expectedSats);
    const chosen = bestUtxo(exact.length > 0 ? exact : utxos);
    return toObservation(subject, chosen);
  }

  /** Every unspent output for the exact address, best output first. */
  async observeAll(address: string): Promise<BtcPaymentObservation[]> {
    const subject = validateAddress(address);
    const utxos = await this.loadUtxos(subject);
    return [...utxos].sort(compareUtxos).map((utxo) => toObservation(subject, utxo));
  }

  private async loadUtxos(subject: string): Promise<ParsedUtxo[]> {
    const scripthash = electrumScripthash(subject);

    const tip = await this.client.tip();
    const tipHeight = tip?.height;
    if (!Number.isSafeInteger(tipHeight) || tipHeight < 0) {
      throw new ChainError("Electrum returned an invalid tip height", "bitcoin_bad_response");
    }

    const raw = await this.client.scripthashUtxos(scripthash);
    if (!Array.isArray(raw)) {
      throw new ChainError("Electrum returned an invalid Bitcoin UTXO list", "bitcoin_bad_response");
    }
    return raw.map((entry, index) => parseUtxo(entry, index, tipHeight));
  }
}

export function createBitcoinPaymentWatcher(
  env: NodeJS.ProcessEnv = process.env,
  options: ElectrumClientOptions = {},
): BitcoinPaymentWatcher {
  return new BitcoinPaymentWatcher(createElectrumClient(env, options));
}

function parseUtxo(entry: unknown, index: number, tipHeight: number): ParsedUtxo {
  const fail = (reason: string): never => {
    throw new ChainError(
      `Electrum returned an invalid Bitcoin UTXO at index ${index}: ${reason}`,
      "bitcoin_bad_response",
    );
  };
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    fail("expected an object");
  }
  const raw = entry as Record<string, unknown>;
  if (typeof raw.tx_hash !== "string" || !HEX32_PATTERN.test(raw.tx_hash)) {
    fail("bad tx_hash");
  }
  if (typeof raw.tx_pos !== "number" || !Number.isSafeInteger(raw.tx_pos) || raw.tx_pos < 0) {
    fail("bad tx_pos");
  }
  if (typeof raw.value !== "number" || !Number.isSafeInteger(raw.value) || raw.value <= 0) {
    fail("bad value");
  }
  if (typeof raw.height !== "number" || !Number.isSafeInteger(raw.height) || raw.height < 0) {
    fail("bad height");
  }
  const txid = raw.tx_hash as string;
  const txPos = raw.tx_pos as number;
  const value = raw.value as number;
  const height = raw.height as number;
  const confirmations =
    height > 0 && height <= tipHeight ? tipHeight - height + 1 : 0;
  return { txid: txid.toLowerCase(), txPos, height, value, confirmations };
}

function validateAddress(address: string): string {
  const subject = address.trim();
  if (subject === "") {
    throw new ChainError("a Bitcoin address is required", "bad_address");
  }
  if (HEX32_PATTERN.test(subject)) {
    throw new ChainError("a Bitcoin address is required, not a raw scripthash", "bad_address");
  }
  return subject;
}

function toObservation(subject: string, utxo: ParsedUtxo): BtcPaymentObservation {
  return {
    txid: utxo.txid,
    address: subject,
    sats: utxo.value,
    confirmations: utxo.confirmations,
  };
}

function compareUtxos(a: ParsedUtxo, b: ParsedUtxo): number {
  if (a.confirmations !== b.confirmations) return b.confirmations - a.confirmations;
  if (a.height !== b.height) return b.height - a.height;
  if (a.txPos !== b.txPos) return a.txPos - b.txPos;
  return a.txid < b.txid ? -1 : a.txid > b.txid ? 1 : 0;
}

function bestUtxo(utxos: ParsedUtxo[]): ParsedUtxo {
  return utxos.reduce((best, utxo) => (compareUtxos(utxo, best) < 0 ? utxo : best));
}
