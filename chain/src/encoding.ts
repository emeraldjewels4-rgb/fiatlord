/**
 * Deterministic JSON.
 *
 * Every hash in the chain - transaction ids, merkle roots, block hashes, state
 * roots - is a SHA-256 over a canonical encoding. Two nodes that agree on a
 * value must agree on its bytes, so object keys are sorted, whitespace is
 * dropped and only integers are allowed as numbers. Amounts travel as decimal
 * strings because a uint64 does not survive a JSON round trip in JavaScript.
 */

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

export type JsonObject = { [key: string]: JsonValue };

/** The name this module's API uses for any value that can be canonicalised. */
export type Json = JsonValue;

/** Match canonicalJson's number rules for numbers embedded in state-root entries. */
export function canonicalInteger(value: number): string {
  if (!Number.isFinite(value)) {
    throw new TypeError("canonicalJson: numbers must be finite");
  }
  if (!Number.isSafeInteger(value)) {
    throw new TypeError("canonicalJson: numbers must be safe integers");
  }
  return String(value);
}

export function canonicalJson(value: JsonValue): string {
  if (value === null) return "null";

  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "number":
      return canonicalInteger(value);
    case "string":
      return JSON.stringify(value);
    case "object": {
      if (Array.isArray(value)) {
        return `[${value.map(canonicalJson).join(",")}]`;
      }
      const object = value as JsonObject;
      const keys = Object.keys(object).sort();
      const parts: string[] = [];
      for (const key of keys) {
        parts.push(`${JSON.stringify(key)}:${canonicalJson(object[key]!)}`);
      }
      return `{${parts.join(",")}}`;
    }
    default:
      throw new TypeError("canonicalJson: unsupported value");
  }
}

interface CanonicalStateAccount {
  balance: bigint;
  nonce: number;
}

const EMPTY_STATE_ACCOUNT: CanonicalStateAccount = { balance: 0n, nonce: 0 };

/**
 * Canonical JSON for a state root's sorted entry array.
 *
 * Each entry is `[address, balance, nonce]`, with `[symbol, amount]` pairs
 * appended when the address holds coins. This builds the same bytes as
 * `canonicalJson(entries)` directly, without allocating the nested tree or
 * re-sorting coin symbols for every account on every block.
 */
export function canonicalStateRootJson(
  accounts: ReadonlyMap<string, CanonicalStateAccount>,
  coinBalances: ReadonlyMap<string, ReadonlyMap<string, bigint>>,
): string {
  const coinSymbols = [...coinBalances.keys()].sort();
  const coinEntries = new Map<string, string[]>();
  for (const symbol of coinSymbols) {
    const balances = coinBalances.get(symbol);
    if (balances === undefined) continue;
    const quotedSymbol = JSON.stringify(symbol);
    for (const [address, amount] of balances) {
      if (amount <= 0n) continue;
      let coins = coinEntries.get(address);
      if (coins === undefined) {
        coins = [];
        coinEntries.set(address, coins);
      }
      coins.push(`[${quotedSymbol},"${amount.toString()}"]`);
    }
  }

  const addresses: string[] = [];
  for (const [address, account] of accounts) {
    if (account.balance !== 0n || account.nonce !== 0) addresses.push(address);
  }
  for (const address of coinEntries.keys()) addresses.push(address);
  addresses.sort();

  const entries: string[] = [];
  let previous: string | undefined;
  for (const address of addresses) {
    if (address === previous) continue;
    previous = address;
    const account = accounts.get(address) ?? EMPTY_STATE_ACCOUNT;
    let entry = `[${JSON.stringify(address)},"${account.balance.toString()}",${canonicalInteger(account.nonce)}`;
    const coins = coinEntries.get(address);
    if (coins !== undefined) entry += `,[${coins.join(",")}]`;
    entries.push(`${entry}]`);
  }
  return `[${entries.join(",")}]`;
}

export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Drop `undefined` fields so an optional memo does not change the hash. */
export function compactObject<T extends Record<string, unknown>>(input: T): JsonObject {
  const out: JsonObject = {};
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) continue;
    out[key] = value as JsonValue;
  }
  return out;
}
