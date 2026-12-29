/**
 * Unit scaling between Lover River KLDA (8 decimals) and the Polygon-side
 * KLDA token. The Polygon token's decimals are read from the token contract,
 * so the same relayer works for an 8-decimal KLDA token (1:1 base units) and
 * for the old 18-decimal AIR token (10^10 base units per KLDA base unit).
 */
export const KLDA_DECIMALS = 8;
export const POLYGON_TOKEN_DECIMALS = 18;
export const UNIT_SCALE = 10n ** BigInt(POLYGON_TOKEN_DECIMALS - KLDA_DECIMALS);

/** Base-unit multiplier between KLDA and a token with `tokenDecimals` places. */
export function conversionScale(tokenDecimals = POLYGON_TOKEN_DECIMALS) {
  if (!Number.isInteger(tokenDecimals) || tokenDecimals < KLDA_DECIMALS || tokenDecimals > 36) {
    throw new Error(`invalid Polygon token decimals ${tokenDecimals}`);
  }
  return 10n ** BigInt(tokenDecimals - KLDA_DECIMALS);
}

/** Lover River KLDA base units -> Polygon token base units. */
export function kladaToPolygonUnits(amount, tokenDecimals = POLYGON_TOKEN_DECIMALS) {
  const value = BigInt(amount);
  if (value < 0n) throw new Error(`negative amount ${amount}`);
  return value * conversionScale(tokenDecimals);
}

/** Polygon token base units -> Lover River KLDA base units (drops sub-unit dust). */
export function polygonToKladaUnits(amount, tokenDecimals = POLYGON_TOKEN_DECIMALS) {
  const value = BigInt(amount);
  if (value < 0n) throw new Error(`negative amount ${amount}`);
  return value / conversionScale(tokenDecimals);
}
