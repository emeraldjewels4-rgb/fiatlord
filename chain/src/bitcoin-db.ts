/**
 * Read-only SQL Server client for BitcoinDatabaseGenerator output.
 *
 * BitcoinDatabaseGenerator writes a fixed schema to SQL Server. This module
 * exposes only fixed SELECT statements over that schema; it has no method that
 * accepts SQL and no INSERT, UPDATE, DELETE, MERGE or EXEC path. It is loaded
 * only by the `db` CLI command, so the node does not need the SQL Server driver.
 *
 * The schema stores hashes in display order (the reverse of the raw digest),
 * so a VARBINARY hash is rendered as hex without reversing it again.
 */

import type { JsonObject, JsonValue } from "./encoding.ts";
import { ChainError, errorMessage } from "./errors.ts";

export const DEFAULT_SQL_LIMIT = 100;
export const MAX_SQL_LIMIT = 1_000;

const HASH_PATTERN = /^[0-9a-f]{64}$/i;

export type SqlParameterType = "int" | "bigint" | "varbinary32";

export interface SqlRequest {
  input(name: string, type: SqlParameterType, value: unknown): SqlRequest;
  query<T>(sql: string): Promise<{ recordset: T[] }>;
}

export interface SqlConnection {
  request(): SqlRequest;
  close(): Promise<void>;
}

export type SqlConnector = (options: SqlServerOptions) => Promise<SqlConnection>;

export interface SqlServerOptions {
  server: string;
  database: string;
  user?: string;
  password?: string;
  port?: number;
  instanceName?: string;
  encrypt?: boolean;
  trustServerCertificate?: boolean;
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
}

/**
 * Every statement this module can send. The `block` and `transaction` methods
 * combine these fixed statements; callers cannot supply SQL or table names.
 */
export const SQLSERVER_QUERIES = {
  blocks: `SELECT TOP (@limit)
      BlockId, BlockchainFileId, BlockVersion, BlockHash,
      PreviousBlockHash, BlockTimestamp
    FROM Block
    ORDER BY BlockId DESC`,
  blockById: `SELECT TOP (1)
      BlockId, BlockchainFileId, BlockVersion, BlockHash,
      PreviousBlockHash, BlockTimestamp
    FROM Block
    WHERE BlockId = @id`,
  blockByHash: `SELECT TOP (1)
      BlockId, BlockchainFileId, BlockVersion, BlockHash,
      PreviousBlockHash, BlockTimestamp
    FROM Block
    WHERE BlockHash = @hash`,
  transactions: `SELECT TOP (@limit)
      BitcoinTransactionId, BlockId, TransactionHash,
      TransactionVersion, TransactionLockTime
    FROM BitcoinTransaction
    WHERE BlockId = @blockId
    ORDER BY BitcoinTransactionId`,
  transactionByHash: `SELECT TOP (1)
      BitcoinTransactionId, BlockId, TransactionHash,
      TransactionVersion, TransactionLockTime
    FROM BitcoinTransaction
    WHERE TransactionHash = @hash`,
  transactionInputs: `SELECT
      ti.TransactionInputId,
      ti.BitcoinTransactionId,
      ti.SourceTransactionOutputId,
      tis.SourceTransactionHash,
      tis.SourceTransactionOutputIndex
    FROM TransactionInput ti
    INNER JOIN BitcoinTransaction t
      ON t.BitcoinTransactionId = ti.BitcoinTransactionId
    LEFT JOIN TransactionInputSource tis
      ON tis.TransactionInputId = ti.TransactionInputId
    WHERE t.TransactionHash = @hash
    ORDER BY ti.TransactionInputId`,
  transactionOutputs: `SELECT
      o.TransactionOutputId,
      o.BitcoinTransactionId,
      o.OutputIndex,
      o.OutputValueBtc,
      o.OutputScript
    FROM TransactionOutput o
    INNER JOIN BitcoinTransaction t
      ON t.BitcoinTransactionId = o.BitcoinTransactionId
    WHERE t.TransactionHash = @hash
    ORDER BY o.OutputIndex`,
  blockSummary: `SELECT
      BlockId, BlockchainFileId, BlockVersion, BlockHash,
      PreviousBlockHash, BlockTimestamp, TransactionCount,
      TransactionInputCount, TotalInputBtc, TransactionOutputCount,
      TotalOutputBtc, TransactionFeeBtc, TotalUnspentOutputBtc
    FROM View_BlockAggregated
    WHERE BlockId = @id`,
  transactionSummary: `SELECT
      BitcoinTransactionId, BlockId, TransactionHash, TransactionVersion,
      TransactionLockTime, TransactionInputCount, TotalInputBtc,
      TransactionOutputCount, TotalOutputBtc, TransactionFeeBtc,
      TotalUnspentOutputBtc
    FROM View_TransactionAggregated
    WHERE BitcoinTransactionId = @id`,
} as const satisfies Record<string, string>;

const FIXED_SQL = new Set<string>(Object.values(SQLSERVER_QUERIES));

interface Parameter {
  name: string;
  type: SqlParameterType;
  value: unknown;
}

/** A client whose only public database operations are the fixed queries above. */
export class BitcoinDbClient {
  private readonly options: SqlServerOptions;
  private readonly connector: SqlConnector;
  private connection?: SqlConnection;
  private connectionPromise?: Promise<SqlConnection>;

  constructor(options: SqlServerOptions, connector: SqlConnector = connectSqlServer) {
    this.options = options;
    this.connector = connector;
  }

  /** Latest blocks by descending BlockId. */
  async blocks(limit = DEFAULT_SQL_LIMIT): Promise<JsonValue[]> {
    const safeLimit = requireLimit(limit);
    const rows = await runFixedQuery<Record<string, unknown>>(
      await this.getConnection(),
      SQLSERVER_QUERIES.blocks,
      [{ name: "limit", type: "int", value: safeLimit }],
    );
    return rows.map(normalizeRecord);
  }

  /** One block by numeric BlockId or 64-character display hash, plus its aggregate view. */
  async block(idOrHash: string | number): Promise<JsonObject> {
    const target = parseBlockTarget(idOrHash);
    const [block] =
      target.kind === "id"
        ? await runFixedQuery<Record<string, unknown>>(
            await this.getConnection(),
            SQLSERVER_QUERIES.blockById,
            [{ name: "id", type: "bigint", value: target.id }],
          )
        : await runFixedQuery<Record<string, unknown>>(
            await this.getConnection(),
            SQLSERVER_QUERIES.blockByHash,
            [{ name: "hash", type: "varbinary32", value: target.hash }],
          );
    if (!block) {
      throw new ChainError("no block with that id or hash in the database", "not_found");
    }
    const normalized = normalizeRecord(block);
    const blockId = normalized.BlockId;
    const [summary] = await runFixedQuery<Record<string, unknown>>(
      await this.getConnection(),
      SQLSERVER_QUERIES.blockSummary,
      [{ name: "id", type: "bigint", value: blockId }],
    );
    return { block: normalized, summary: summary ? normalizeRecord(summary) : null };
  }

  /** Transactions in one block, by BitcoinTransactionId. */
  async transactions(blockId: string | number, limit = DEFAULT_SQL_LIMIT): Promise<JsonValue[]> {
    const id = parseBlockId(blockId);
    const safeLimit = requireLimit(limit);
    const rows = await runFixedQuery<Record<string, unknown>>(
      await this.getConnection(),
      SQLSERVER_QUERIES.transactions,
      [
        { name: "blockId", type: "bigint", value: id },
        { name: "limit", type: "int", value: safeLimit },
      ],
    );
    return rows.map(normalizeRecord);
  }

  /** One transaction by display txid, with its inputs, outputs and aggregate view. */
  async transaction(txid: string): Promise<JsonObject> {
    const hash = requireHash(txid, "Bitcoin transaction id");
    const [transaction] = await runFixedQuery<Record<string, unknown>>(
      await this.getConnection(),
      SQLSERVER_QUERIES.transactionByHash,
      [{ name: "hash", type: "varbinary32", value: hash }],
    );
    if (!transaction) {
      throw new ChainError("no transaction with that id in the database", "not_found");
    }
    const normalized = normalizeRecord(transaction);
    const id = normalized.BitcoinTransactionId;
    const inputs = await runFixedQuery<Record<string, unknown>>(
      await this.getConnection(),
      SQLSERVER_QUERIES.transactionInputs,
      [{ name: "hash", type: "varbinary32", value: hash }],
    );
    const outputs = await runFixedQuery<Record<string, unknown>>(
      await this.getConnection(),
      SQLSERVER_QUERIES.transactionOutputs,
      [{ name: "hash", type: "varbinary32", value: hash }],
    );
    const [summary] = await runFixedQuery<Record<string, unknown>>(
      await this.getConnection(),
      SQLSERVER_QUERIES.transactionSummary,
      [{ name: "id", type: "bigint", value: id }],
    );
    return {
      transaction: normalized,
      inputs: inputs.map(normalizeRecord),
      outputs: outputs.map(normalizeRecord),
      summary: summary ? normalizeRecord(summary) : null,
    };
  }

  /** Close the pool. Safe to call when no connection was opened. */
  async close(): Promise<void> {
    const pending = this.connectionPromise;
    this.connectionPromise = undefined;
    const connection = this.connection ?? (pending ? await pending.catch(() => undefined) : undefined);
    this.connection = undefined;
    if (connection) await connection.close();
  }

  private async getConnection(): Promise<SqlConnection> {
    if (this.connection) return this.connection;
    if (!this.connectionPromise) {
      this.connectionPromise = this.connector(this.options)
        .then((connection) => {
          this.connection = connection;
          return connection;
        })
        .catch((error: unknown) => {
          this.connectionPromise = undefined;
          if (error instanceof ChainError) throw error;
          throw new ChainError(
            `cannot connect to SQL Server: ${errorMessage(error)}`,
            "sqlserver_unreachable",
          );
        });
    }
    return this.connectionPromise;
  }
}

async function runFixedQuery<T>(
  connection: SqlConnection,
  sql: string,
  parameters: readonly Parameter[],
): Promise<T[]> {
  if (!FIXED_SQL.has(sql)) {
    throw new ChainError("refusing a non-fixed SQL statement", "sqlserver_bad_query");
  }
  const request = connection.request();
  for (const parameter of parameters) {
    request.input(parameter.name, parameter.type, parameter.value);
  }
  let result: { recordset: T[] };
  try {
    result = await request.query<T>(sql);
  } catch (error) {
    throw new ChainError(
      `SQL Server query failed: ${errorMessage(error)}`,
      "sqlserver_query_failed",
    );
  }
  return result.recordset;
}

export interface BitcoinDbClientOptions extends Partial<SqlServerOptions> {}

/**
 * Build a client from environment settings. Credentials are never accepted in
 * a connection URL, and the client never logs them.
 *
 * Required: BITCOIN_DB_DATABASE. Server defaults to localhost.
 */
export function createBitcoinDbClient(
  env: NodeJS.ProcessEnv = process.env,
  options: BitcoinDbClientOptions = {},
): BitcoinDbClient {
  const rawServer = (options.server ?? env.BITCOIN_DB_SERVER ?? "localhost").trim();
  if (rawServer === "") {
    throw new ChainError("SQL Server host is required", "missing_config");
  }
  const database = (options.database ?? env.BITCOIN_DB_DATABASE ?? "").trim();
  if (database === "") {
    throw new ChainError(
      "BITCOIN_DB_DATABASE is required (or pass --db-database)",
      "missing_config",
    );
  }

  let server = rawServer;
  let instanceName =
    options.instanceName ?? optionalEnv(env, "BITCOIN_DB_INSTANCE") ?? undefined;
  const separator = server.indexOf("\\");
  if (instanceName === undefined && separator > 0) {
    instanceName = server.slice(separator + 1);
    server = server.slice(0, separator);
  }
  if (instanceName !== undefined && instanceName.trim() === "") {
    throw new ChainError("SQL Server instance name must not be empty", "missing_config");
  }

  const port =
    options.port ?? optionalInteger(env, "BITCOIN_DB_PORT", 1, 65_535);
  if (port !== undefined && instanceName !== undefined) {
    throw new ChainError(
      "set either BITCOIN_DB_PORT or BITCOIN_DB_INSTANCE, not both",
      "bad_config",
    );
  }

  const user = options.user ?? optionalEnv(env, "BITCOIN_DB_USER");
  const password = options.password ?? optionalEnv(env, "BITCOIN_DB_PASSWORD");
  if ((user === undefined) !== (password === undefined)) {
    throw new ChainError(
      "BITCOIN_DB_USER and BITCOIN_DB_PASSWORD must be set together",
      "missing_config",
    );
  }

  const connectTimeoutMs =
    options.connectTimeoutMs ?? optionalInteger(env, "BITCOIN_DB_CONNECT_TIMEOUT_MS", 1, 60_000);
  const requestTimeoutMs =
    options.requestTimeoutMs ?? optionalInteger(env, "BITCOIN_DB_REQUEST_TIMEOUT_MS", 1, 300_000);

  return new BitcoinDbClient({
    server,
    database,
    user,
    password,
    port,
    instanceName,
    encrypt: options.encrypt ?? booleanEnv(env, "BITCOIN_DB_ENCRYPT", false),
    trustServerCertificate:
      options.trustServerCertificate ??
      booleanEnv(env, "BITCOIN_DB_TRUST_SERVER_CERTIFICATE", false),
    connectTimeoutMs,
    requestTimeoutMs,
  });
}

export interface SqlServerDriverConfig {
  server: string;
  database: string;
  user?: string;
  password?: string;
  port?: number;
  connectionTimeout?: number;
  requestTimeout?: number;
  options: {
    readOnlyIntent: true;
    encrypt: boolean;
    trustServerCertificate: boolean;
    appName: string;
    instanceName?: string;
  };
  pool: { min: number; max: number; idleTimeoutMillis: number };
}

/** The exact driver configuration; exported so tests can verify read-only intent. */
export function sqlServerConfig(options: SqlServerOptions): SqlServerDriverConfig {
  const config: SqlServerDriverConfig = {
    server: options.server,
    database: options.database,
    connectionTimeout: options.connectTimeoutMs,
    requestTimeout: options.requestTimeoutMs,
    options: {
      readOnlyIntent: true,
      encrypt: options.encrypt ?? false,
      trustServerCertificate: options.trustServerCertificate ?? false,
      appName: "loveriver-entangle",
    },
    pool: { min: 0, max: 2, idleTimeoutMillis: 5_000 },
  };
  if (options.user !== undefined) {
    config.user = options.user;
    config.password = options.password;
  }
  if (options.port !== undefined) config.port = options.port;
  if (options.instanceName !== undefined) {
    config.options.instanceName = options.instanceName;
  }
  return config;
}

function connectSqlServer(options: SqlServerOptions): Promise<SqlConnection> {
  return import("mssql")
    .catch((error: unknown) => {
      throw new ChainError(
        `SQL Server support needs the mssql dependency: run npm install (${errorMessage(error)})`,
        "sqlserver_unavailable",
      );
    })
    .then(async (imported) => {
      const mssql = mssqlModule(imported);
      const pool = await mssql.connect(sqlServerConfig(options) as Parameters<typeof mssql.connect>[0]);
      // A pool-level error must not crash the CLI after a failed request.
      pool.on("error", () => {});

      return {
        request: () => wrapRequest(pool.request(), mssql),
        close: async () => {
          await pool.close();
        },
      };
    });
}

type MssqlModule = typeof import("mssql");

function mssqlModule(imported: unknown): MssqlModule {
  const module = imported as { default?: MssqlModule };
  return module.default ?? (imported as MssqlModule);
}

function wrapRequest(request: import("mssql").Request, mssql: MssqlModule): SqlRequest {
  const wrapper: SqlRequest = {
    input(name, type, value) {
      request.input(name, mssqlType(mssql, type), value);
      return wrapper;
    },
    async query<T>(sql: string): Promise<{ recordset: T[] }> {
      const result = await request.query<T>(sql);
      return { recordset: result.recordset };
    },
  };
  return wrapper;
}

type MssqlParameterType = Parameters<import("mssql").Request["input"]>[1];

function mssqlType(mssql: MssqlModule, type: SqlParameterType): MssqlParameterType {
  switch (type) {
    case "int":
      return mssql.Int;
    case "bigint":
      return mssql.BigInt;
    case "varbinary32":
      return mssql.VarBinary(32);
  }
}

function normalizeRecord(row: Record<string, unknown>): JsonObject {
  const result: JsonObject = {};
  for (const [key, value] of Object.entries(row)) {
    result[key] = normalizeValue(value);
  }
  return result;
}

function normalizeValue(value: unknown): JsonValue {
  if (value === undefined || value === null) return null;
  if (typeof value === "string" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : String(value);
  }
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Uint8Array) return Buffer.from(value).toString("hex");
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(normalizeValue);
  if (typeof value === "object") {
    const result: JsonObject = {};
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      result[key] = normalizeValue(nested);
    }
    return result;
  }
  return String(value);
}

function parseBlockTarget(value: string | number): { kind: "id"; id: number } | { kind: "hash"; hash: Buffer } {
  if (typeof value === "string" && HASH_PATTERN.test(value.trim())) {
    return { kind: "hash", hash: Buffer.from(value.trim(), "hex") };
  }
  return { kind: "id", id: parseBlockId(value) };
}

function parseBlockId(value: string | number): number {
  const text = String(value).trim();
  if (!/^\d+$/.test(text)) {
    throw new ChainError(
      `block id must be a non-negative integer, got ${JSON.stringify(value)}`,
      "bad_request",
    );
  }
  const id = Number(text);
  if (!Number.isSafeInteger(id) || id < 0) {
    throw new ChainError(
      `block id must be a non-negative safe integer, got ${JSON.stringify(value)}`,
      "bad_request",
    );
  }
  return id;
}

function requireHash(value: string, label: string): Buffer {
  const text = value.trim();
  if (!HASH_PATTERN.test(text)) {
    throw new ChainError(`${label} must be 64 hex characters, got ${JSON.stringify(value)}`, "bad_request");
  }
  return Buffer.from(text, "hex");
}

function requireLimit(limit: number): number {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_SQL_LIMIT) {
    throw new ChainError(
      `SQL row limit must be an integer from 1 to ${MAX_SQL_LIMIT}`,
      "bad_request",
    );
  }
  return limit;
}

function optionalEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name]?.trim();
  return value === undefined || value === "" ? undefined : value;
}

function optionalInteger(
  env: NodeJS.ProcessEnv,
  name: string,
  minimum: number,
  maximum: number,
): number | undefined {
  const raw = optionalEnv(env, name);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new ChainError(
      `${name} must be an integer from ${minimum} to ${maximum}`,
      "bad_config",
    );
  }
  return value;
}

function booleanEnv(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const raw = optionalEnv(env, name);
  if (raw === undefined) return fallback;
  if (/^(1|true|yes|on)$/i.test(raw)) return true;
  if (/^(0|false|no|off)$/i.test(raw)) return false;
  throw new ChainError(`${name} must be true or false`, "bad_config");
}
