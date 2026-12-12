/**
 * Address bridge between the chain's own `fl…` form and the `0x…` form that
 * EVM wallets display.
 *
 * Both forms carry the same 20-byte body, so an address can be converted in
 * either direction without a lookup table. This file is read-only: it names an
 * account, it does not add a new key type to consensus.
 */

import { decodeAddressBody, encodeAddressBody } from "./crypto.ts";
import { ChainError } from "./errors.ts";

/** 1 NIGHTOWL unit is 10^10 wei, so 1 NIGHTOWL is 10^18 wei in a wallet. */
export const WEI_PER_UNIT = 10n ** 10n;

const ETH_ADDRESS_PATTERN = /^0x[0-9a-fA-F]{40}$/;

export function isEthAddress(value: unknown): value is string {
  return typeof value === "string" && ETH_ADDRESS_PATTERN.test(value);
}

/** The `0x…` form of a chain address, for wallets and EVM tools. */
export function ethAddressOfChainAddress(address: string): string {
  return `0x${Buffer.from(decodeAddressBody(address)).toString("hex")}`;
}

/** The chain account behind a `0x…` address. */
export function chainAddressOfEthAddress(address: string): string {
  if (!isEthAddress(address)) {
    throw new ChainError(`invalid EVM address ${JSON.stringify(address)}`, "bad_address");
  }
  return encodeAddressBody(new Uint8Array(Buffer.from(address.slice(2), "hex")));
}

/** Chain units to the 18-decimal value an EVM wallet expects. */
export function unitsToWei(units: bigint): bigint {
  return units * WEI_PER_UNIT;
}
