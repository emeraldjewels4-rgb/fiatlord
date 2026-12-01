/** An error with a stable machine-readable code, so the CLI and RPC can answer consistently. */
export class ChainError extends Error {
  readonly code: string;

  constructor(message: string, code = "chain_error") {
    super(message);
    this.name = "ChainError";
    this.code = code;
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function errorCode(error: unknown): string {
  return error instanceof ChainError ? error.code : "internal_error";
}
