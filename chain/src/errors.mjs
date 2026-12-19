// @ts-check
/** An error with a stable machine-readable code, so the CLI and RPC can answer consistently. */
export class ChainError extends Error {
  /**
   * @param {string} message
   * @param {string} [code]
   */
  constructor(message, code = "chain_error") {
    super(message);
    this.name = "ChainError";
    /** @type {string} */
    this.code = code;
  }
}

/**
 * @param {unknown} error
 * @returns {string}
 */
export function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * @param {unknown} error
 * @returns {string}
 */
export function errorCode(error) {
  return error instanceof ChainError ? error.code : "internal_error";
}
