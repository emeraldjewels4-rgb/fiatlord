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

export function canonicalJson(value: JsonValue): string {
  if (value === null) return "null";

  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "number": {
      if (!Number.isFinite(value)) {
        throw new TypeError("canonicalJson: numbers must be finite");
      }
      if (!Number.isSafeInteger(value)) {
        throw new TypeError("canonicalJson: numbers must be safe integers");
      }
      return String(value);
    }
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
