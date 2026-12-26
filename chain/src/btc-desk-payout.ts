/**
 * NIGHTOWL payout and treasury helpers for the BTC desk.
 *
 * The CLI payout adapter uses the same `wallet send` path as the node CLI.
 * It never stores the wallet key; only its file path is passed to the CLI.
 */

import { execFile } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ChainError } from "./errors.ts";
import { formatAmount } from "./units.ts";

const CHAIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const TXID_PATTERN = /^[0-9a-f]{64}$/i;
const MAX_MEMO_BYTES = 256;
export const PAYOUT_ATTEMPT_MEMO_PREFIX = "nightowl-btc-desk-payout:";

export function payoutAttemptMemo(attemptId: string): string {
  const value = nonEmpty(attemptId, "attemptId");
  const memo = `${PAYOUT_ATTEMPT_MEMO_PREFIX}${value}`;
  if (Buffer.byteLength(memo, "utf8") > MAX_MEMO_BYTES) {
    throw new ChainError(`payout attempt memo exceeds ${MAX_MEMO_BYTES} bytes`, "bad_config");
  }
  return memo;
}

export interface PayoutInstruction {
  orderId: string;
  to: string;
  units: bigint;
}

export interface PayoutReceipt {
  txid: string;
}

export interface PayoutContext {
  attemptId?: string;
}

export type PayoutNightowl = (
  instruction: PayoutInstruction,
  context?: PayoutContext,
) => Promise<PayoutReceipt>;

export interface PayoutRunnerOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
}

export type PayoutRunner = (
  command: string,
  args: string[],
  options: PayoutRunnerOptions,
) => Promise<{ stdout: string; stderr: string }>;

export interface CliNightowlPayoutOptions {
  keyPath: string;
  rpcUrl: string;
  configPath?: string;
  cliPath?: string;
  nodeBin?: string;
  timeoutMs?: number;
  runner?: PayoutRunner;
}

export interface RpcTreasuryBalanceOptions {
  rpcUrl: string;
  address: string;
  fetchImpl?: typeof fetch;
}

function nonEmpty(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new ChainError(`${name} is required`, "bad_config");
  }
  return value.trim();
}

function trimBaseUrl(value: string): string {
  return value.replace(/\/+$/, "");
}

function defaultRunner(
  command: string,
  args: string[],
  options: PayoutRunnerOptions,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolveRun, rejectRun) => {
    execFile(
      command,
      args,
      {
        cwd: options.cwd,
        env: options.env,
        timeout: options.timeoutMs,
        maxBuffer: MAX_OUTPUT_BYTES,
      },
      (error, stdout, stderr) => {
        if (error) {
          const timedOut = error.killed === true || error.signal === "SIGTERM";
          const detail = String(stderr ?? "").trim();
          rejectRun(
            new ChainError(
              timedOut
                ? "NIGHTOWL wallet send timed out"
                : `NIGHTOWL wallet send failed${detail === "" ? "" : `: ${detail.slice(0, 500)}`}`,
              "payout_failed",
            ),
          );
          return;
        }
        resolveRun({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      },
    );
  });
}

/** Extract the transaction id from `wallet send` text or JSON output. */
export function parseWalletSendTxid(stdout: string): string {
  const text = stdout.trim();
  if (text === "") {
    throw new ChainError("wallet send returned no output", "bad_payout_receipt");
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      for (const key of ["txid", "tx", "hash"]) {
        const candidate = record[key];
        if (typeof candidate === "string" && TXID_PATTERN.test(candidate.trim())) {
          return candidate.trim().toLowerCase();
        }
      }
    }
  } catch {
    // Plain text output is expected from `wallet send`.
  }
  const match = /^\s*tx\s+([0-9a-f]{64})\s*$/im.exec(stdout);
  if (match) return match[1]!.toLowerCase();
  const loose = /([0-9a-f]{64})/i.exec(stdout);
  if (loose) return loose[1]!.toLowerCase();
  throw new ChainError("wallet send output has no transaction id", "bad_payout_receipt");
}

/**
 * Build a real payout function that calls `node src/cli.ts wallet send ...`.
 * The wallet key path is passed to the CLI; key contents never appear in logs.
 */
export function createCliNightowlPayout(options: CliNightowlPayoutOptions): PayoutNightowl {
  const keyPath = nonEmpty(options.keyPath, "keyPath");
  const rpcUrl = trimBaseUrl(nonEmpty(options.rpcUrl, "rpcUrl"));
  const configPath =
    options.configPath === undefined || options.configPath.trim() === ""
      ? undefined
      : options.configPath.trim();
  const cliPath = options.cliPath ?? resolve(CHAIN_DIR, "src/cli.ts");
  const nodeBin = options.nodeBin ?? process.execPath;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new ChainError("payout timeoutMs must be a positive whole number", "bad_config");
  }
  const runner = options.runner ?? defaultRunner;

  return async (instruction: PayoutInstruction, context): Promise<PayoutReceipt> => {
    if (instruction.units <= 0n) {
      throw new ChainError("payout units must be greater than zero", "bad_amount");
    }
    const to = nonEmpty(instruction.to, "payout recipient");
    const args = [
      cliPath,
      "wallet",
      "send",
      "--key",
      keyPath,
      "--to",
      to,
      "--amount",
      formatAmount(instruction.units),
      "--rpc",
      rpcUrl,
    ];
    if (context?.attemptId !== undefined) {
      args.push("--memo", payoutAttemptMemo(context.attemptId));
    }
    if (configPath !== undefined) args.push("--config", configPath);

    let result: { stdout: string; stderr: string };
    try {
      result = await runner(nodeBin, args, {
        cwd: CHAIN_DIR,
        env: process.env,
        timeoutMs,
      });
    } catch (error) {
      if (error instanceof ChainError) throw error;
      throw new ChainError(
        `NIGHTOWL wallet send failed: ${error instanceof Error ? error.message : String(error)}`,
        "payout_failed",
      );
    }
    return { txid: parseWalletSendTxid(result.stdout) };
  };
}

/** Read the native NIGHTOWL balance for one treasury address from the node RPC. */
export function createRpcTreasuryBalance(
  options: RpcTreasuryBalanceOptions,
): () => Promise<bigint> {
  const rpcUrl = trimBaseUrl(nonEmpty(options.rpcUrl, "rpcUrl"));
  const address = nonEmpty(options.address, "address");
  const fetchImpl = options.fetchImpl ?? fetch;
  const url = `${rpcUrl}/api/account/${encodeURIComponent(address)}`;

  return async () => {
    let response: Response;
    try {
      response = await fetchImpl(url, { headers: { accept: "application/json" } });
    } catch (error) {
      throw new ChainError(
        `treasury balance check failed: ${error instanceof Error ? error.message : String(error)}`,
        "treasury_balance_failed",
      );
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new ChainError("treasury balance response is not JSON", "treasury_balance_failed");
    }
    if (!response.ok) {
      throw new ChainError(
        `treasury balance check failed with HTTP ${response.status}`,
        "treasury_balance_failed",
      );
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      throw new ChainError("treasury balance response is invalid", "treasury_balance_failed");
    }
    const balanceRaw = (body as Record<string, unknown>).balance;
    if (typeof balanceRaw !== "string" || !/^(0|[1-9]\d*)$/.test(balanceRaw.trim())) {
      throw new ChainError("treasury balance is not a whole base-unit string", "treasury_balance_failed");
    }
    try {
      return BigInt(balanceRaw.trim());
    } catch {
      throw new ChainError("treasury balance is invalid", "treasury_balance_failed");
    }
  };
}
